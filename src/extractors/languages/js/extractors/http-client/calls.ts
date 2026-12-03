import ts from 'typescript';
import { collectImports } from '../modules/imports.js';
import { hasLiteral, joinUrl, type UrlTemplate } from '../../../../contracts/url-template.js';
import { collectConstants, urlOf, type Constants } from './url.js';
import type { FunctionNode } from '../shapes/world.js';
import { findRtkCalls } from './rtk-query.js';

export interface HttpCall {
  client: string;
  method: string;
  url: UrlTemplate;
  line: number;
  snippet: string;
  /** Per status code the code compares the response with, the lines of the comparisons. */
  statusChecks?: Record<string, number[]>;
  /** Per header the call sets in a `headers` object written in it, lower case, the lines. */
  headers?: Record<string, number[]>;
  /** The `headers` object also spreads another, which may set any header. */
  spreadsHeaders?: boolean;
  /** Per query parameter the call sends (in the URL, or axios `params`, ky `searchParams`), the lines. */
  query?: Record<string, number[]>;
  /** The call sends query parameters the scan cannot name (a spread, a built string). */
  spreadsQuery?: boolean;
  /** The expression the call sends as its body, for the reader that follows it. */
  body?: ts.Expression;
  /** The call itself, for the reader that follows its response. */
  node: ts.CallExpression;
  /**
   * Set when the URL is built from parameters of the function the call is in (`fetch(BASE + path)`
   * in a helper): what the callers pass makes the URL, and `evaluate` reads it again with those
   * values in place of the parameters.
   */
  viaParameters?: ParameterizedUrl;
}

export interface ParameterizedUrl {
  /** The function whose parameters the URL uses. */
  fn: FunctionNode;
  /** The names of those parameters. */
  used: ReadonlySet<string>;
  /** The URL, with these values for (some of) the parameters. `undefined` when it cannot be read. */
  evaluate: (bindings: Constants) => UrlTemplate | undefined;
  /** The URL as the helper itself writes it, parameters as placeholders; `undefined` when it has none. */
  asWritten: UrlTemplate | undefined;
}

const VERBS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
// Package → client family. `got` and `ky` share the verb helpers with axios.
const FAMILIES: Readonly<Record<string, string>> = {
  axios: 'axios',
  ky: 'ky',
  got: 'got',
  ofetch: 'ofetch',
  'ofetch/node': 'ofetch',
  superagent: 'superagent',
  swr: 'swr',
  'swr/immutable': 'swr',
};
/** What a package's own import is called, when it is not the family name. */
const HOOKS: Readonly<Record<string, readonly string[]>> = { swr: ['useSWR', 'useSWRImmutable'] };
// Options that hold the base URL of an instance, per family.
const BASE_OPTIONS = ['baseURL', 'prefixUrl', 'baseUrl'];

interface Client {
  family: string;
  base?: UrlTemplate;
}

