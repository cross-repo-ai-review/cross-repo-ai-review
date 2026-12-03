import ts from 'typescript';
import type { FunctionNode, World } from './world.js';

const MAX_DEPTH = 8;

/** What a name before a `.` stands for, when the code fixes it. */
type Holder =
  | { kind: 'object'; node: ts.ObjectLiteralExpression; file: string }
  | { kind: 'instance'; cls: ts.ClassLikeDeclaration; file: string }
  | { kind: 'class'; cls: ts.ClassLikeDeclaration; file: string };

/**
 * The function `x.m` names, when `x` is fixed by the code (recall plan, W-HTTP handlers): a `const`
 * object literal (its method, or a property holding a function), a `const` instance made with
 * `new C()` (a method of `C` or of a class it extends), `C` itself (a static method), or `this`
 * inside a class. `x` may be declared in this file or imported from another file of the package.
 * A `let`, a parameter, a call result or anything from outside the package is not followed.
 */
export function memberFunction(
  world: World,
  file: string,
  access: ts.PropertyAccessExpression,
): { file: string; fn: FunctionNode } | undefined {
  const holder = holderOf(world, file, access.expression, 0);
  return holder === undefined ? undefined : memberOf(world, holder, access.name.text, 0);
}

function holderOf(
  world: World,
  file: string,
  expr: ts.Expression,
  depth: number,
): Holder | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const e = unwrap(expr);
  if (e.kind === ts.SyntaxKind.ThisKeyword) {
    const cls = enclosingClass(e);
    return cls === undefined ? undefined : { kind: 'instance', cls, file };
  }
  if (ts.isObjectLiteralExpression(e)) return { kind: 'object', node: e, file };
  if (ts.isNewExpression(e)) {
    const cls = classOf(world, file, e.expression, depth + 1);
    return cls === undefined ? undefined : { kind: 'instance', ...cls };
  }
  if (ts.isClassExpression(e)) return { kind: 'class', cls: e, file };
  if (!ts.isIdentifier(e)) return undefined;
  const found = declared(world, file, e, e.text, depth + 1);
  if (found === undefined) return undefined;
  if (ts.isClassDeclaration(found.node))
    return { kind: 'class', cls: found.node, file: found.file };
  return holderOf(world, found.file, found.node, depth + 1);
}

function classOf(
  world: World,
  file: string,
  expr: ts.Expression,
  depth: number,
): { cls: ts.ClassLikeDeclaration; file: string } | undefined {
  const holder = holderOf(world, file, expr, depth);
  return holder?.kind === 'class' ? { cls: holder.cls, file: holder.file } : undefined;
}

