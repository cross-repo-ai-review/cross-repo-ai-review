import ts from 'typescript';
import type { GqlArgument, GqlField, GqlType } from '../../../../contracts/graphql.js';

/**
 * Code-first GraphQL schemas, NestJS (`@nestjs/graphql`) and TypeGraphQL (`type-graphql`), which
 * share their decorators: `@ObjectType`, `@InterfaceType` and `@InputType` classes with `@Field`
 * properties, `@ArgsType` classes that a resolver takes as its arguments, `registerEnumType` and
 * `createUnionType`, and resolvers whose `@Query`, `@Mutation` and `@Subscription` methods are
 * fields of the root types and whose `@ResolveField` / `@FieldResolver` methods are fields of the
 * type the resolver is for. The result is the same `GqlType` an SDL file gives, so a schema written
 * either way is one contract. Fields the NestJS CLI plugin adds without `@Field` are not seen.
 */
export const CODE_FIRST_MODULES = /['"](?:@nestjs\/graphql|type-graphql)['"]/;

const CLASS_KINDS: Readonly<Record<string, GqlType['kind'] | 'args'>> = {
  ObjectType: 'object',
  InterfaceType: 'interface',
  InputType: 'input',
  ArgsType: 'args',
};
const ROOTS: Readonly<Record<string, string>> = {
  Query: 'Query',
  Mutation: 'Mutation',
  Subscription: 'Subscription',
};
const FIELD_RESOLVERS = new Set(['ResolveField', 'FieldResolver', 'ResolveProperty']);
const SCALARS: Readonly<Record<string, string>> = {
  string: 'String',
  String: 'String',
  number: 'Float',
  Number: 'Float',
  boolean: 'Boolean',
  Boolean: 'Boolean',
  Date: 'DateTime',
  GraphQLISODateTime: 'DateTime',
  GraphQLTimestamp: 'Timestamp',
  GraphQLInt: 'Int',
  GraphQLFloat: 'Float',
  GraphQLID: 'ID',
  GraphQLString: 'String',
  GraphQLBoolean: 'Boolean',
};

interface ClassInfo {
  kind: GqlType['kind'] | 'args';
  name: string;
  file: string;
  line: number;
  fields: GqlField[];
  implements: string[];
  base?: string;
}

/** What one package's code-first schema adds up to, read file by file. */
export class CodeFirstSchema {
  private readonly classes = new Map<string, ClassInfo>();
  private readonly enums = new Map<string, { members: string[] }>();
  private readonly registered: { name: string; enumName: string; file: string; line: number }[] =
    [];
  private readonly unions: GqlType[] = [];
  private readonly unionFiles = new Map<string, string>();
  private readonly resolvers: { sf: ts.SourceFile; file: string }[] = [];

  /** First pass: the classes, enums and unions of a file, and whether it has resolvers. */
  read(sf: ts.SourceFile, file: string): void {
    const state = { hasResolvers: false };
    const visit = (node: ts.Node): void => {
      if (ts.isEnumDeclaration(node))
        this.enums.set(node.name.text, {
          members: node.members.map((m) => m.name.getText(sf).replace(/^['"]|['"]$/g, '')),
        });
      if (ts.isClassDeclaration(node) && node.name !== undefined) {
        const own = this.classOf(node, sf, file);
        if (own !== undefined) this.classes.set(node.name.text, own);
        if (decorators(node).some((d) => d.name === 'Resolver')) state.hasResolvers = true;
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const line = lineOf(sf, node);
        if (node.expression.text === 'registerEnumType') {
          const [target, options] = node.arguments;
          const name = stringProp(options, 'name');
          if (target !== undefined && ts.isIdentifier(target))
            this.registered.push({ name: name ?? target.text, enumName: target.text, file, line });
        }
        if (node.expression.text === 'createUnionType') {
          const options = node.arguments[0];
          const name = stringProp(options, 'name');
          const types = prop(options, 'types');
          if (name !== undefined) {
            this.unions.push({
              kind: 'union',
              name,
              fields: [],
              implements: [],
              members: namesIn(types),
              line,
            });
            this.unionFiles.set(name, file);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (state.hasResolvers) this.resolvers.push({ sf, file });
  }

  /** The types, each with the file it is written in; root types are where their first field is. */
  types(): { type: GqlType; file: string }[] {
    const out: { type: GqlType; file: string }[] = [];
    for (const c of [...this.classes.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (c.kind === 'args') continue;
      out.push({
        file: c.file,
        type: {
          kind: c.kind,
          name: c.name,
          fields: this.fieldsOf(c),
          implements: c.implements,
          members: [],
          line: c.line,
        },
      });
    }
    for (const r of this.registered) {
      const values = this.enums.get(r.enumName)?.members ?? [];
      out.push({
        file: r.file,
        type: {
          kind: 'enum',
          name: r.name,
          fields: values.map((v) => ({ name: v, args: [], line: r.line })),
          implements: [],
          members: [],
          line: r.line,
        },
      });
    }
    for (const u of this.unions) out.push({ type: u, file: this.unionFiles.get(u.name) ?? '' });
    // Resolvers add to the types above, so they are read once every class is known.
    for (const { sf, file } of this.resolvers) out.push(...this.resolverFields(sf, file));
    return out;
  }

  /** A class's own fields and those of the classes it extends (a base `@ObjectType` or abstract class). */
  private fieldsOf(c: ClassInfo, seen = new Set<string>()): GqlField[] {
    const base = c.base === undefined || seen.has(c.base) ? undefined : this.classes.get(c.base);
    const inherited = base === undefined ? [] : this.fieldsOf(base, new Set([...seen, c.name]));
    const own = new Set(c.fields.map((f) => f.name));
    return [...inherited.filter((f) => !own.has(f.name)), ...c.fields];
  }

  private classOf(
    node: ts.ClassDeclaration,
    sf: ts.SourceFile,
    file: string,
  ): ClassInfo | undefined {
    const decorator = decorators(node).find((d) => CLASS_KINDS[d.name] !== undefined);
    const className = node.name?.text;
    if (className === undefined) return undefined;
    const base = node.heritageClauses
      ?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
      ?.types[0]?.expression.getText(sf);
    const fields = node.members.flatMap((m) => {
      if (!ts.isPropertyDeclaration(m) && !ts.isGetAccessorDeclaration(m)) return [];
      const field = decorators(m).find((d) => d.name === 'Field');
      return field === undefined ? [] : [fieldOf(m, field.call, sf)];
    });
    // An undecorated base class with fields still lends them to the classes that extend it.
    if (decorator === undefined)
      return fields.length === 0
        ? undefined
        : {
            kind: 'args',
            name: className,
            file,
            line: lineOf(sf, node),
            fields,
            implements: [],
            ...(base === undefined ? {} : { base }),
          };
    const [first, second] = decorator.call?.arguments ?? [];
    const named =
      first !== undefined && ts.isStringLiteralLike(first) ? first.text : stringProp(first, 'name');
    const options = first !== undefined && ts.isStringLiteralLike(first) ? second : first;
    return {
      kind: CLASS_KINDS[decorator.name] ?? 'object',
      name: named ?? className,
      file,
      line: lineOf(sf, decorator.node),
      fields,
      implements: namesIn(prop(options, 'implements')),
      ...(base === undefined ? {} : { base }),
    };
  }

  /** The fields a resolver class adds: to the root types, and to the type it resolves. */
  private resolverFields(sf: ts.SourceFile, file: string): { type: GqlType; file: string }[] {
    const out: { type: GqlType; file: string }[] = [];
    const add = (typeName: string, field: GqlField) =>
      out.push({
        file,
        type: {
          kind: 'object',
          name: typeName,
          fields: [field],
          implements: [],
          members: [],
          line: field.line,
        },
      });
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        const resolver = decorators(node).find((d) => d.name === 'Resolver');
        if (resolver !== undefined) {
          const parent = this.typeName(namesIn(resolver.call?.arguments[0])[0]);
          for (const m of node.members) {
            if (!ts.isMethodDeclaration(m)) continue;
            for (const d of decorators(m)) {
              const root = ROOTS[d.name];
              if (root !== undefined) add(root, this.methodField(m, d.call, sf));
              else if (FIELD_RESOLVERS.has(d.name) && parent !== undefined)
                add(parent, this.methodField(m, d.call, sf));
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return out;
  }

  /** The GraphQL name of a class used as a type: its `@ObjectType('Name')`, else the class name. */
  private typeName(className: string | undefined): string | undefined {
    if (className === undefined) return undefined;
    return this.classes.get(className)?.name ?? className;
  }

  /** `@Query(() => [User], { name, nullable })` on a method, with its `@Args` / `@Arg` parameters. */
  private methodField(
    m: ts.MethodDeclaration,
    call: ts.CallExpression | undefined,
    sf: ts.SourceFile,
  ): GqlField {
    const args = [...(call?.arguments ?? [])];
    const named =
      args[0] !== undefined && ts.isStringLiteralLike(args[0]) ? args.shift() : undefined;
    const typeFn = args[0] !== undefined && isTypeFunction(args[0]) ? args.shift() : undefined;
    const options = args[0];
    const name =
      (named !== undefined && ts.isStringLiteralLike(named) ? named.text : undefined) ??
      stringProp(options, 'name') ??
      m.name.getText(sf);
    const base = typeFn !== undefined ? typeOfFunction(typeFn) : typeOfAnnotation(m.type, true);
    return {
      name,
      type: this.render(base, options),
      args: m.parameters.flatMap((p) => this.argsOf(p)),
      line: lineOf(sf, m),
    };
  }

  /** The arguments one parameter stands for: `@Args('id')`, `@Arg('id')`, or every field of `@Args() x: SomeArgs`. */
  private argsOf(p: ts.ParameterDeclaration): GqlArgument[] {
    const d = decorators(p).find((x) => x.name === 'Args' || x.name === 'Arg');
    if (d === undefined) return [];
    const list = [...(d.call?.arguments ?? [])];
    const first = list[0];
    let name: string | undefined;
    if (first !== undefined && ts.isStringLiteralLike(first)) {
      name = first.text;
      list.shift();
    } else if (first !== undefined && ts.isObjectLiteralExpression(first)) {
      name = stringProp(first, 'name');
    }
    const typeFn =
      list[0] !== undefined && isTypeFunction(list[0])
        ? list.shift()
        : prop(list[0] ?? first, 'type');
    const options =
      list[0] ?? (first !== undefined && !ts.isStringLiteralLike(first) ? first : undefined);
    const base =
      typeFn !== undefined && isTypeFunction(typeFn)
        ? typeOfFunction(typeFn)
        : typeOfAnnotation(p.type, false);
    if (name === undefined) {
      // `@Args() args: PageArgs`: the fields of an `@ArgsType` class are the arguments.
      const holder = base === undefined ? undefined : this.classes.get(base.name);
      if (holder === undefined) return [];
      return this.fieldsOf(holder).map((f) => ({
        name: f.name,
        type: (f.type ?? '?').replace(/\s*=.*$/, ''),
        ...(/=/.test(f.type ?? '') ? { default: (f.type ?? '').replace(/^.*?=\s*/, '') } : {}),
      }));
    }
    const defaultValue = prop(options, 'defaultValue');
    return [
      {
        name,
        type: this.render(base, options).replace(/\s*=.*$/, ''),
        ...(defaultValue === undefined ? {} : { default: defaultValue.getText() }),
      },
    ];
  }

  private render(base: BaseType | undefined, options: ts.Expression | undefined): string {
    if (base === undefined) return '?';
    return render({ ...base, name: this.typeName(base.name) ?? base.name }, options);
  }
}

interface BaseType {
  name: string;
  list: boolean;
}

/** A field of a class: `@Field(() => Type, { nullable, name, defaultValue })` on a property. */
function fieldOf(
  m: ts.PropertyDeclaration | ts.GetAccessorDeclaration,
  call: ts.CallExpression | undefined,
  sf: ts.SourceFile,
): GqlField {
  const [first, second] = call?.arguments ?? [];
  const typeFn = first !== undefined && isTypeFunction(first) ? first : undefined;
  const options = typeFn === undefined ? first : second;
  const base =
    typeFn !== undefined ? typeOfFunction(typeFn) : typeOfAnnotation(m.type, ts.isGetAccessor(m));
  return {
    name: stringProp(options, 'name') ?? m.name.getText(sf),
    type: base === undefined ? '?' : render(base, options),
    args: [],
    line: lineOf(sf, m),
  };
}

/** `[T!]!` from the base type and the `nullable` (`true`, `'items'`, `'itemsAndList'`) and `defaultValue` options. */
function render(base: BaseType, options: ts.Expression | undefined): string {
  const nullable = prop(options, 'nullable');
  const value =
    nullable === undefined
      ? false
      : nullable.kind === ts.SyntaxKind.TrueKeyword
        ? true
        : ts.isStringLiteralLike(nullable)
          ? nullable.text
          : false;
  const defaultValue = prop(options, 'defaultValue');
  const itemsNull = value === 'items' || value === 'itemsAndList';
  const outerNull = value === true || value === 'itemsAndList';
  const inner = base.list ? `[${base.name}${itemsNull ? '' : '!'}]` : base.name;
  const text = `${inner}${outerNull ? '' : '!'}`;
  return defaultValue === undefined ? text : `${text} = ${defaultValue.getText()}`;
}

function isTypeFunction(node: ts.Expression): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** `() => User`, `(type) => [Post]`, `() => Int`. */
function typeOfFunction(fn: ts.Expression): BaseType | undefined {
  if (!isTypeFunction(fn) || !ts.isExpression(fn.body)) return undefined;
  let body: ts.Expression = fn.body;
  while (ts.isAsExpression(body) || ts.isParenthesizedExpression(body)) body = body.expression;
  const list = ts.isArrayLiteralExpression(body);
  const element = ts.isArrayLiteralExpression(body) ? body.elements[0] : body;
  if (element === undefined) return undefined;
  const text = ts.isPropertyAccessExpression(element) ? element.name.text : element.getText();
  return { name: SCALARS[text] ?? text, list };
}

/** The type a TypeScript annotation names: `string`, `User[]`, `Array<User>`, `Promise<User>`, `User | null`. */
function typeOfAnnotation(type: ts.TypeNode | undefined, unwrap: boolean): BaseType | undefined {
  if (type === undefined) return undefined;
  if (ts.isUnionTypeNode(type)) {
    const rest = type.types.filter(
      (t) =>
        !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword) &&
        t.kind !== ts.SyntaxKind.UndefinedKeyword,
    );
    return rest.length === 1 ? typeOfAnnotation(rest[0], unwrap) : undefined;
  }
  if (ts.isArrayTypeNode(type)) {
    const inner = typeOfAnnotation(type.elementType, false);
    return inner === undefined ? undefined : { name: inner.name, list: true };
  }
  if (ts.isTypeReferenceNode(type)) {
    const name = type.typeName.getText();
    const [arg] = type.typeArguments ?? [];
    if (unwrap && (name === 'Promise' || name === 'Observable'))
      return typeOfAnnotation(arg, false);
    if (name === 'Array' && arg !== undefined) {
      const inner = typeOfAnnotation(arg, false);
      return inner === undefined ? undefined : { name: inner.name, list: true };
    }
    return { name: SCALARS[name] ?? name, list: false };
  }
  const keyword = type.getText();
  const scalar = SCALARS[keyword];
  return scalar === undefined ? undefined : { name: scalar, list: false };
}

function decorators(
  node: ts.Node,
): { name: string; call: ts.CallExpression | undefined; node: ts.Decorator }[] {
  if (!ts.canHaveDecorators(node)) return [];
  return (ts.getDecorators(node) ?? []).flatMap((d) => {
    const e = d.expression;
    const call = ts.isCallExpression(e) ? e : undefined;
    const callee = call?.expression ?? e;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
    return name === undefined ? [] : [{ name, call, node: d }];
  });
}

function prop(obj: ts.Expression | undefined, key: string): ts.Expression | undefined {
  if (obj === undefined || !ts.isObjectLiteralExpression(obj)) return undefined;
  for (const p of obj.properties) {
    const k =
      p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))
        ? p.name.text
        : undefined;
    if (k === key && ts.isPropertyAssignment(p)) return p.initializer;
  }
  return undefined;
}

function stringProp(obj: ts.Expression | undefined, key: string): string | undefined {
  const value = prop(obj, key);
  return value !== undefined && ts.isStringLiteralLike(value) ? value.text : undefined;
}

/** The type names in `() => [A, B]`, `[A, B]`, `() => A`, `A` or `(of) => A`. */
function namesIn(node: ts.Expression | undefined): string[] {
  if (node === undefined) return [];
  let e: ts.Expression = node;
  if (isTypeFunction(e) && ts.isExpression(e.body)) e = e.body;
  while (ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => namesIn(x));
  if (ts.isIdentifier(e)) return [e.text];
  if (ts.isPropertyAccessExpression(e)) return [e.name.text];
  return [];
}

const lineOf = (sf: ts.SourceFile, node: ts.Node) =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