/** Every call through `fetch`, axios, ky, got, ofetch/`$fetch` or superagent whose URL can be read. */
export function findHttpCalls(sf: ts.SourceFile): HttpCall[] {
  const constants = collectConstants(sf);
  const clients = new Map<string, Client>();
  for (const b of collectImports(sf).bindings) {
    const family = FAMILIES[b.specifier];
    // `import { isAxiosError } from 'axios'` is a helper, not a client.
    if (
      family !== undefined &&
      (b.name === 'default' ||
        b.name === '*' ||
        b.name === family ||
        HOOKS[family]?.includes(b.name) === true)
    )
      clients.set(b.local, { family });
  }
  // Angular's `HttpClient`, however it is held: a constructor or class property, or a local.
  const angular = angularClients(sf);
  for (const local of angular.locals) clients.set(local, { family: 'angular' });
  clients.set('$fetch', { family: 'ofetch' });
  const calls: HttpCall[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      readInstance(node.name.text, node.initializer, clients, constants);
    if (ts.isCallExpression(node)) {
      const call = readCall(node, clients, constants, sf, angular.props);
      if (call !== undefined) calls.push(call);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...calls, ...findRtkCalls(sf, constants)];
}

/**
 * Where an Angular `HttpClient` is held in a file: properties of a class (`constructor(private
 * http: HttpClient)`, `private http = inject(HttpClient)`, `http: HttpClient`), reached as
 * `this.http`, and variables and parameters (`const http = inject(HttpClient)`).
 */
function angularClients(sf: ts.SourceFile): { props: Set<string>; locals: Set<string> } {
  const names = new Set(
    collectImports(sf)
      .bindings.filter((b) => b.specifier === '@angular/common/http' && b.name === 'HttpClient')
      .map((b) => b.local),
  );
  const out = { props: new Set<string>(), locals: new Set<string>() };
  if (names.size === 0) return out;
  const isType = (t: ts.TypeNode | undefined) =>
    t !== undefined &&
    ts.isTypeReferenceNode(t) &&
    ts.isIdentifier(t.typeName) &&
    names.has(t.typeName.text);
  const isInject = (e: ts.Expression | undefined) =>
    e !== undefined &&
    ts.isCallExpression(e) &&
    ts.isIdentifier(e.expression) &&
    e.expression.text === 'inject' &&
    e.arguments[0] !== undefined &&
    ts.isIdentifier(e.arguments[0]) &&
    names.has(e.arguments[0].text);
  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && isType(node.type)) {
      const isProperty = ts.getModifiers(node)?.length ?? 0;
      (isProperty > 0 ? out.props : out.locals).add(node.name.text);
    }
    if (
      ts.isPropertyDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      (isType(node.type) || isInject(node.initializer))
    )
      out.props.add(node.name.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      (isType(node.type) || isInject(node.initializer))
    )
      out.locals.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** `const api = axios.create({ baseURL })`, `ky.extend(...)`, `got.extend(...)`, `ofetch.create(...)`. */
function readInstance(
  name: string,
  init: ts.Expression,
  clients: Map<string, Client>,
  constants: Constants,
): void {
  if (!ts.isCallExpression(init) || !ts.isPropertyAccessExpression(init.expression)) return;
  const { expression, name: fn } = init.expression;
  if (!['create', 'extend'].includes(fn.text) || !ts.isIdentifier(expression)) return;
  const parent = clients.get(expression.text);
  if (parent === undefined) return;
  const options = init.arguments[0];
  const base =
    options !== undefined && ts.isObjectLiteralExpression(options)
      ? urlOption(options, BASE_OPTIONS, constants)
      : undefined;
  const joined =
    base !== undefined && parent.base !== undefined
      ? joinUrl(parent.base, base)
      : (base ?? parent.base);
  clients.set(
    name,
    joined === undefined ? { family: parent.family } : { family: parent.family, base: joined },
  );
}

function readCall(
  call: ts.CallExpression,
  clients: ReadonlyMap<string, Client>,
  constants: Constants,
  sf: ts.SourceFile,
  angularProps: ReadonlySet<string>,
): HttpCall | undefined {
  const callee = call.expression;
  const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
  const snippet = call.getText(sf).split('\n')[0]?.slice(0, 200) ?? '';
  const make = (
    client: string,
    method: string,
    urlExpr: ts.Expression | undefined,
    base?: UrlTemplate,
  ): HttpCall | undefined => {
    if (urlExpr === undefined) return undefined;
    const url = urlOf(urlExpr, constants);
    const full = url === undefined ? undefined : joinUrl(base, url);
    const viaParameters = parameterized(urlExpr, call, constants, base);
    // A URL with no literal part is skipped, unless the callers of the function it is built in
    // may give it one.
    if ((full === undefined || !hasLiteral(full)) && viaParameters === undefined) return undefined;
    const statusChecks = statusChecksOf(call, sf);
    const sent = headersOf(call, sf);
    const query = queryOf(call, url?.text, sf);
    const body = bodyOf(call, client);
    return {
      client,
      method,
      url: full ?? { text: '', anchored: false },
      line,
      snippet,
      ...(statusChecks === undefined ? {} : { statusChecks }),
      ...(sent === undefined ? {} : sent),
      ...(query === undefined ? {} : query),
      ...(body === undefined ? {} : { body }),
      node: call,
      ...(viaParameters === undefined ? {} : { viaParameters }),
    };
  };

  // fetch(url, { method })
  if (isFetch(callee)) return make('fetch', methodOf(call.arguments[1]), call.arguments[0]);

  // client(url, options) and client({ url, method })
  if (ts.isIdentifier(callee)) {
    const client = clients.get(callee.text);
    if (client === undefined) return undefined;
    const first = call.arguments[0];
    if (first !== undefined && ts.isObjectLiteralExpression(first))
      return fromConfig(client, first, constants, make);
    // SWR's key is often `[url, id]`: the URL is its first element.
    const key =
      client.family === 'swr' && first !== undefined && ts.isArrayLiteralExpression(first)
        ? first.elements[0]
        : first;
    // SWR's second argument is the fetcher, not options: its key is always fetched with GET.
    const method = client.family === 'swr' ? 'GET' : methodOf(call.arguments[1]);
    return make(client.family, method, key, client.base);
  }

  // this.http.get(url): an Angular `HttpClient` held by the class.
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isPropertyAccessExpression(callee.expression) &&
    callee.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
    angularProps.has(callee.expression.name.text)
  )
    return angularCall(callee.name.text, call, make);

  // client.get(url), client.request({ url, method })
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const client = clients.get(callee.expression.text);
    if (client === undefined) return undefined;
    const verb = callee.name.text;
    const first = call.arguments[0];
    if (VERBS.includes(verb)) return make(client.family, verb.toUpperCase(), first, client.base);
    if (client.family === 'angular') return angularCall(verb, call, make);
    if (verb === 'request' && first !== undefined && ts.isObjectLiteralExpression(first))
      return fromConfig(client, first, constants, make);
  }
  return undefined;
}

