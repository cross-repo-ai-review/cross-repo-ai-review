import ts from 'typescript';
import type { FunctionNode, World } from './world.js';

/**
 * The fields a route's request body is declared to have (plan M5, "zod, joi and TypeScript types as
 * the source of a route's fields"): a zod or Joi schema the handler checks the body against, a
 * TypeScript type the request carries (`Request<P, Res, Body>`, a NestJS `@Body()` class), and which
 * of the fields are required. The paths are the ones the body readers use: `address.city`,
 * `lines[].sku`, with each parent as a path of its own.
 */
export interface Declared {
  /** Every field, sorted. */
  fields: string[];
  /** The ones a caller must send: required, with every parent required too. */
  required: string[];
}

type Shape =
  | { kind: 'object'; fields: Map<string, Field> }
  | { kind: 'array'; item: Shape | undefined }
  | { kind: 'scalar' };
interface Field {
  required: boolean;
  shape: Shape;
}

const MAX_DEPTH = 6;
const MAX_FIELDS = 500;
const SCALAR: Shape = { kind: 'scalar' };
/** Methods that read a value through a schema: `schema.parse(req.body)`. */
const CHECKS = new Set([
  'parse',
  'safeParse',
  'parseAsync',
  'safeParseAsync',
  'validate',
  'validateAsync',
]);
const POST_LIKE = new Set(['POST', 'PUT', 'PATCH']);

const skip = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) ||
  ts.isAsExpression(e) ||
  ts.isNonNullExpression(e) ||
  ts.isSatisfiesExpression(e)
    ? skip(e.expression)
    : e;

function keyOf(name: ts.PropertyName | undefined): string | undefined {
  if (name === undefined) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    return name.text;
  return undefined;
}

const objectEntries = (obj: ts.ObjectLiteralExpression) =>
  obj.properties.flatMap((p) => {
    if (ts.isPropertyAssignment(p)) {
      const key = keyOf(p.name);
      return key === undefined ? [] : [{ key, value: p.initializer }];
    }
    if (ts.isShorthandPropertyAssignment(p)) return [{ key: p.name.text, value: p.name }];
    return [];
  });

type Decl =
  | ts.Expression
  | ts.InterfaceDeclaration
  | ts.TypeAliasDeclaration
  | ts.ClassDeclaration
  | ts.EnumDeclaration;

export class DeclaredReader {
  private readonly decls = new Map<string, Map<string, { node: Decl; exported: boolean }>>();
  private readonly libs = new Map<
    string,
    { zod: Set<string>; joi: Set<string>; typebox: Set<string> }
  >();

  constructor(private readonly world: World) {}

  // ---- Declarations, across files --------------------------------------------------------------

  private declsOf(file: string) {
    let found = this.decls.get(file);
    if (found === undefined) {
      found = new Map();
      const sf = this.world.sources.get(file);
      for (const st of sf?.statements ?? []) {
        const exported = ts.canHaveModifiers(st)
          ? ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true
          : false;
        if (ts.isVariableStatement(st))
          for (const d of st.declarationList.declarations)
            if (ts.isIdentifier(d.name) && d.initializer !== undefined)
              found.set(d.name.text, { node: d.initializer, exported });
        if (
          (ts.isInterfaceDeclaration(st) ||
            ts.isTypeAliasDeclaration(st) ||
            ts.isClassDeclaration(st) ||
            ts.isEnumDeclaration(st)) &&
          st.name !== undefined
        )
          found.set(st.name.text, { node: st, exported });
      }
      this.decls.set(file, found);
    }
    return found;
  }

  /** What a name written in `file` stands for: a declaration of the file, or one it imports. */
  private resolve(file: string, name: string): { file: string; node: Decl } | undefined {
    const own = this.declsOf(file).get(name);
    if (own !== undefined) return { file, node: own.node };
    const binding = this.world.importsOf(file).get(name);
    if (binding === undefined || binding.namespace) return undefined;
    const target = this.world.fileOf(binding.specifier, file);
    const there = target === undefined ? undefined : this.declsOf(target).get(binding.name);
    return target === undefined || there === undefined
      ? undefined
      : { file: target, node: there.node };
  }

