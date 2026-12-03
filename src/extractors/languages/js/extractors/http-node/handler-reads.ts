import ts from 'typescript';
import { Constants } from '../shapes/constants.js';
import { numberOf } from './express.js';
import { BodyReader, type Binding } from '../shapes/reads.js';
import { flatten, type BodyShapes } from '../shapes/send.js';
import type { FunctionNode, World } from '../shapes/world.js';
import type { HandlerReads } from './express.js';

/**
 * What a handler of Fastify, Koa, Hono or Hapi reads and sends, as Express's handlers are read
 * (`readFunction`, `bodyFieldsOf`, `responseFieldsOf`): the status codes it sends with a literal,
 * the request headers it reads, the request body fields it reads (followed through destructuring,
 * loops and the functions it passes the body to), and the fields of the success responses it sends.
 * Each framework names these its own way:
 *
 * | | body | headers | status | response |
 * | --- | --- | --- | --- | --- |
 * | Fastify `(request, reply)` | `request.body` | `request.headers.x` | `reply.code(n)`, `reply.status(n)` | `reply.send(obj)`, `return obj` |
 * | Koa `(ctx, next)` | `ctx.request.body` | `ctx.get('x')`, `ctx.headers.x`, `ctx.request.headers.x` | `ctx.status = n`, `ctx.throw(n)` | `ctx.body = obj` |
 * | Hono `(c)` | `await c.req.json()`, `c.req.valid('json')`, `c.req.parseBody()` | `c.req.header('x')` | `c.json(obj, n)`, `c.status(n)`, `c.text(t, n)`, `c.body(b, n)`, `c.notFound()` | `c.json(obj)` |
 * | Hapi `(request, h)` | `request.payload` | `request.headers.x` | `h.response(obj).code(n)`, `Boom.notFound()` | `return obj`, `h.response(obj)` |
 */
export type HandlerFramework = 'fastify' | 'koa' | 'hono' | 'hapi';

/** Hapi's Boom errors by name, as the status code each sends. */
const BOOM: Readonly<Record<string, number>> = {
  badRequest: 400,
  unauthorized: 401,
  paymentRequired: 402,
  forbidden: 403,
  notFound: 404,
  methodNotAllowed: 405,
  notAcceptable: 406,
  conflict: 409,
  resourceGone: 410,
  preconditionFailed: 412,
  entityTooLarge: 413,
  unsupportedMediaType: 415,
  badData: 422,
  tooManyRequests: 429,
  internal: 500,
  badImplementation: 500,
  notImplemented: 501,
  badGateway: 502,
  serverUnavailable: 503,
  gatewayTimeout: 504,
};

const NONE: HandlerReads = {
  statuses: [],
  headers: [],
  bodyFields: [],
  responseFields: [],
  requiredFields: [],
};

const nameOfParam = (fn: FunctionNode, index: number): string | undefined => {
  const p = fn.parameters[index];
  return p !== undefined && ts.isIdentifier(p.name) ? p.name.text : undefined;
};

/** `a.b.c` as `['a', 'b', 'c']` when the root is an identifier. */
function chain(expr: ts.Node): string[] | undefined {
  if (ts.isIdentifier(expr)) return [expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    const base = chain(expr.expression);
    return base === undefined ? undefined : [...base, expr.name.text];
  }
  return undefined;
}

const is = (expr: ts.Node, ...names: string[]): boolean => {
  const c = chain(expr);
  return c !== undefined && c.length === names.length && c.every((n, i) => n === names[i]);
};

const literalString = (e: ts.Expression | undefined): string | undefined =>
  e !== undefined && ts.isStringLiteralLike(e) ? e.text : undefined;
/** A status the code fixes: a literal, a constant or an `enum` member. */
const literalNumber = (e: ts.Expression | undefined, consts: Constants): number | undefined =>
  numberOf(e, consts);