function memberOf(
  world: World,
  holder: Holder,
  name: string,
  depth: number,
): { file: string; fn: FunctionNode } | undefined {
  if (depth > MAX_DEPTH) return undefined;
  if (holder.kind === 'object') {
    for (const p of holder.node.properties) {
      if (p.name === undefined || propertyName(p.name) !== name) continue;
      if (ts.isMethodDeclaration(p)) return { file: holder.file, fn: p };
      if (ts.isPropertyAssignment(p)) {
        const init = unwrap(p.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
          return { file: holder.file, fn: init };
        if (ts.isIdentifier(init)) return functionNamed(world, holder.file, init);
      }
      if (ts.isShorthandPropertyAssignment(p)) return functionNamed(world, holder.file, p.name);
    }
    return undefined;
  }
  const wantStatic = holder.kind === 'class';
  for (const m of holder.cls.members) {
    if (m.name === undefined || propertyName(m.name) !== name) continue;
    const isStatic = ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static;
    if (Boolean(isStatic) !== wantStatic) continue;
    if (ts.isMethodDeclaration(m) && m.body !== undefined) return { file: holder.file, fn: m };
    // `handle = (req, res) => {…}`: a class field holding an arrow.
    if (ts.isPropertyDeclaration(m) && m.initializer !== undefined) {
      const init = unwrap(m.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        return { file: holder.file, fn: init };
    }
  }
  // Not its own: a class it extends.
  const base = holder.cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
    ?.types[0]?.expression;
  if (base === undefined) return undefined;
  const parent = classOf(world, holder.file, base, depth + 1);
  return parent === undefined
    ? undefined
    : memberOf(world, { kind: holder.kind, ...parent }, name, depth + 1);
}

function functionNamed(
  world: World,
  file: string,
  name: ts.Identifier,
): { file: string; fn: FunctionNode } | undefined {
  return world.functionFor(file, name);
}

/**
 * What a name is declared as where it is used: a `const` initializer or a class of an enclosing
 * scope, else what another file of the package exports under the name it was imported by.
 */
function declared(
  world: World,
  file: string,
  at: ts.Node,
  name: string,
  depth: number,
): { file: string; node: ts.Expression | ts.ClassDeclaration } | undefined {
  let scope: ts.Node = at;
  while (!ts.isSourceFile(scope)) {
    scope = scope.parent;
    if (isFunctionScope(scope) && scope.parameters.some((p) => binds(p.name, name)))
      return undefined;
    const statements = statementsOf(scope);
    if (statements === undefined) continue;
    const found = declaredIn(statements, name);
    if (found === 'shadowed') return undefined;
    if (found !== undefined) return { file, node: found };
  }
  const binding = world.importsOf(file).get(name);
  if (binding === undefined || binding.namespace) return undefined;
  const target = world.fileOf(binding.specifier, file);
  return target === undefined ? undefined : exported(world, target, binding.name, depth + 1);
}

/** What `file` exports as `name`: a `const`, a class, or (for `default`) the exported expression. */
function exported(
  world: World,
  file: string,
  name: string,
  depth: number,
): { file: string; node: ts.Expression | ts.ClassDeclaration } | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const sf = world.sources.get(file);
  if (sf === undefined) return undefined;
  let local = name;
  for (const s of sf.statements) {
    if (name === 'default' && ts.isExportAssignment(s)) {
      const e = unwrap(s.expression);
      if (!ts.isIdentifier(e)) return { file, node: e };
      local = e.text;
    }
    if (name === 'default' && ts.isClassDeclaration(s) && isDefaultExport(s))
      return { file, node: s };
    if (
      ts.isExportDeclaration(s) &&
      s.moduleSpecifier === undefined &&
      s.exportClause !== undefined &&
      ts.isNamedExports(s.exportClause)
    )
      for (const el of s.exportClause.elements)
        if (el.name.text === name) local = (el.propertyName ?? el.name).text;
  }
  const found = declaredIn(sf.statements, local);
  return found === undefined || found === 'shadowed' ? undefined : { file, node: found };
}

function declaredIn(
  statements: readonly ts.Statement[],
  name: string,
): ts.Expression | ts.ClassDeclaration | 'shadowed' | undefined {
  for (const s of statements) {
    if (ts.isClassDeclaration(s) && s.name?.text === name) return s;
    if (!ts.isVariableStatement(s)) continue;
    const isConst = (s.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const d of s.declarationList.declarations) {
      if (!binds(d.name, name)) continue;
      if (!isConst || !ts.isIdentifier(d.name) || d.initializer === undefined) return 'shadowed';
      return d.initializer;
    }
  }
  return undefined;
}

const isDefaultExport = (s: ts.ClassDeclaration): boolean =>
  (s.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
  (s.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

function enclosingClass(node: ts.Node): ts.ClassLikeDeclaration | undefined {
  let at: ts.Node = node;
  while (!ts.isSourceFile(at)) {
    at = at.parent;
    // An arrow keeps `this`; a function expression or declaration does not.
    if (ts.isFunctionExpression(at) || ts.isFunctionDeclaration(at)) return undefined;
    if (ts.isClassDeclaration(at) || ts.isClassExpression(at)) return at;
  }
  return undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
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

function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)
    ? name.text
    : undefined;
}

function statementsOf(node: ts.Node): readonly ts.Statement[] | undefined {
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) return node.statements;
  return undefined;
}

const isFunctionScope = (n: ts.Node): n is ts.SignatureDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n);

function binds(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some((el) => !ts.isOmittedExpression(el) && binds(el.name, name));
}
