import ts from 'typescript';
import type { World } from './world.js';

/** A value a route path, a prefix or a status code can be written with. */
export type ConstantValue = string | number;

const MAX_DEPTH = 12;

/**
 * Works out the string or number an expression stands for, when the code fixes it: a literal, a
 * `const` of the same or an enclosing scope, one exported from another file of the package, a
 * template or `+` of those, a property of a `const` object (`config.prefix`), or an `enum` member
 * (`Http.Created`). Nothing is run; anything that depends on input, the environment or a call is
 * `undefined`. A name shadowed by a parameter or a `let` is not followed.
 */
export class Constants {
  constructor(readonly world: World) {}

  value(node: ts.Node | undefined, depth = 0): ConstantValue | undefined {
    if (node === undefined || depth > MAX_DEPTH) return undefined;
    const e = unwrap(node);
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isNumericLiteral(e)) return Number(e.text);
    if (
      ts.isPrefixUnaryExpression(e) &&
      e.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(e.operand)
    )
      return -Number(e.operand.text);
    if (ts.isTemplateExpression(e)) {
      let out = e.head.text;
      for (const span of e.templateSpans) {
        const v = this.value(span.expression, depth + 1);
        if (v === undefined) return undefined;
        out += String(v) + span.literal.text;
      }
      return out;
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const l = this.value(e.left, depth + 1);
      const r = this.value(e.right, depth + 1);
      if (l === undefined || r === undefined) return undefined;
      return typeof l === 'number' && typeof r === 'number' ? l + r : `${String(l)}${String(r)}`;
    }
    if (ts.isIdentifier(e)) {
      const init = nodeOf(this.declaration(e, e.text, depth));
      return init === undefined || !ts.isExpression(init) ? undefined : this.value(init, depth + 1);
    }
    const access = accessOf(e);
    if (access !== undefined) {
      const owner = this.object(access.target, depth + 1);
      return owner === undefined ? undefined : this.member(owner, access.key, depth + 1);
    }
    return undefined;
  }

  /** The object literal or enum an expression names, to read a member of. */
  private object(node: ts.Expression, depth: number): Holder | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const e = unwrap(node);
    if (ts.isObjectLiteralExpression(e)) return { kind: 'object', node: e };
    if (ts.isIdentifier(e)) {
      const found = this.declaration(e, e.text, depth);
      if (found === undefined) return undefined;
      if (isModule(found)) return found;
      if (ts.isEnumDeclaration(found)) return { kind: 'enum', node: found };
      return this.object(found, depth + 1);
    }
    // `Object.freeze({ … })`
    if (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      e.expression.getText() === 'Object.freeze' &&
      e.arguments[0] !== undefined
    )
      return this.object(e.arguments[0], depth + 1);
    const access = accessOf(e);
    if (access !== undefined) {
      const owner = this.object(access.target, depth + 1);
      if (owner?.kind === 'object') {
        const init = propertyOf(owner.node, access.key);
        return init === undefined ? undefined : this.object(init, depth + 1);
      }
      if (owner?.kind === 'module') {
        const found = nodeOf(this.exported(owner.file, access.key, depth + 1));
        if (found === undefined) return undefined;
        if (ts.isEnumDeclaration(found)) return { kind: 'enum', node: found };
        return ts.isExpression(found) ? this.object(found, depth + 1) : undefined;
      }
    }
    return undefined;
  }

  private member(owner: Holder, key: string, depth: number): ConstantValue | undefined {
    if (owner.kind === 'object') return this.value(propertyOf(owner.node, key), depth);
    if (owner.kind === 'module') {
      const found = nodeOf(this.exported(owner.file, key, depth));
      return found !== undefined && ts.isExpression(found) ? this.value(found, depth) : undefined;
    }
    // An enum member: its initializer, or one more than the member before it (from 0).
    let next = 0;
    for (const m of owner.node.members) {
      const name = ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) ? m.name.text : undefined;
      const v = m.initializer === undefined ? next : this.value(m.initializer, depth);
      if (name === key) return v;
      if (typeof v !== 'number') return undefined;
      next = v + 1;
    }
    return undefined;
  }

  /**
   * What a name is declared as where it is used: a `const` initializer or an `enum` of an
   * enclosing scope, else an import from another file of the package.
   */
  private declaration(at: ts.Node, name: string, depth: number): Declared | undefined {
    // Up through the enclosing scopes to the file itself, which has no parent.
    let scope: ts.Node = at;
    while (!ts.isSourceFile(scope)) {
      scope = scope.parent;
      if (isFunctionScope(scope) && declaresParam(scope, name)) return undefined;
      const statements = statementsOf(scope);
      if (statements === undefined) continue;
      const found = declaredIn(statements, name);
      if (found === 'shadowed') return undefined;
      if (found !== undefined) return found;
    }
    const file = at.getSourceFile().fileName;
    const binding = this.world.importsOf(file).get(name);
    if (binding === undefined) return undefined;
    const target = this.world.fileOf(binding.specifier, file);
    if (target === undefined) return undefined;
    if (binding.namespace) return { kind: 'module', file: target };
    return this.exported(target, binding.name, depth + 1);
  }

  /** A top-level `const` or `enum` that `file` exports under `name`. */
  private exported(file: string, name: string, depth: number): Declared | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const sf = this.world.sources.get(file);
    if (sf === undefined) return undefined;
    // `export { local as name }` names a declaration of another name.
    let local = name;
    for (const s of sf.statements)
      if (
        ts.isExportDeclaration(s) &&
        s.moduleSpecifier === undefined &&
        s.exportClause !== undefined &&
        ts.isNamedExports(s.exportClause)
      )
        for (const el of s.exportClause.elements)
          if (el.name.text === name) local = (el.propertyName ?? el.name).text;
    const found = declaredIn(sf.statements, local);
    return found === 'shadowed' ? undefined : found;
  }
}