  /** The names a file binds `zod` and `Joi` to. */
  private libraries(file: string) {
    let found = this.libs.get(file);
    if (found === undefined) {
      found = { zod: new Set(), joi: new Set(), typebox: new Set() };
      for (const b of this.world.importsOf(file).values()) {
        if (b.specifier === 'zod' || b.specifier.startsWith('zod/')) found.zod.add(b.local);
        if (
          b.specifier === 'joi' ||
          b.specifier === '@hapi/joi' ||
          (b.specifier === 'celebrate' && b.name === 'Joi')
        )
          found.joi.add(b.local);
        if (b.specifier === '@sinclair/typebox' || b.specifier === 'typebox')
          found.typebox.add(b.local);
      }
      this.libs.set(file, found);
    }
    return found;
  }

  // ---- zod and Joi ----------------------------------------------------------------------------

  /** A schema expression as a shape and whether the value it describes may be left out. */
  private schema(
    expr: ts.Expression,
    file: string,
    depth: number,
  ): { shape: Shape; optional: boolean } | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const e = skip(expr);
    if (ts.isIdentifier(e)) {
      const found = this.resolve(file, e.text);
      return found !== undefined && ts.isExpression(found.node)
        ? this.schema(found.node, found.file, depth + 1)
        : undefined;
    }
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return undefined;
    const { expression: target, name } = e.expression;
    const method = name.text;
    const libs = this.libraries(file);
    const root = skip(target);
    // `z.object({...})`, `Joi.string()`: a constructor on the library itself.
    if (ts.isIdentifier(root) && (libs.zod.has(root.text) || libs.joi.has(root.text))) {
      const joi = libs.joi.has(root.text);
      return this.constructed(method, e, file, depth, joi);
    }
    const inner = this.schema(root, file, depth);
    if (inner === undefined) return undefined;
    const joi = this.isJoi(root, file);
    return this.applied(inner, method, e, file, depth, joi);
  }

  private isJoi(expr: ts.Expression, file: string): boolean {
    let e = skip(expr);
    for (let i = 0; i < 30; i += 1) {
      if (ts.isIdentifier(e)) {
        if (this.libraries(file).joi.has(e.text)) return true;
        if (this.libraries(file).zod.has(e.text)) return false;
        const found = this.resolve(file, e.text);
        if (found === undefined || !ts.isExpression(found.node)) return false;
        return this.isJoi(found.node, found.file);
      }
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression))
        e = skip(e.expression.expression);
      else return false;
    }
    return false;
  }

  private constructed(
    method: string,
    call: ts.CallExpression,
    file: string,
    depth: number,
    joi: boolean,
  ) {
    const arg = call.arguments[0];
    // Joi values may be left out unless `.required()`; zod values may not unless `.optional()`.
    const optional = joi;
    if (method === 'object' || method === 'strictObject' || method === 'looseObject') {
      const shape: Shape = { kind: 'object', fields: new Map() };
      if (arg !== undefined && ts.isObjectLiteralExpression(skip(arg)))
        this.addFields(shape, skip(arg) as ts.ObjectLiteralExpression, file, depth);
      return { shape, optional };
    }
    if (method === 'array') {
      const item = !joi && arg !== undefined ? this.schema(arg, file, depth + 1)?.shape : undefined;
      return { shape: { kind: 'array', item } as Shape, optional };
    }
    return { shape: SCALAR, optional };
  }

  private addFields(
    shape: Shape,
    obj: ts.ObjectLiteralExpression,
    file: string,
    depth: number,
  ): void {
    if (shape.kind !== 'object') return;
    for (const { key, value } of objectEntries(obj)) {
      const found = this.schema(value, file, depth + 1);
      shape.fields.set(
        key,
        found === undefined
          ? { required: true, shape: SCALAR }
          : { required: !found.optional, shape: found.shape },
      );
    }
  }

  private applied(
    inner: { shape: Shape; optional: boolean },
    method: string,
    call: ts.CallExpression,
    file: string,
    depth: number,
    joi: boolean,
  ): { shape: Shape; optional: boolean } {
    let { shape, optional } = inner;
    const arg = call.arguments[0];
    const objectArg = arg === undefined ? undefined : skip(arg);
    const copy = (): Shape =>
      shape.kind === 'object' ? { kind: 'object', fields: new Map(shape.fields) } : shape;
    switch (method) {
      case 'optional':
      case 'nullish':
      case 'default':
      case 'catch':
        optional = true;
        break;
      case 'required':
        // Joi: this value is required. zod: every field of this object is.
        if (joi) optional = false;
        else if (shape.kind === 'object') {
          const next = copy();
          if (next.kind === 'object')
            for (const [k, f] of next.fields) next.fields.set(k, { ...f, required: true });
          shape = next;
        }
        break;
      case 'partial':
      case 'deepPartial':
        if (shape.kind === 'object') {
          const next = copy();
          if (next.kind === 'object')
            for (const [k, f] of next.fields) next.fields.set(k, { ...f, required: false });
          shape = next;
        }
        break;
      case 'extend':
      case 'keys':
      case 'append':
        if (
          shape.kind === 'object' &&
          objectArg !== undefined &&
          ts.isObjectLiteralExpression(objectArg)
        ) {
          const next = copy();
          this.addFields(next, objectArg, file, depth);
          shape = next;
        }
        break;
      case 'merge':
      case 'concat':
        if (shape.kind === 'object' && arg !== undefined) {
          const other = this.schema(arg, file, depth + 1);
          if (other?.shape.kind === 'object')
            shape = { kind: 'object', fields: new Map([...shape.fields, ...other.shape.fields]) };
        }
        break;
      case 'pick':
      case 'omit':
        if (
          shape.kind === 'object' &&
          objectArg !== undefined &&
          ts.isObjectLiteralExpression(objectArg)
        ) {
          const named = new Set(objectEntries(objectArg).map((e) => e.key));
          shape = {
            kind: 'object',
            fields: new Map(
              [...shape.fields].filter(([k]) => (method === 'pick' ? named.has(k) : !named.has(k))),
            ),
          };
        }
        break;
      case 'items':
        // Joi: `Joi.array().items(Joi.object({...}))`
        if (shape.kind === 'array' && arg !== undefined)
          shape = { kind: 'array', item: this.schema(arg, file, depth + 1)?.shape };
        break;
      default:
        // `strict`, `min`, `refine`, `transform`, `unknown` and the rest do not change which fields there are.
        break;
    }
    return { shape, optional };
  }

  // ---- TypeScript types -----------------------------------------------------------------------

  private typeShape(type: ts.TypeNode, file: string, depth: number): Shape | undefined {
    if (depth > MAX_DEPTH) return undefined;
    if (ts.isParenthesizedTypeNode(type)) return this.typeShape(type.type, file, depth);
    if (ts.isTypeLiteralNode(type)) return this.membersShape(type.members, file, depth);
    if (ts.isArrayTypeNode(type))
      return { kind: 'array', item: this.typeShape(type.elementType, file, depth + 1) };
    if (ts.isIntersectionTypeNode(type)) {
      const parts = type.types.map((t) => this.typeShape(t, file, depth + 1));
      if (parts.some((p) => p === undefined)) return undefined;
      const fields = new Map<string, Field>();
      for (const p of parts)
        if (p?.kind === 'object') for (const [k, f] of p.fields) fields.set(k, f);
      return { kind: 'object', fields };
    }
    if (ts.isUnionTypeNode(type)) {
      // `T | undefined` and `T | null` are `T`; a union of several shapes is not one shape.
      const rest = type.types.filter(
        (t) =>
          t.kind !== ts.SyntaxKind.UndefinedKeyword &&
          !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword),
      );
      const [only] = rest;
      return rest.length === 1 && only !== undefined
        ? this.typeShape(only, file, depth + 1)
        : rest.every((t) => this.isScalarType(t))
          ? SCALAR
          : undefined;
    }
    if (ts.isTypeReferenceNode(type)) return this.referenceShape(type, file, depth);
    return SCALAR;
  }

  private isScalarType(t: ts.TypeNode): boolean {
    return (
      !ts.isTypeLiteralNode(t) &&
      !ts.isTypeReferenceNode(t) &&
      !ts.isArrayTypeNode(t) &&
      !ts.isIntersectionTypeNode(t)
    );
  }

  private membersShape(members: readonly ts.TypeElement[], file: string, depth: number): Shape {
    const fields = new Map<string, Field>();
    for (const m of members) {
      if (!ts.isPropertySignature(m)) continue;
      const key = keyOf(m.name);
      if (key === undefined) continue;
      const shape =
        m.type === undefined ? SCALAR : (this.typeShape(m.type, file, depth + 1) ?? SCALAR);
      fields.set(key, { required: m.questionToken === undefined, shape });
    }
    return { kind: 'object', fields };
  }

  private referenceShape(
    type: ts.TypeReferenceNode,
    file: string,
    depth: number,
  ): Shape | undefined {
    const name = ts.isIdentifier(type.typeName) ? type.typeName.text : type.typeName.right.text;
    const args = type.typeArguments ?? [];
    const first = args[0];
    // z.infer<typeof schema>, z.input<…>, z.output<…>
    if (
      !ts.isIdentifier(type.typeName) &&
      ['infer', 'input', 'output'].includes(name) &&
      first !== undefined &&
      ts.isTypeQueryNode(first)
    ) {
      const target = ts.isIdentifier(first.exprName)
        ? this.resolve(file, first.exprName.text)
        : undefined;
      return target !== undefined && ts.isExpression(target.node)
        ? this.schema(target.node, target.file, depth + 1)?.shape
        : undefined;
    }
    if (['Partial', 'Required', 'Pick', 'Omit', 'Readonly'].includes(name) && first !== undefined) {
      const base = this.typeShape(first, file, depth + 1);
      if (base?.kind !== 'object') return base;
      if (name === 'Partial')
        return {
          kind: 'object',
          fields: new Map([...base.fields].map(([k, f]) => [k, { ...f, required: false }])),
        };
      if (name === 'Required')
        return {
          kind: 'object',
          fields: new Map([...base.fields].map(([k, f]) => [k, { ...f, required: true }])),
        };
      if (name === 'Readonly') return base;
      const keys = new Set(this.literalKeys(args[1]));
      return {
        kind: 'object',
        fields: new Map(
          [...base.fields].filter(([k]) => (name === 'Pick' ? keys.has(k) : !keys.has(k))),
        ),
      };
    }
    if ((name === 'Array' || name === 'ReadonlyArray') && first !== undefined)
      return { kind: 'array', item: this.typeShape(first, file, depth + 1) };
    if (!ts.isIdentifier(type.typeName)) return SCALAR;
    const found = this.resolve(file, name);
    if (found === undefined) return SCALAR;
    return this.declarationShape(found.node, found.file, depth + 1);
  }

  private literalKeys(type: ts.TypeNode | undefined): string[] {
    if (type === undefined) return [];
    if (ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal)) return [type.literal.text];
    if (ts.isUnionTypeNode(type)) return type.types.flatMap((t) => this.literalKeys(t));
    return [];
  }

  private declarationShape(node: Decl, file: string, depth: number): Shape | undefined {
    if (depth > MAX_DEPTH) return undefined;
    if (ts.isTypeAliasDeclaration(node)) return this.typeShape(node.type, file, depth);
    if (ts.isEnumDeclaration(node)) return SCALAR;
    if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
      const fields = new Map<string, Field>();
      // `extends Base`: the fields of the base too.
      for (const clause of node.heritageClauses ?? [])
        if (clause.token === ts.SyntaxKind.ExtendsKeyword)
          for (const t of clause.types) {
            const base = ts.isIdentifier(t.expression)
              ? this.resolve(file, t.expression.text)
              : undefined;
            const shape =
              base === undefined
                ? undefined
                : this.declarationShape(base.node, base.file, depth + 1);
            if (shape?.kind === 'object') for (const [k, f] of shape.fields) fields.set(k, f);
          }
      if (ts.isInterfaceDeclaration(node)) {
        const own = this.membersShape(node.members, file, depth);
        if (own.kind === 'object') for (const [k, f] of own.fields) fields.set(k, f);
      } else {
        for (const m of node.members) {
          if (
            !ts.isPropertyDeclaration(m) ||
            m.modifiers?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword)
          )
            continue;
          const key = keyOf(m.name);
          if (key === undefined) continue;
          // `@IsOptional()` and friends say the property may be left out, as `?` does.
          const optional =
            m.questionToken !== undefined ||
            (ts.getDecorators(m) ?? []).some((d) =>
              /^(IsOptional|ApiPropertyOptional|Allow)$/.test(decoratorName(d)),
            );
          const shape =
            m.type === undefined ? SCALAR : (this.typeShape(m.type, file, depth + 1) ?? SCALAR);
          fields.set(key, { required: !optional, shape });
        }
      }
      return { kind: 'object', fields };
    }
    return undefined;
  }

  // ---- What a route takes ---------------------------------------------------------------------

  /** The declared body of a type: `CreateUserDto`, `{ name: string }`, `Partial<User>`, `z.infer<typeof s>`. */
  ofType(type: ts.TypeNode, file: string): Declared | undefined {
    const shape = this.typeShape(type, file, 0);
    return shape?.kind === 'object' ? flatten(shape) : undefined;
  }

  /** The declared body of a zod or Joi schema expression. */
  ofSchema(expr: ts.Expression, file: string): Declared | undefined {
    const found = this.schema(expr, file, 0);
    return found?.shape.kind === 'object' ? flatten(found.shape) : undefined;
  }

  /**
   * What a handler says about its body: the type of its request (`Request<P, Res, Body>`) and the
   * schemas it checks `req.body` against (`schema.parse(req.body)`, `schema.validate(req.body)`).
   */
  ofHandler(fn: FunctionNode, file: string): Declared[] {
    const out: Declared[] = [];
    const [req] = fn.parameters;
    if (req === undefined || !ts.isIdentifier(req.name)) return out;
    // `(req: Request<{}, {}, Body>, res)`
    const type = req.type;
    if (type !== undefined && ts.isTypeReferenceNode(type)) {
      const name = ts.isIdentifier(type.typeName) ? type.typeName.text : type.typeName.right.text;
      const body = type.typeArguments?.[2];
      if (name === 'Request' && body !== undefined) {
        const declared = this.ofType(body, file);
        if (declared !== undefined) out.push(declared);
      }
    }
    const reqName = req.name.text;
    const isBody = (e: ts.Expression) => {
      const x = skip(e);
      return (
        ts.isPropertyAccessExpression(x) &&
        x.name.text === 'body' &&
        ts.isIdentifier(x.expression) &&
        x.expression.text === reqName
      );
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        CHECKS.has(node.expression.name.text) &&
        node.arguments[0] !== undefined &&
        isBody(node.arguments[0])
      ) {
        const declared = this.ofSchema(node.expression.expression, file);
        if (declared !== undefined) out.push(declared);
      }
      ts.forEachChild(node, visit);
    };
    if (fn.body !== undefined) visit(fn.body);
    return out;
  }

  /**
   * A schema written any of the ways a route declares one: zod or Joi, TypeBox (`Type.Object({…})`,
   * Fastify's usual), or a JSON Schema object (`{ type: 'object', properties, required }`), also
   * held in a variable or imported.
   */
  ofAnySchema(expr: ts.Expression, file: string): Declared | undefined {
    const found = this.anySchema(expr, file, 0);
    return found?.shape.kind === 'object' ? flatten(found.shape) : undefined;
  }

  /**
   * What a handler declares it answers with: Express's `Response<Body>` on its response parameter
   * or `Request<P, Body>`, and the type it returns (`Promise<OrderDto>`).
   */
  ofResponse(fn: FunctionNode, file: string): Declared[] {
    const out: Declared[] = [];
    const generic = (type: ts.TypeNode | undefined, name: string, at: number) => {
      if (type === undefined || !ts.isTypeReferenceNode(type)) return;
      const typeName = ts.isIdentifier(type.typeName)
        ? type.typeName.text
        : type.typeName.right.text;
      const arg = type.typeArguments?.[at];
      if (typeName !== name || arg === undefined) return;
      const declared = this.ofType(arg, file);
      if (declared !== undefined) out.push(declared);
    };
    generic(fn.parameters[0]?.type, 'Request', 1);
    generic(fn.parameters[1]?.type, 'Response', 0);
    // The return type, through `Promise<…>`.
    let ret = fn.type;
    if (ret !== undefined && ts.isTypeReferenceNode(ret) && ret.typeName.getText() === 'Promise')
      ret = ret.typeArguments?.[0];
    if (ret !== undefined) {
      const declared = this.ofType(ret, file);
      if (declared !== undefined) out.push(declared);
    }
    return out;
  }

  /**
   * The query a route declares: a validator given a query schema (`zValidator('query', s)`,
   * `celebrate({ query: s })`, `{ [Segments.QUERY]: s }`, `validate(s, 'query')`).
   */
  ofQueryValidator(call: ts.CallExpression, file: string): Declared | undefined {
    const callee = call.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
    const [first, second] = call.arguments;
    if (name === undefined || first === undefined) return undefined;
    const given = skip(first);
    if (ts.isObjectLiteralExpression(given)) {
      for (const p of given.properties) {
        if (!ts.isPropertyAssignment(p)) continue;
        const isQuery = ts.isComputedPropertyName(p.name)
          ? /QUERY$/i.test(p.name.expression.getText())
          : keyOf(p.name) === 'query';
        if (isQuery) return this.ofAnySchema(p.initializer, file);
      }
      return undefined;
    }
    if ((name === 'zValidator' || name === 'validator') && ts.isStringLiteralLike(given))
      return given.text === 'query' && second !== undefined
        ? this.ofAnySchema(second, file)
        : undefined;
    return second !== undefined && ts.isStringLiteralLike(second) && second.text === 'query'
      ? this.ofAnySchema(given, file)
      : undefined;
  }

  /** The query type of Express's `Request<P, Res, Body, Query>` on a handler. */
  ofQueryType(fn: FunctionNode, file: string): Declared | undefined {
    const type = fn.parameters[0]?.type;
    if (type === undefined || !ts.isTypeReferenceNode(type)) return undefined;
    const name = ts.isIdentifier(type.typeName) ? type.typeName.text : type.typeName.right.text;
    const query = type.typeArguments?.[3];
    return name === 'Request' && query !== undefined ? this.ofType(query, file) : undefined;
  }

  // ---- JSON Schema and TypeBox ----------------------------------------------------------------

  private anySchema(
    expr: ts.Expression,
    file: string,
    depth: number,
  ): { shape: Shape; optional: boolean } | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const e = skip(expr);
    if (ts.isIdentifier(e)) {
      const found = this.resolve(file, e.text);
      return found !== undefined && ts.isExpression(found.node)
        ? this.anySchema(found.node, found.file, depth + 1)
        : undefined;
    }
    if (ts.isObjectLiteralExpression(e)) return this.jsonSchema(e, file, depth);
    const typebox = this.typebox(e, file, depth);
    if (typebox !== undefined) return typebox;
    return this.schema(e, file, depth);
  }

  /** `{ type: 'object', properties: { … }, required: [ … ] }`, `{ type: 'array', items }`. */
  private jsonSchema(
    obj: ts.ObjectLiteralExpression,
    file: string,
    depth: number,
  ): { shape: Shape; optional: boolean } {
    const entries = new Map(objectEntries(obj).map((x) => [x.key, x.value] as const));
    const type = entries.get('type');
    const typeName =
      type !== undefined && ts.isStringLiteralLike(skip(type))
        ? (skip(type) as ts.StringLiteral).text
        : undefined;
    const properties = entries.get('properties');
    if (typeName === 'array' || entries.has('items')) {
      const items = entries.get('items');
      const item = items === undefined ? undefined : this.anySchema(items, file, depth + 1)?.shape;
      return { shape: { kind: 'array', item }, optional: false };
    }
    if (typeName !== 'object' && properties === undefined)
      return { shape: SCALAR, optional: false };
    const required = new Set<string>();
    const listed = entries.get('required');
    if (listed !== undefined && ts.isArrayLiteralExpression(skip(listed)))
      for (const el of (skip(listed) as ts.ArrayLiteralExpression).elements)
        if (ts.isStringLiteralLike(el)) required.add(el.text);
    const fields = new Map<string, Field>();
    const props = properties === undefined ? undefined : skip(properties);
    if (props !== undefined && ts.isObjectLiteralExpression(props))
      for (const { key, value } of objectEntries(props)) {
        if (fields.size >= MAX_FIELDS) break;
        fields.set(key, {
          required: required.has(key),
          shape: this.anySchema(value, file, depth + 1)?.shape ?? SCALAR,
        });
      }
    return { shape: { kind: 'object', fields }, optional: false };
  }

  /** TypeBox: `Type.Object({ a: Type.String(), b: Type.Optional(Type.Number()) })`, `Type.Array(x)`. */
  private typebox(
    e: ts.Expression,
    file: string,
    depth: number,
  ): { shape: Shape; optional: boolean } | undefined {
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return undefined;
    const root = skip(e.expression.expression);
    if (!ts.isIdentifier(root) || !this.libraries(file).typebox.has(root.text)) return undefined;
    const method = e.expression.name.text;
    const [first] = e.arguments;
    if (method === 'Optional' && first !== undefined) {
      const inner = this.anySchema(first, file, depth + 1);
      return inner === undefined ? undefined : { shape: inner.shape, optional: true };
    }
    if (method === 'Array' && first !== undefined)
      return {
        shape: { kind: 'array', item: this.anySchema(first, file, depth + 1)?.shape },
        optional: false,
      };
    if (method === 'Object' && first !== undefined && ts.isObjectLiteralExpression(skip(first))) {
      const fields = new Map<string, Field>();
      for (const { key, value } of objectEntries(skip(first) as ts.ObjectLiteralExpression)) {
        const inner = this.anySchema(value, file, depth + 1);
        fields.set(key, { required: inner?.optional !== true, shape: inner?.shape ?? SCALAR });
      }
      return { shape: { kind: 'object', fields }, optional: false };
    }
    return { shape: SCALAR, optional: false };
  }

  /**
   * A call among a route's handlers that checks the body with a schema: `celebrate({ body })`,
   * `validateRequest({ body: schema })`, Hono's `zValidator('json', schema)`, and, on a route that
   * takes a body, `validate(schema)` or `validateBody(schema)`.
   */
  ofValidator(
    call: ts.CallExpression,
    file: string,
    method: string | undefined,
  ): Declared | undefined {
    const callee = call.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
    const first = call.arguments[0];
    if (name === undefined || first === undefined) return undefined;
    const given = skip(first);
    // `{ body: schema }`, `{ [Segments.BODY]: schema }`
    if (ts.isObjectLiteralExpression(given)) {
      for (const p of given.properties) {
        if (!ts.isPropertyAssignment(p)) continue;
        const isBody = ts.isComputedPropertyName(p.name)
          ? /BODY$/i.test(p.name.expression.getText())
          : keyOf(p.name) === 'body';
        if (isBody) return this.ofSchema(p.initializer, file);
      }
      return undefined;
    }
    // zValidator('json', schema)
    if (name === 'zValidator' || name === 'validator') {
      const target = ts.isStringLiteralLike(given) ? given.text : undefined;
      return (target === 'json' || target === 'form') && call.arguments[1] !== undefined
        ? this.ofSchema(call.arguments[1], file)
        : undefined;
    }
    // validateBody(schema), validate(schema) on a POST, PUT or PATCH; `validate(schema, 'query')` is not the body.
    const second = call.arguments[1];
    if (
      second !== undefined &&
      ts.isStringLiteralLike(second) &&
      second.text !== 'body' &&
      second.text !== 'json'
    )
      return undefined;
    const bodyish = /body|json/i.test(name);
    const generic =
      /^(validate|validation|validator|validateRequest|schema)/i.test(name) &&
      method !== undefined &&
      POST_LIKE.has(method);
    return bodyish || generic ? this.ofSchema(given, file) : undefined;
  }
}

