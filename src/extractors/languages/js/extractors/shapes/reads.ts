import ts from 'typescript';
import type { World } from './world.js';
import { MAX_HOPS, type FunctionNode } from './world.js';

// Which fields of a request body a handler reads, followed through what it does with the body:
// destructuring, `body.x`, a loop or `map` over an array field, and calls that pass it on to
// another function (up to MAX_HOPS, also in another file). A path is `lines[].unitPrice`.

export type Binding = { kind: 'body'; path: string } | { kind: 'req' };

const ITERATORS = new Set(['map', 'forEach', 'filter', 'some', 'every', 'find', 'flatMap']);
// Names that are methods or properties of arrays, strings and objects, never fields of a body.
const NOT_FIELDS = new Set(['length', 'toString', 'hasOwnProperty', 'constructor']);

const join = (base: string, name: string) => (base === '' ? name : `${base}.${name}`);

/** The request body fields a handler reads, sorted. `handler` is a route handler `(req, res) => …`. */
export function bodyFieldsOf(handler: FunctionNode, file: string, world: World): string[] {
  const reader = new BodyReader(world);
  const [req] = handler.parameters;
  if (req === undefined || !ts.isIdentifier(req.name)) return [];
  reader.run(handler, file, new Map([[req.name.text, { kind: 'req' }]]), 0);
  return [...reader.reads].sort();
}

export interface ReadSite {
  path: string;
  file: string;
  line: number;
}

/**
 * Follows a value through the code that reads its fields: the request body in a handler, or the
 * body of a response in the code that asked for it. `scope` says which names stand for it.
 */
export class BodyReader {
  /** Every field read, with where. */
  readonly sites: ReadSite[] = [];
  private readonly seen = new Set<string>();

  get reads(): ReadonlySet<string> {
    return new Set(this.sites.map((s) => s.path));
  }

  private record(path: string, node: ts.Node, file: string): void {
    const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
    this.sites.push({ path, file, line });
  }

  /**
   * `isBody` says which expressions are the request body itself in a framework that does not
   * write it `req.body`: `request.payload` (Hapi), `ctx.request.body` (Koa), `await c.req.json()`
   * (Hono). Absent, only Express's `req.body` is.
   */
  constructor(
    private readonly world: World,
    private readonly isBody?: (expr: ts.Node) => boolean,
  ) {}

  run(fn: FunctionNode, file: string, scope: Map<string, Binding>, hops: number): void {
    if (fn.body !== undefined) this.visit(fn.body, file, scope, hops);
  }

  /** Reads everything under a node (a function, or a whole file for code outside any function). */
  runOver(node: ts.Node, file: string, scope: Map<string, Binding>, hops: number): void {
    this.visit(node, file, scope, hops);
  }

  /** Where in the body an expression is, when it is the body or a part of it. */
  private where(
    expr: ts.Node,
    scope: ReadonlyMap<string, Binding>,
    file: string,
  ): string | undefined {
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    )
      return this.where(expr.expression, scope, file);
    // `body ?? {}` and `body || {}`.
    if (
      ts.isBinaryExpression(expr) &&
      [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(
        expr.operatorToken.kind,
      )
    )
      return this.where(expr.left, scope, file);
    if (ts.isAwaitExpression(expr)) return this.where(expr.expression, scope, file);
    if (this.isBody?.(expr) === true) return '';
    if (ts.isIdentifier(expr)) {
      const found = scope.get(expr.text);
      return found?.kind === 'body' ? found.path : undefined;
    }
    const member = memberOf(expr);
    if (member === undefined) return undefined;
    // `req.body` is the body itself.
    if (member.name === 'body' && this.isReq(member.object, scope)) return '';
    const base = this.where(member.object, scope, file);
    if (base === undefined || NOT_FIELDS.has(member.name)) return undefined;
    // `x.map(...)` is a method call, not a read of a field called map.
    if (ts.isCallExpression(expr.parent) && expr.parent.expression === expr) return undefined;
    const path = join(base, member.name);
    this.record(path, expr, file);
    return path;
  }