type Holder =
  | { kind: 'object'; node: ts.ObjectLiteralExpression }
  | { kind: 'enum'; node: ts.EnumDeclaration }
  | { kind: 'module'; file: string };
type Declared = ts.Expression | ts.EnumDeclaration | { kind: 'module'; file: string };

const isModule = (d: Declared): d is { kind: 'module'; file: string } => typeof d.kind === 'string';

/** The syntax node a declaration is, or `undefined` for a whole module. */
const nodeOf = (d: Declared | undefined): ts.Expression | ts.EnumDeclaration | undefined =>
  d === undefined || isModule(d) ? undefined : d;

function unwrap(node: ts.Node): ts.Node {
  let e = node;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isTypeAssertionExpression(e)
  )
    e = e.expression;
  return e;
}

function accessOf(e: ts.Node): { target: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(e)) return { target: e.expression, key: e.name.text };
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression))
    return { target: e.expression, key: e.argumentExpression.text };
  return undefined;
}

function propertyOf(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const name =
      ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name)
        ? p.name.text
        : undefined;
    if (name === key) return p.initializer;
  }
  return undefined;
}

function statementsOf(node: ts.Node): readonly ts.Statement[] | undefined {
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) return node.statements;
  return undefined;
}

const isFunctionScope = (n: ts.Node): n is ts.SignatureDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n);

function declaresParam(fn: ts.SignatureDeclaration, name: string): boolean {
  return fn.parameters.some((p) => bindsName(p.name, name));
}

function bindsName(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some((el) => !ts.isOmittedExpression(el) && bindsName(el.name, name));
}

/** A `const` with an initializer or an `enum` named `name` among `statements`; `shadowed` for a `let`, `var` or other binding. */
function declaredIn(
  statements: readonly ts.Statement[],
  name: string,
): ts.Expression | ts.EnumDeclaration | 'shadowed' | undefined {
  for (const s of statements) {
    if (ts.isEnumDeclaration(s) && s.name.text === name) return s;
    if (!ts.isVariableStatement(s)) continue;
    const isConst = (s.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const d of s.declarationList.declarations) {
      if (!bindsName(d.name, name)) continue;
      if (!isConst || !ts.isIdentifier(d.name) || d.initializer === undefined) return 'shadowed';
      return d.initializer;
    }
  }
  return undefined;
}
