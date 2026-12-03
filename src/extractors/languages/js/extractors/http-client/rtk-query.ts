import ts from 'typescript';
import { collectImports } from '../modules/imports.js';
import { hasLiteral, joinUrl, type UrlTemplate } from '../../../../contracts/url-template.js';
import type { HttpCall } from './calls.js';
import { urlOf, type Constants } from './url.js';

/**
 * RTK Query (`@reduxjs/toolkit/query`): an API slice declares its endpoints once,
 * `build.query({ query: (id) => `users/${id}` })` and
 * `build.mutation({ query: (body) => ({ url: 'users', method: 'POST', body }) })`, with the base
 * URL in the `baseQuery` (`fetchBaseQuery({ baseUrl: '/api' })`, or a custom one that takes
 * `baseUrl`). Each endpoint is one HTTP use, at its own line, so a consumer of another service's API
 * through RTK Query is linked like one that calls `fetch`.
 */
export function findRtkCalls(sf: ts.SourceFile, constants: Constants): HttpCall[] {
  const imports = collectImports(sf).bindings.filter((b) =>
    b.specifier.startsWith('@reduxjs/toolkit/query'),
  );
  // An `injectEndpoints` file need not import RTK at all: it imports the API it adds to.
  const calls: HttpCall[] = [];
  const variables = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      variables.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const createApi = new Set(imports.filter((b) => b.name === 'createApi').map((b) => b.local));

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const options = node.arguments[0];
      const isCreate = ts.isIdentifier(callee) && createApi.has(callee.text);
      const isInject =
        ts.isPropertyAccessExpression(callee) && callee.name.text === 'injectEndpoints';
      if ((isCreate || isInject) && options !== undefined && ts.isObjectLiteralExpression(options))
        readApi(options, node, sf, constants, variables, calls);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return calls;
}

function prop(object: ts.ObjectLiteralExpression, name: string): ts.Node | undefined {
  for (const p of object.properties) {
    if (!(
      ts.isPropertyAssignment(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isShorthandPropertyAssignment(p)
    ))
      continue;
    if ((ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name)
      return ts.isPropertyAssignment(p) ? p.initializer : p;
  }
  return undefined;
}

/** The expression a function returns: an arrow's body, or the one `return` of a block. */
function returned(fn: ts.Node | undefined): ts.Expression | undefined {
  if (fn === undefined) return undefined;
  const strip = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) ? strip(e.expression) : e;
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return strip(fn.body);
  const body =
    ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isMethodDeclaration(fn)
      ? fn.body
      : undefined;
  if (body === undefined || !ts.isBlock(body)) return undefined;
  for (const st of body.statements)
    if (ts.isReturnStatement(st) && st.expression !== undefined) return strip(st.expression);
  return undefined;
}

function baseUrlOf(
  options: ts.ObjectLiteralExpression,
  constants: Constants,
  variables: ReadonlyMap<string, ts.Expression>,
): UrlTemplate | undefined {
  let query = prop(options, 'baseQuery');
  // `baseQuery: rawBaseQuery`, with `const rawBaseQuery = fetchBaseQuery({ baseUrl })`.
  if (query !== undefined && ts.isIdentifier(query)) query = variables.get(query.text);
  // `baseQuery: retry(fetchBaseQuery({ baseUrl }), { maxRetries: 2 })`: any call that carries `baseUrl`.
  const found = (n: ts.Node | undefined, depth: number): UrlTemplate | undefined => {
    if (n === undefined || depth > 3) return undefined;
    if (ts.isIdentifier(n)) return found(variables.get(n.text), depth + 1);
    if (!ts.isCallExpression(n)) return undefined;
    for (const arg of n.arguments) {
      if (ts.isObjectLiteralExpression(arg)) {
        const value = prop(arg, 'baseUrl');
        if (value !== undefined && ts.isExpression(value)) return urlOf(value, constants);
      } else {
        const inner = found(arg, depth + 1);
        if (inner !== undefined) return inner;
      }
    }
    return undefined;
  };
  return found(query, 0);
}

function readApi(
  options: ts.ObjectLiteralExpression,
  _call: ts.CallExpression,
  sf: ts.SourceFile,
  constants: Constants,
  variables: ReadonlyMap<string, ts.Expression>,
  out: HttpCall[],
): void {
  const base = baseUrlOf(options, constants, variables);
  const endpoints = prop(options, 'endpoints');
  if (
    endpoints === undefined ||
    !(
      ts.isArrowFunction(endpoints) ||
      ts.isFunctionExpression(endpoints) ||
      ts.isMethodDeclaration(endpoints)
    )
  )
    return;
  const builder = endpoints.parameters[0]?.name;
  const list = returned(endpoints);
  if (
    builder === undefined ||
    !ts.isIdentifier(builder) ||
    list === undefined ||
    !ts.isObjectLiteralExpression(list)
  )
    return;
  for (const p of list.properties) {
    if (!ts.isPropertyAssignment(p)) continue;
    const def = p.initializer;
    // `build.query({ … })`, `build.mutation({ … })` and `build.infiniteQuery({ … })`
    if (
      !ts.isCallExpression(def) ||
      !ts.isPropertyAccessExpression(def.expression) ||
      !ts.isIdentifier(def.expression.expression) ||
      def.expression.expression.text !== builder.text ||
      !['query', 'mutation', 'infiniteQuery'].includes(def.expression.name.text)
    )
      continue;
    const spec = def.arguments[0];
    if (spec === undefined || !ts.isObjectLiteralExpression(spec)) continue;
    const result = returned(prop(spec, 'query'));
    if (result === undefined) continue;
    let urlExpr: ts.Expression | undefined = result;
    let method = 'GET';
    let body: ts.Expression | undefined;
    if (ts.isObjectLiteralExpression(result)) {
      const u = prop(result, 'url');
      urlExpr = u !== undefined && ts.isExpression(u) ? u : undefined;
      const m = prop(result, 'method');
      if (m !== undefined && ts.isExpression(m))
        method = ts.isStringLiteralLike(m) ? m.text.toUpperCase() : 'ANY';
      const b = prop(result, 'body');
      if (b !== undefined && ts.isExpression(b)) body = b;
    }
    const url = urlExpr === undefined ? undefined : urlOf(urlExpr, constants);
    if (url === undefined) continue;
    const full = joinUrl(base, url);
    if (!hasLiteral(full)) continue;
    out.push({
      client: 'rtk-query',
      method,
      url: full,
      line: sf.getLineAndCharacterOfPosition(def.getStart(sf)).line + 1,
      snippet: def.getText(sf).split('\n')[0]?.slice(0, 200) ?? '',
      ...(body === undefined ? {} : { body }),
      node: def,
    });
  }
}