/** `http.get(url)`, `http.post(url, body)` and `http.request('GET', url)` on an Angular `HttpClient`. */
function angularCall(
  verb: string,
  call: ts.CallExpression,
  make: (
    c: string,
    m: string,
    u: ts.Expression | undefined,
    b?: UrlTemplate,
  ) => HttpCall | undefined,
): HttpCall | undefined {
  if (VERBS.includes(verb)) return make('angular', verb.toUpperCase(), call.arguments[0]);
  if (verb !== 'request') return undefined;
  const method = call.arguments[0];
  return make(
    'angular',
    method !== undefined && ts.isStringLiteralLike(method) ? method.text.toUpperCase() : 'ANY',
    call.arguments[1],
  );
}

function fromConfig(
  client: Client,
  config: ts.ObjectLiteralExpression,
  constants: Constants,
  make: (
    c: string,
    m: string,
    u: ts.Expression | undefined,
    b?: UrlTemplate,
  ) => HttpCall | undefined,
): HttpCall | undefined {
  const base = urlOption(config, BASE_OPTIONS, constants) ?? client.base;
  return make(client.family, methodOf(config), property(config, ['url']), base);
}

/** The function a call is in, when it is a named one the callers of can be found for. */
function enclosingFunction(node: ts.Node): FunctionNode | undefined {
  let n = node.parent;
  while (!ts.isSourceFile(n)) {
    if (
      ts.isFunctionDeclaration(n) ||
      ts.isArrowFunction(n) ||
      ts.isFunctionExpression(n) ||
      ts.isMethodDeclaration(n)
    )
      return n;
    n = n.parent;
  }
  return undefined;
}

/**
 * The URL of a call as a function of the parameters of the function it is in: `undefined` unless
 * the URL expression names one of them.
 */
function parameterized(
  urlExpr: ts.Expression,
  call: ts.CallExpression,
  constants: Constants,
  base: UrlTemplate | undefined,
): ParameterizedUrl | undefined {
  const fn = enclosingFunction(call);
  if (fn === undefined) return undefined;
  const params = new Set(
    fn.parameters.flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : [])),
  );
  const used = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && params.has(n.text)) used.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(urlExpr);
  if (used.size === 0) return undefined;
  // A parameter that is one value inside a path segment (`/users/${id}`) is already a placeholder
  // the linker matches, and the caller's own value would only make it worse. A parameter that
  // carries path structure is what the callers have to tell: the whole URL, a tail joined to a
  // base with no `/` between (`BASE + path`), or any value that has a `/` in it.
  const own = urlOf(urlExpr, constants);
  const asWritten = own === undefined ? undefined : joinUrl(base, own);
  const structural = asWritten === undefined || !hasLiteral(asWritten) || joinsPath(asWritten.text);
  return {
    fn,
    used,
    asWritten,
    evaluate: (bindings) => {
      const url = urlOf(urlExpr, new Map([...constants, ...bindings]));
      if (url === undefined) return undefined;
      const multiSegment = [...used].some(
        (name) => bindings.get(name)?.text.includes('/') === true,
      );
      return structural || multiSegment ? joinUrl(base, url) : undefined;
    },
  };
}

/** A placeholder that starts the URL, or follows text that does not end in `/`: `{base}/x`, `/api{path}`. */
function joinsPath(text: string): boolean {
  for (const match of text.matchAll(/\{[^{}]*\}/g)) {
    const before = text[match.index - 1];
    if (before === undefined || before !== '/') return true;
  }
  return false;
}

