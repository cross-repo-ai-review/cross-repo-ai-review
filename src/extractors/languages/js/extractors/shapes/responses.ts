import ts from 'typescript';
import { BodyReader, type Binding, type ReadSite } from './reads.js';
import type { BodyShapes, Shape } from './send.js';
import { flatten } from './send.js';
import type { World } from './world.js';
import { MAX_HOPS, nameOf, type FunctionNode } from './world.js';

// Response bodies, from both ends. A provider's fields are what its handlers pass to `res.json`
// and `res.send` for a success (no status, or one from 200 to 399), followed through the functions
// that build the object (a `toDto(row)` that returns a literal, up to MAX_HOPS calls). A consumer's
// are the fields read from the parsed body of a response, in the function that asked for it, or in
// the callers of that function when it returns the body, up to MAX_HOPS calls away.

/** The fields of the success responses a handler sends, sorted (`items[].price`). */
export function responseFieldsOf(
  handler: FunctionNode,
  file: string,
  shapes: BodyShapes,
): string[] {
  const res = handler.parameters[1]?.name;
  if (res === undefined || !ts.isIdentifier(res) || handler.body === undefined) return [];
  const found = new Set<string>();
  sentBy(handler.body, res.text, file, shapes, new Map(), 0, found);
  return [...found].sort();
}

/**
 * The success bodies sent through `res` inside `body`, and inside the helpers it hands `res` to
 * (`ok(res, data)`, `send(res, 200, order)`), up to MAX_HOPS calls away. In a helper, the parameter
 * that gets `res` is the response and the others stand for what the caller passed.
 */
function sentBy(
  body: ts.Node,
  res: string,
  file: string,
  shapes: BodyShapes,
  env: ReadonlyMap<string, Shape | undefined>,
  hops: number,
  found: Set<string>,
): void {
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const first = node.arguments[0];
      if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === 'json' || callee.name.text === 'send') &&
        first !== undefined &&
        succeeds(callee.expression, res)
      ) {
        const shape = shapes.bodyWith(first, file, env);
        if (shape !== undefined) for (const f of flatten(shape)) found.add(f.path);
      }
      const at = node.arguments.findIndex((a) => ts.isIdentifier(a) && a.text === res);
      const target =
        at === -1 || hops >= MAX_HOPS ? undefined : shapes.world.functionFor(file, callee);
      const param = target?.fn.parameters[at]?.name;
      if (
        target !== undefined &&
        param !== undefined &&
        ts.isIdentifier(param) &&
        target.fn.body !== undefined
      )
        sentBy(
          target.fn.body,
          param.text,
          target.file,
          shapes,
          shapes.argsFor(target.fn, node.arguments, file, env),
          hops + 1,
          found,
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
}

/** `res`, or `res.status(201)` with a success code: the receiver of a response that went well. */
function succeeds(receiver: ts.Expression, res: string): boolean {
  if (ts.isIdentifier(receiver)) return receiver.text === res;
  if (
    ts.isCallExpression(receiver) &&
    ts.isPropertyAccessExpression(receiver.expression) &&
    receiver.expression.name.text === 'status' &&
    ts.isIdentifier(receiver.expression.expression) &&
    receiver.expression.expression.text === res
  ) {
    const code = receiver.arguments[0];
    return code !== undefined && ts.isNumericLiteral(code) && Number(code.text) < 400;
  }
  return false;
}

/**
 * The fields the code reads from the parsed body of the response to `call` (`fetch`, axios, and
 * ofetch / `$fetch`), where each is read.
 */
export function responseReads(
  call: ts.CallExpression,
  family: string,
  file: string,
  world: World,
  /**
   * When the request is made by a helper that several callers use for different endpoints, the
   * calls of the one chain of callers that made this use: the body is read where only these call
   * the helper, so the fields one caller reads are not given to another caller's endpoint.
   */
  through?: ReadonlySet<ts.CallExpression>,
): ReadSite[] {
  const flow = new ValueFlow(world, through);
  for (const value of bodyValues(call, family)) flow.follow(value, file, 0);
  return flow.reader.sites;
}

/** The expressions that hold the parsed body of the response to a request. */
function bodyValues(call: ts.CallExpression, family: string): ts.Node[] {
  // ofetch and `$fetch` answer with the body itself.
  if (family === 'ofetch') return [call];
  const out: ts.Node[] = [];
  const member = family === 'axios' ? 'data' : 'json';
  let top: ts.Node = call;
  while (unwrapped(top.parent)) top = top.parent;
  // `(await fetch(url)).json()` and `(await axios.get(url)).data`, with no variable in between.
  const next = top.parent;
  if (ts.isPropertyAccessExpression(next) && next.name.text === member && next.expression === top)
    out.push(member === 'json' ? next.parent : next);
  // `const res = await fetch(url)` and then `res.json()`, `res.data`, or `const { data } = …`.
  const holder = top.parent;
  if (ts.isVariableDeclaration(holder) && holder.initializer === top)
    fromResponseName(holder.name, scopeOf(holder), family, member, out);
  // `fetch(url).then((res) => res.json())`: the callback's parameter is the response, as `res` is above.
  const callback = thenCallback(top.parent, top);
  const param = callback?.parameters[0];
  if (callback !== undefined && param !== undefined)
    fromResponseName(param.name, callback, family, member, out);
  return out;
}

/**
 * Where the parsed body comes out of a name that holds the response: `res.json()` (fetch) or
 * `res.data` (axios) read anywhere in `scope`, or `const { data } = …` for axios.
 */