const decoratorName = (d: ts.Decorator): string =>
  ts.isCallExpression(d.expression) && ts.isIdentifier(d.expression.expression)
    ? d.expression.expression.text
    : ts.isIdentifier(d.expression)
      ? d.expression.text
      : '';

/** The paths of a shape, each parent as a path of its own, and which are required all the way down. */
function flatten(shape: Shape): Declared {
  const out = new Map<string, boolean>();
  const walk = (s: Shape, base: string, parentRequired: boolean): void => {
    if (out.size >= MAX_FIELDS) return;
    if (s.kind === 'array') {
      if (s.item !== undefined) walk(s.item, `${base}[]`, parentRequired);
      return;
    }
    if (s.kind !== 'object') return;
    for (const [name, field] of s.fields) {
      const path = base === '' ? name : base.endsWith('[]') ? `${base}.${name}` : `${base}.${name}`;
      const required = parentRequired && field.required;
      out.set(path, required);
      walk(field.shape, path, required);
    }
  };
  walk(shape, '', true);
  const fields = [...out.keys()].sort();
  return { fields, required: fields.filter((f) => out.get(f) === true) };
}

/** Several declarations of one body (a type and a schema, say): every field, a field required if any says so. */
export function mergeDeclared(list: readonly Declared[]): Declared {
  return {
    fields: [...new Set(list.flatMap((d) => d.fields))].sort(),
    required: [...new Set(list.flatMap((d) => d.required))].sort(),
  };
}