function isFetch(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) return callee.text === 'fetch';
  return (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'fetch' &&
    ts.isIdentifier(callee.expression) &&
    ['window', 'globalThis', 'self'].includes(callee.expression.text)
  );
}

function urlOption(
  config: ts.ObjectLiteralExpression,
  names: readonly string[],
  constants: Constants,
): UrlTemplate | undefined {
  const value = property(config, names);
  return value === undefined ? undefined : urlOf(value, constants);
}

/**
 * The `method` in an options object: `GET` when there are no options or they say none, `ANY` when
 * the scan cannot tell (a method that is not a literal, options passed in from a caller, or a
 * spread that may carry one). A `const` options object is read.
 */
function methodOf(options: ts.Expression | undefined, depth = 0): string {
  if (options === undefined) return 'GET';
  let e = options;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))
    e = e.expression;
  if (ts.isIdentifier(e) && depth < 4) {
    const init = constObject(e);
    return init === undefined ? 'ANY' : methodOf(init, depth + 1);
  }
  if (!ts.isObjectLiteralExpression(e)) return 'ANY';
  const value = property(e, ['method']);
  if (value !== undefined) {
    if (ts.isStringLiteralLike(value)) return value.text.toUpperCase();
    return 'ANY';
  }
  // No `method` of its own: a spread decides, when there is one.
  const spreads = e.properties.filter(ts.isSpreadAssignment);
  if (spreads.length === 0) return 'GET';
  const fromSpreads = spreads
    .map((s) => methodOf(s.expression, depth + 1))
    .filter((m) => m !== 'GET');
  return (
    fromSpreads.at(-1) ??
    (spreads.every((s) => ts.isIdentifier(s.expression) && constObject(s.expression) !== undefined)
      ? 'GET'
      : 'ANY')
  );
}

/** The object literal a `const` of an enclosing scope holds, when it does. */
function constObject(id: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node = id; !ts.isSourceFile(scope);) {
    scope = scope.parent;
    if (
      (ts.isFunctionDeclaration(scope) ||
        ts.isArrowFunction(scope) ||
        ts.isFunctionExpression(scope) ||
        ts.isMethodDeclaration(scope)) &&
      scope.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text)
    )
      return undefined;
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) ? scope.statements : undefined;
    for (const s of statements ?? []) {
      if (!ts.isVariableStatement(s) || (s.declarationList.flags & ts.NodeFlags.Const) === 0)
        continue;
      for (const d of s.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.name.text === id.text && d.initializer !== undefined) {
          let init = d.initializer;
          while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
          return ts.isObjectLiteralExpression(init) ? init : undefined;
        }
    }
  }
  return undefined;
}

function property(
  obj: ts.ObjectLiteralExpression,
  names: readonly string[],
): ts.Expression | undefined {
  for (const p of obj.properties) {
    if (
      ts.isPropertyAssignment(p) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      names.includes(p.name.text)
    )
      return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && names.includes(p.name.text)) return p.name;
  }
  return undefined;
}

/**
 * `const res = await fetch(url)` followed by `res.status === 409` (also `!==`, `==`, `!=`, and
 * `switch (res.status) { case 409: }`, with `statusCode` for got and superagent) in the same
 * function: the status codes the code tells apart, with the line of each comparison.
 */
function statusChecksOf(
  call: ts.CallExpression,
  sf: ts.SourceFile,
): Record<string, number[]> | undefined {
  let parent: ts.Node = call.parent;
  while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent))
    parent = parent.parent;
  if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return undefined;
  const variable = parent.name.text;
  let scope: ts.Node = parent;
  while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  const isStatus = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) &&
    ts.isIdentifier(e.expression) &&
    e.expression.text === variable &&
    (e.name.text === 'status' || e.name.text === 'statusCode');
  const found = new Map<number, Set<number>>();
  const add = (code: ts.Expression, at: ts.Node): void => {
    if (!ts.isNumericLiteral(code)) return;
    const line = sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1;
    const lines = found.get(Number(code.text)) ?? new Set<number>();
    lines.add(line);
    found.set(Number(code.text), lines);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && EQUALITY.includes(node.operatorToken.kind)) {
      if (isStatus(node.left)) add(node.right, node);
      else if (isStatus(node.right)) add(node.left, node);
    }
    if (ts.isSwitchStatement(node) && isStatus(node.expression))
      for (const clause of node.caseBlock.clauses)
        if (ts.isCaseClause(clause)) add(clause.expression, clause);
    ts.forEachChild(node, visit);
  };
  visit(scope);
  if (found.size === 0) return undefined;
  return Object.fromEntries(
    [...found]
      .sort(([a], [b]) => a - b)
      .map(([code, lines]) => [String(code), [...lines].sort((a, b) => a - b)]),
  );
}