  private isReq(expr: ts.Node, scope: ReadonlyMap<string, Binding>): boolean {
    return ts.isIdentifier(expr) && scope.get(expr.text)?.kind === 'req';
  }

  /** Binds the names of a pattern (or a plain name) to the parts of the body at `path`. */
  bind(name: ts.BindingName, path: string, scope: Map<string, Binding>, file: string): void {
    if (ts.isIdentifier(name)) {
      scope.set(name.text, { kind: 'body', path });
      return;
    }
    if (!ts.isObjectBindingPattern(name)) return;
    for (const element of name.elements) {
      if (element.dotDotDotToken !== undefined) {
        this.bind(element.name, path, scope, file);
        continue;
      }
      const key = element.propertyName ?? element.name;
      const field = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : undefined;
      if (field === undefined) continue;
      const child = join(path, field);
      this.record(child, element, file);
      this.bind(element.name, child, scope, file);
    }
  }

  private visit(node: ts.Node, file: string, scope: Map<string, Binding>, hops: number): void {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const path = this.where(node.initializer, scope, file);
      if (path !== undefined) this.bind(node.name, path, scope, file);
      else if (this.isReq(node.initializer, scope) && ts.isIdentifier(node.name))
        scope.set(node.name.text, { kind: 'req' });
    } else if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const path = this.where(node.expression, scope, file);
      const [declaration] = node.initializer.declarations;
      if (path !== undefined && declaration !== undefined)
        this.bind(declaration.name, `${path}[]`, scope, file);
    } else if (ts.isCallExpression(node)) {
      if (this.iterate(node, file, scope, hops)) return;
      this.follow(node, file, scope, hops);
    } else if (memberOf(node) !== undefined) {
      this.where(node, scope, file);
    }
    ts.forEachChild(node, (child) => {
      this.visit(child, file, scope, hops);
    });
  }

  /** `items.map((l) => …)`: the callback's first parameter is one element of the array. */
  private iterate(
    call: ts.CallExpression,
    file: string,
    scope: Map<string, Binding>,
    hops: number,
  ): boolean {
    const callee = call.expression;
    const callback = call.arguments[0];
    if (
      !ts.isPropertyAccessExpression(callee) ||
      !ITERATORS.has(callee.name.text) ||
      callback === undefined ||
      !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
    )
      return false;
    const path = this.where(callee.expression, scope, file);
    if (path === undefined) return false;
    const inner = new Map(scope);
    const [item] = callback.parameters;
    if (item !== undefined) this.bind(item.name, `${path}[]`, inner, file);
    this.run(callback, file, inner, hops);
    // The other arguments and the array expression itself are still read.
    ts.forEachChild(callee.expression, (child) => {
      this.visit(child, file, scope, hops);
    });
    for (const arg of call.arguments.slice(1)) this.visit(arg, file, scope, hops);
    return true;
  }

  /** `validate(body)`, `check(req)`: read the callee with its parameter standing for the argument. */
  private follow(
    call: ts.CallExpression,
    file: string,
    scope: ReadonlyMap<string, Binding>,
    hops: number,
  ): void {
    if (hops >= MAX_HOPS) return;
    const target = this.world.functionFor(file, call.expression);
    if (target === undefined) return;
    const inner = new Map<string, Binding>();
    call.arguments.forEach((arg, i) => {
      const param = target.fn.parameters[i];
      if (param === undefined) return;
      const path = this.where(arg, scope, file);
      if (path !== undefined) this.bind(param.name, path, inner, file);
      else if (this.isReq(arg, scope) && ts.isIdentifier(param.name))
        inner.set(param.name.text, { kind: 'req' });
    });
    if (inner.size === 0) return;
    const key = `${target.file}#${String(target.fn.pos)}#${[...inner].map(([n, b]) => `${n}=${b.kind === 'req' ? '@' : b.path}`).join(',')}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.run(target.fn, target.file, inner, hops + 1);
  }
}

function memberOf(node: ts.Node): { object: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return { object: node.expression, name: node.argumentExpression.text };
  return undefined;
}