export function readHandler(
  fn: FunctionNode,
  framework: HandlerFramework,
  file: string,
  world: World,
  shapes: BodyShapes,
): HandlerReads {
  if (fn.body === undefined) return NONE;
  const consts = new Constants(world);
  // A handler with no parameters (`() => ({ ok: true })`) reads nothing, but can still return a body.
  const first = nameOfParam(fn, 0) ?? '';
  const second = nameOfParam(fn, 1);

  // Which expressions are the body, by framework.
  const isBody = (e: ts.Node): boolean => {
    if (framework === 'fastify') return is(e, first, 'body');
    if (framework === 'hapi') return is(e, first, 'payload');
    if (framework === 'koa') return is(e, first, 'request', 'body');
    // Hono: `c.req.json()`, `c.req.parseBody()`, `c.req.valid('json' | 'form')`.
    if (!ts.isCallExpression(e)) return false;
    const callee = e.expression;
    if (is(callee, first, 'req', 'json') || is(callee, first, 'req', 'parseBody')) return true;
    return (
      is(callee, first, 'req', 'valid') &&
      ['json', 'form'].includes(literalString(e.arguments[0]) ?? '')
    );
  };
  const reader = new BodyReader(world, isBody);
  reader.run(fn, file, new Map<string, Binding>(), 0);

  const statuses = new Set<number>();
  const headers = new Set<string>();
  const query = new Set<string>();
  // The query object, by framework: `request.query`, `ctx.query`, `ctx.request.query`.
  const isQuery = (e: ts.Node): boolean =>
    is(e, first, 'query') || (framework === 'koa' && is(e, first, 'request', 'query'));
  const responses: ts.Expression[] = [];
  /** A response sent with no status, or a success one, gives the response fields. */
  const respond = (body: ts.Expression | undefined, status?: number) => {
    if (status !== undefined) statuses.add(status);
    if (body !== undefined && (status === undefined || status < 400)) responses.push(body);
  };
  // The headers object, by framework: `request.headers`, `ctx.headers`, `ctx.header`, `ctx.request.headers`.
  const isHeaders = (e: ts.Node): boolean =>
    is(e, first, 'headers') ||
    (framework === 'koa' &&
      (is(e, first, 'header') ||
        is(e, first, 'request', 'headers') ||
        is(e, first, 'request', 'header')));

  const visit = (node: ts.Node): void => {
    // Statuses and responses written as calls.
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const [a, b] = node.arguments;
      const c = ts.isPropertyAccessExpression(callee) ? chain(callee) : undefined;
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      if (framework === 'fastify' && second !== undefined && c !== undefined) {
        // `reply.code(201)`, `reply.status(201)`, `reply.code(201).send(x)`, `reply.send(x)`.
        if (c[0] === second && (method === 'code' || method === 'status')) {
          const code = literalNumber(a, consts);
          if (code !== undefined) statuses.add(code);
        }
      }
      if (framework === 'fastify' && second !== undefined && method === 'send') {
        respond(a, replyStatus(callee, second, consts));
      }
      if (framework === 'koa' && c !== undefined) {
        if (is(callee, first, 'throw')) {
          const code = literalNumber(a, consts);
          if (code !== undefined) statuses.add(code);
        }
        if (
          (is(callee, first, 'get') || is(callee, first, 'request', 'get')) &&
          literalString(a) !== undefined
        )
          headers.add((literalString(a) ?? '').toLowerCase());
      }
      if (framework === 'hono' && c !== undefined) {
        if (is(callee, first, 'req', 'header') && literalString(a) !== undefined)
          headers.add((literalString(a) ?? '').toLowerCase());
        if (is(callee, first, 'req', 'query') && literalString(a) !== undefined)
          query.add(literalString(a) ?? '');
        if (is(callee, first, 'json')) respond(a, literalNumber(b, consts));
        if (is(callee, first, 'text') || is(callee, first, 'body') || is(callee, first, 'html')) {
          const code = literalNumber(b, consts);
          if (code !== undefined) statuses.add(code);
        }
        if (is(callee, first, 'status')) {
          const code = literalNumber(a, consts);
          if (code !== undefined) statuses.add(code);
        }
        if (is(callee, first, 'notFound')) statuses.add(404);
      }
      if (framework === 'hapi') {
        // `h.response(x)` sends x; `.code(201)` on it, or on what is returned, sets the status.
        if (second !== undefined && is(callee, second, 'response'))
          respond(a, codeOn(node, consts));
        if (ts.isPropertyAccessExpression(callee) && BOOM[callee.name.text] !== undefined) {
          const root = chain(callee.expression);
          if (root?.length === 1 && /^boom$/i.test(root[0] ?? ''))
            statuses.add(BOOM[callee.name.text] ?? 500);
        }
      }
    }
    // Koa: `ctx.status = 201`, `ctx.body = x`.
    if (
      framework === 'koa' &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      if (is(node.left, first, 'status')) {
        const code = literalNumber(node.right, consts);
        if (code !== undefined) statuses.add(code);
      }
      if (is(node.left, first, 'body')) respond(node.right);
    }
    // Fastify and Hapi: what an async handler returns is the response.
    if (
      (framework === 'fastify' || framework === 'hapi') &&
      ts.isReturnStatement(node) &&
      node.expression !== undefined &&
      enclosingFunction(node) === fn
    )
      // `return reply.send(x)` and `return h.response(x)` are calls with no shape: read as calls above.
      respond(node.expression);
    // Query parameters read off the query object.
    if (ts.isPropertyAccessExpression(node) && isQuery(node.expression)) query.add(node.name.text);
    if (ts.isElementAccessExpression(node) && isQuery(node.expression)) {
      const key = literalString(node.argumentExpression);
      if (key !== undefined) query.add(key);
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      isQuery(node.initializer) &&
      ts.isObjectBindingPattern(node.name)
    )
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name;
        if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) query.add(key.text);
      }
    // Headers read off the headers object.
    if (ts.isElementAccessExpression(node) && isHeaders(node.expression)) {
      const key = literalString(node.argumentExpression);
      if (key !== undefined) headers.add(key.toLowerCase());
    }
    if (ts.isPropertyAccessExpression(node) && isHeaders(node.expression))
      headers.add(node.name.text.toLowerCase());
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      isHeaders(node.initializer) &&
      ts.isObjectBindingPattern(node.name)
    )
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name;
        if (ts.isIdentifier(key) || ts.isStringLiteralLike(key))
          headers.add(key.text.toLowerCase());
      }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  // An arrow function whose body is an expression returns it.
  if (
    (framework === 'fastify' || framework === 'hapi') &&
    ts.isArrowFunction(fn) &&
    !ts.isBlock(fn.body)
  )
    respond(fn.body);
  // Hono: `return c.json(...)` was read as a call above; an expression body too.

  const responseFields = new Set<string>();
  for (const r of responses) {
    const shape = shapes.bodyOf(r, file);
    if (shape !== undefined) for (const f of flatten(shape)) responseFields.add(f.path);
  }
  return {
    statuses: [...statuses].sort((x, y) => x - y),
    headers: [...headers].sort(),
    bodyFields: [...reader.reads].sort(),
    responseFields: [...responseFields].sort(),
    requiredFields: [],
    queryParams: [...query].sort(),
  };
}

/** The status a Fastify `reply.code(201).send(x)` chain sets, if it is a literal. */
function replyStatus(callee: ts.Expression, reply: string, consts: Constants): number | undefined {
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const target = callee.expression;
  if (
    ts.isCallExpression(target) &&
    ts.isPropertyAccessExpression(target.expression) &&
    ['code', 'status'].includes(target.expression.name.text) &&
    ts.isIdentifier(target.expression.expression) &&
    target.expression.expression.text === reply
  )
    return literalNumber(target.arguments[0], consts);
  return undefined;
}

/** The status a Hapi `h.response(x).code(201)` sets, read from the call that wraps the response. */
function codeOn(responseCall: ts.CallExpression, consts: Constants): number | undefined {
  const parent = responseCall.parent;
  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.name.text === 'code' &&
    ts.isCallExpression(parent.parent)
  )
    return literalNumber(parent.parent.arguments[0], consts);
  return undefined;
}

function enclosingFunction(node: ts.Node): ts.Node | undefined {
  for (let n = node.parent; !ts.isSourceFile(n); n = n.parent) if (ts.isFunctionLike(n)) return n;
  return undefined;
}