function fromResponseName(
  name: ts.BindingName,
  scope: ts.Node,
  family: string,
  member: string,
  out: ts.Node[],
): void {
  if (ts.isIdentifier(name)) {
    const visit = (n: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === name.text &&
        n.name.text === member
      )
        out.push(member === 'json' ? callOf(n) : n);
      ts.forEachChild(n, visit);
    };
    visit(scope);
  } else if (family === 'axios' && ts.isObjectBindingPattern(name)) {
    for (const e of name.elements) if ((e.propertyName ?? e.name).getText() === 'data') out.push(e);
  }
}

type Callback = ts.ArrowFunction | ts.FunctionExpression;

/** The function given to `x.then(fn)`, when `access` is that `.then` and `x` is `receiver`. */
function thenCallback(access: ts.Node, receiver: ts.Node): Callback | undefined {
  if (
    !ts.isPropertyAccessExpression(access) ||
    access.name.text !== 'then' ||
    access.expression !== receiver ||
    !ts.isCallExpression(access.parent) ||
    access.parent.expression !== access
  )
    return undefined;
  const fn = access.parent.arguments[0];
  return fn !== undefined && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
    ? fn
    : undefined;
}

/**
 * What a callback of `.then(fn)` or `.catch(fn)` returns is what the promise that call makes
 * holds, so a body returned from it is still the body one link further down the chain. The
 * call that makes that promise, when `at` is what such a callback returns.
 */
function chainedCall(parent: ts.Node, at: ts.Node): ts.CallExpression | undefined {
  let fn: ts.Node | undefined;
  if (ts.isArrowFunction(parent) && parent.body === at) fn = parent;
  else if (ts.isReturnStatement(parent) && parent.expression === at) fn = scopeOf(parent);
  if (fn === undefined || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)))
    return undefined;
  const call = fn.parent;
  return ts.isCallExpression(call) &&
    call.arguments.includes(fn) &&
    ts.isPropertyAccessExpression(call.expression) &&
    (call.expression.name.text === 'then' || call.expression.name.text === 'catch')
    ? call
    : undefined;
}

function callOf(access: ts.PropertyAccessExpression): ts.Node {
  return access.parent;
}

function unwrapped(node: ts.Node): boolean {
  return (
    ts.isAwaitExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node)
  );
}

/** The function, or the file, a node is in. */
function scopeOf(node: ts.Node): ts.Node {
  let scope: ts.Node = node;
  while (
    !ts.isFunctionDeclaration(scope) &&
    !ts.isArrowFunction(scope) &&
    !ts.isFunctionExpression(scope) &&
    !ts.isSourceFile(scope)
  )
    scope = scope.parent;
  return scope;
}

/** Follows a value that holds a response body to the code that reads its fields. */
class ValueFlow {
  readonly reader: BodyReader;

  constructor(
    private readonly world: World,
    private readonly through?: ReadonlySet<ts.CallExpression>,
  ) {
    this.reader = new BodyReader(world);
  }

  follow(value: ts.Node, file: string, hops: number): void {
    // `const { data } = await axios.get(url)`: the name is the body.
    if (ts.isBindingElement(value)) {
      const scope = new Map<string, Binding>();
      this.reader.bind(value.name, '', scope, file);
      this.reader.runOver(scopeOf(value), file, scope, hops);
      return;
    }
    let at: ts.Node = value;
    for (;;) {
      const parent = at.parent;
      if (unwrapped(parent)) {
        at = parent;
        continue;
      }
      // `getUser(id).catch(() => null)` is still the body, or nothing.
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.name.text === 'catch' &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent
      ) {
        at = parent.parent;
        continue;
      }
      // `.then((r) => r.json())`: the promise that call makes holds the body.
      const chained = chainedCall(parent, at);
      if (chained !== undefined) {
        at = chained;
        continue;
      }
      break;
    }
    const parent = at.parent;
    const scope = new Map<string, Binding>();
    const next = thenCallback(parent, at);
    if (next !== undefined) {
      // `.then((order) => …)`: the callback's parameter is the body.
      const param = next.parameters[0];
      if (param === undefined) return;
      this.reader.bind(param.name, '', scope, file);
      this.reader.runOver(next, file, scope, hops);
    } else if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === at &&
      ['then', 'catch', 'finally'].includes(parent.name.text)
    ) {
      // `.then(setOrder)`, `.finally(…)`: a callback this cannot follow. `then` is a method of the
      // promise, not a field of the body.
      return;
    } else if (ts.isVariableDeclaration(parent) && parent.initializer === at) {
      this.reader.bind(parent.name, '', scope, file);
      this.reader.runOver(scopeOf(parent), file, scope, hops);
    } else if (
      (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
      parent.expression === at
    ) {
      // `(await getUser()).fullName`
      this.readMember(parent, file);
    } else if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
      // The body is what the function returns: read it where the function is called.
      const fn = scopeOf(parent);
      const name = ts.isSourceFile(fn) ? undefined : nameOf(fn as FunctionNode);
      if (name === undefined || hops >= MAX_HOPS) return;
      for (const caller of this.world.callersOf(file, name, fn as FunctionNode))
        if (this.through === undefined || this.through.has(caller.call))
          this.follow(caller.call, caller.file, hops + 1);
    }
  }

  private readMember(
    access: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    file: string,
  ): void {
    const name = ts.isPropertyAccessExpression(access)
      ? access.name.text
      : ts.isStringLiteralLike(access.argumentExpression)
        ? access.argumentExpression.text
        : undefined;
    if (name === undefined) return;
    const line = access.getSourceFile().getLineAndCharacterOfPosition(access.getStart()).line + 1;
    this.reader.sites.push({ path: name, file, line });
  }
}