const EQUALITY = [
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
];

/**
 * The headers a call sets in an object literal it is given, `{ headers: { 'x-key': key } }` (any
 * argument after the URL, so fetch options, axios configs and ky or got options all count), and
 * whether that object spreads another, which may set any header. A `headers` value that is not an
 * object literal says nothing.
 */
function headersOf(
  call: ts.CallExpression,
  sf: ts.SourceFile,
): { headers?: Record<string, number[]>; spreadsHeaders?: boolean } | undefined {
  const found = new Map<string, number[]>();
  let spreads = false;
  let seen = false;
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    const value = property(arg, ['headers']);
    if (value === undefined || !ts.isObjectLiteralExpression(value)) continue;
    seen = true;
    for (const p of value.properties) {
      if (ts.isSpreadAssignment(p)) {
        spreads = true;
        continue;
      }
      const name = p.name;
      if (!(ts.isIdentifier(name) || ts.isStringLiteralLike(name))) continue;
      const key = name.text.toLowerCase();
      const line = sf.getLineAndCharacterOfPosition(p.getStart(sf)).line + 1;
      found.set(key, [...(found.get(key) ?? []), line]);
    }
  }
  if (!seen) return undefined;
  return {
    ...(found.size === 0
      ? {}
      : { headers: Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b))) }),
    ...(spreads ? { spreadsHeaders: true } : {}),
  };
}

/**
 * The query parameters a call sends: the keys of its URL's query string (`/orders?status=open&page=`)
 * and of the object it gives as `params` (axios), `searchParams` (ky, got) or `query` (ofetch).
 * A placeholder in the query string (`?${qs}`), a spread in the object, or a value that is not an
 * object literal sends parameters the scan cannot name.
 */
function queryOf(
  call: ts.CallExpression,
  urlText: string | undefined,
  sf: ts.SourceFile,
): { query?: Record<string, number[]>; spreadsQuery?: boolean } | undefined {
  const found = new Map<string, number[]>();
  let spreads = false;
  let seen = false;
  const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
  const at = urlText === undefined ? -1 : queryStart(urlText);
  if (urlText !== undefined && at >= 0) {
    seen = true;
    for (const part of urlText
      .slice(at + 1)
      .split('#')[0]
      ?.split('&') ?? []) {
      const key = part.split('=')[0] ?? '';
      if (key === '') continue;
      if (/[{}]/.test(key)) spreads = true;
      else found.set(key, [...(found.get(key) ?? []), line]);
    }
  }
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    const value = property(arg, ['params', 'searchParams', 'query']);
    if (value === undefined) continue;
    seen = true;
    if (!ts.isObjectLiteralExpression(value)) {
      spreads = true;
      continue;
    }
    for (const p of value.properties) {
      if (ts.isSpreadAssignment(p)) {
        spreads = true;
        continue;
      }
      const name = p.name;
      if (!(ts.isIdentifier(name) || ts.isStringLiteralLike(name))) continue;
      const at2 = sf.getLineAndCharacterOfPosition(p.getStart(sf)).line + 1;
      found.set(name.text, [...(found.get(name.text) ?? []), at2]);
    }
  }
  if (!seen) return undefined;
  return {
    ...(found.size === 0
      ? {}
      : { query: Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b))) }),
    ...(spreads ? { spreadsQuery: true } : {}),
  };
}

/** Where a URL's query string starts: the first `?` outside a `{placeholder}`, or -1. */
function queryStart(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{') depth += 1;
    else if (c === '}') depth = Math.max(0, depth - 1);
    else if (c === '?' && depth === 0) return i;
  }
  return -1;
}

/**
 * What a call sends as its body: `body` (fetch, ofetch), `json` (ky, got) or `data` (axios) in an
 * options object, or the second argument of an axios `post`, `put` or `patch`.
 */
function bodyOf(call: ts.CallExpression, family: string): ts.Expression | undefined {
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    const value = property(arg, ['body', 'json', 'data']);
    if (value !== undefined) return value;
  }
  const callee = call.expression;
  if (
    (family === 'axios' || family === 'angular') &&
    ts.isPropertyAccessExpression(callee) &&
    ['post', 'put', 'patch'].includes(callee.name.text)
  )
    return call.arguments[1];
  return undefined;
}
