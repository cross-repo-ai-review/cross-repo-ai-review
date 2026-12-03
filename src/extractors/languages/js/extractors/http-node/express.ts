import ts from 'typescript';
import type { Constants } from '../shapes/constants.js';
import { memberFunction } from '../shapes/members.js';
import { collectImports, type ImportBinding } from '../modules/imports.js';
import { collectFunctions, type FunctionNode } from '../shapes/world.js';

export const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'all'];

export interface FileRoute {
  owner: string;
  method: string;
  path: string;
  line: number;
  /** What the route's own handlers do, and the handlers it takes from other files. */
  handlers: Handlers;
  /** The types the route's body is declared as (a NestJS `@Body() dto: Dto`), read by `shapes/declared.ts`. */
  bodyTypes?: ts.TypeNode[];
}

/** What a handler is seen to do: status codes sent with a literal, request headers read. */
export interface HandlerReads {
  statuses: number[];
  /** Lower case. */
  headers: string[];
  /** Fields of the request body the handler reads, as `lines[].unitPrice`. */
  bodyFields: string[];
  /** Fields of the success responses the handler sends. */
  responseFields: string[];
  /** The body fields a declared schema or type says a caller must send; see `shapes/declared.ts`. */
  requiredFields: string[];
  /** The query parameters the handler reads (`req.query.page`) or declares, sorted. */
  queryParams?: string[];
  /** The query parameters a declared schema or type says a caller must send. */
  requiredQueryParams?: string[];
}

/** A handler named from another file: `import { internalAuth } from './auth'`, `auth.check`. */
export interface ImportedHandler {
  specifier: string;
  name: string;
}

export interface Handlers {
  /** The calls among the handlers that may check the body with a schema (`validate(schema)`), for `shapes/declared.ts`. */
  validators: ts.CallExpression[];
  reads: HandlerReads;
  /** The handlers written in the call or named from this file, for the readers that follow calls. */
  functions: FunctionNode[];
  imported: ImportedHandler[];
  /** Methods of an object or class named as handlers (`orders.get`, `c.get.bind(c)`), resolved to where they are written. */
  members?: { file: string; fn: FunctionNode; reads: HandlerReads }[];
  /** A route's declared `schema` (Fastify's route options): `{ body, response, querystring }`. */
  schemas?: ts.Expression[];
}

/** `owner.use(handler)`: middleware for every route of the owner, and of what it mounts. */
export interface FileMiddleware {
  owner: string;
  handlers: Handlers;
}

/** `owner.use(prefix, child)`: `child` is a local router, or a name imported from `specifier`. */
export interface FileMount {
  owner: string;
  prefix: string;
  child: { local: string } | { specifier: string; name: string };
}

/** The Node.js HTTP frameworks `http-node` reads. */
export type NodeFramework = 'express' | 'fastify' | 'koa' | 'hono' | 'nestjs' | 'hapi';

export interface ExpressFile {
  /** Which framework's calls this file's routes were read from (Express when not said). */
  framework?: NodeFramework;
  /** Variables holding an app or a router, with which one. */
  owners: Map<string, 'app' | 'router'>;
  routes: FileRoute[];
  mounts: FileMount[];
  middleware: FileMiddleware[];
  /** What `module.exports = x` / `export default x` / `export const x` hand to other files. */
  defaultExport?: string;
  namedExports: Map<string, string>;
}

/** Reads one file for Express apps, routers, the routes on them and the routers mounted on them. */
export function analyseExpressFile(sf: ts.SourceFile, consts?: Constants): ExpressFile {
  const { bindings } = collectImports(sf);
  const fromExpress = bindings.filter((b) => b.specifier === 'express');
  const factory = new Set(
    fromExpress.filter((b) => b.name === 'default' || b.name === '*').map((b) => b.local),
  );
  const routerFactory = new Set(fromExpress.filter((b) => b.name === 'Router').map((b) => b.local));
  const file: ExpressFile = {
    owners: new Map(),
    routes: [],
    mounts: [],
    middleware: [],
    namedExports: new Map(),
  };
  const imported = new Map(bindings.map((b) => [b.local, b] as const));
  const functions = collectFunctions(sf);

  const kindOf = (init: ts.Expression): 'app' | 'router' | undefined => {
    if (!ts.isCallExpression(init)) return undefined;
    const callee = init.expression;
    if (ts.isIdentifier(callee))
      return factory.has(callee.text)
        ? 'app'
        : routerFactory.has(callee.text)
          ? 'router'
          : undefined;
    // `express.Router()`, and `require('express')()`.
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Router')
      return ts.isIdentifier(callee.expression) && factory.has(callee.expression.text)
        ? 'router'
        : undefined;
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const kind = kindOf(node.initializer);
      if (kind !== undefined) file.owners.set(node.name.text, kind);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (file.owners.size === 0) return file;

  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) readCall(node, sf, file, imported, functions, consts);
    else readExport(node, file);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return file;
}

function readCall(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  file: ExpressFile,
  imported: ReadonlyMap<string, ImportBinding>,
  functions: ReadonlyMap<string, FunctionNode>,
  consts?: Constants,
): void {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return;
  const method = callee.name.text;
  const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;

  if (method === 'use' && ts.isIdentifier(callee.expression)) {
    const owner = callee.expression.text;
    if (!file.owners.has(owner)) return;
    const args = call.arguments;
    const prefix = args.length > 1 ? literal(args[0], consts) : '';
    const last = args[args.length - 1];
    if (prefix === undefined || last === undefined) return;
    const child = childOf(last, file, imported);
    if (child !== undefined) file.mounts.push({ owner, prefix, child });
    // `router.use(auth)`: handlers with no path run for every route of the owner.
    if (args.length === 1 || prefix === '')
      file.middleware.push({
        owner,
        handlers: handlersOf(args.length === 1 ? args : args.slice(1), functions, imported, consts),
      });
    return;
  }

  if (!HTTP_METHODS.includes(method)) return;
  const base = routeBase(callee.expression, file, consts);
  if (base !== undefined) {
    // `app.route('/x').get(handler)`: the path is on the `route` call, not on this one.
    const handlers = handlersOf(call.arguments, functions, imported, consts);
    for (const path of base.paths)
      file.routes.push({ owner: base.owner, method: method.toUpperCase(), path, line, handlers });
    return;
  }
  if (!ts.isIdentifier(callee.expression) || !file.owners.has(callee.expression.text)) return;
  // `app.get('setting')` reads a setting, a route has a path and at least one handler.
  if (call.arguments.length < 2) return;
  const handlers = handlersOf(call.arguments.slice(1), functions, imported, consts);
  for (const path of paths(call.arguments[0], consts))
    file.routes.push({
      owner: callee.expression.text,
      method: method.toUpperCase(),
      path,
      line,
      handlers,
    });
}

/**
 * What the handlers of a route do. A handler written in the route call or named from this file is
 * read; one imported from another file is returned as a reference, for the caller to resolve.
 */
export function handlersOf(
  args: readonly ts.Expression[],
  functions: ReadonlyMap<string, FunctionNode>,
  imported: ReadonlyMap<string, ImportBinding>,
  consts?: Constants,
): Handlers {
  const reads: HandlerReads[] = [];
  const functionNodes: FunctionNode[] = [];
  const refs: ImportedHandler[] = [];
  const validators: ts.CallExpression[] = [];
  const schemas: ts.Expression[] = [];
  const members: NonNullable<Handlers['members']> = [];
  for (const raw of args) {
    // `c.get.bind(c)` hands over `c.get`.
    const arg =
      ts.isCallExpression(raw) &&
      ts.isPropertyAccessExpression(raw.expression) &&
      raw.expression.name.text === 'bind' &&
      ts.isPropertyAccessExpression(raw.expression.expression)
        ? raw.expression.expression
        : raw;
    // Fastify's route options, `{ schema: { body, response } }`, written beside the handler.
    if (ts.isObjectLiteralExpression(arg)) {
      const schema = arg.properties.find(
        (p): p is ts.PropertyAssignment =>
          ts.isPropertyAssignment(p) && p.name.getText() === 'schema',
      );
      if (schema !== undefined) schemas.push(schema.initializer);
    }
    // `validate(schema)`, `celebrate({ body })`, `zValidator('json', schema)`: a call among the handlers.
    if (ts.isCallExpression(arg)) validators.push(arg);
    const member = ts.isPropertyAccessExpression(arg)
      ? memberHandler(arg, imported, consts)
      : undefined;
    if (member !== undefined) {
      members.push({ ...member, reads: readFunction(member.fn, consts) });
      continue;
    }
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
      reads.push(readFunction(arg, consts));
      functionNodes.push(arg);
    } else if (ts.isIdentifier(arg)) {
      const local = functions.get(arg.text);
      const binding = imported.get(arg.text);
      if (local !== undefined) {
        reads.push(readFunction(local, consts));
        functionNodes.push(local);
      } else if (binding !== undefined)
        refs.push({
          specifier: binding.specifier,
          name: binding.namespace ? 'default' : binding.name,
        });
    } else if (
      ts.isPropertyAccessExpression(arg) &&
      ts.isIdentifier(arg.expression) &&
      imported.has(arg.expression.text)
    ) {
      // `handlers.remove`, with `handlers` a namespace or the default import of a file.
      const binding = imported.get(arg.expression.text);
      if (binding !== undefined && (binding.namespace || binding.name === 'default'))
        refs.push({ specifier: binding.specifier, name: arg.name.text });
    }
  }
  return {
    reads: mergeReads(reads),
    functions: functionNodes,
    imported: refs,
    validators,
    ...(members.length === 0 ? {} : { members }),
    ...(schemas.length === 0 ? {} : { schemas }),
  };
}

/**
 * `orders.get` as a handler, when `orders` is an object, instance or class the code fixes. A member
 * of a namespace or default import of a module of functions is left to the import references.
 */
function memberHandler(
  arg: ts.PropertyAccessExpression,
  imported: ReadonlyMap<string, ImportBinding>,
  consts: Constants | undefined,
): { file: string; fn: FunctionNode } | undefined {
  if (consts === undefined) return undefined;
  if (ts.isIdentifier(arg.expression)) {
    const binding = imported.get(arg.expression.text);
    if (binding?.namespace === true) return undefined;
  }
  return memberFunction(consts.world, arg.getSourceFile().fileName, arg);
}

export function mergeReads(list: readonly HandlerReads[]): HandlerReads {
  return {
    statuses: [...new Set(list.flatMap((r) => r.statuses))].sort((a, b) => a - b),
    headers: [...new Set(list.flatMap((r) => r.headers))].sort(),
    bodyFields: [...new Set(list.flatMap((r) => r.bodyFields))].sort(),
    responseFields: [...new Set(list.flatMap((r) => r.responseFields))].sort(),
    requiredFields: [...new Set(list.flatMap((r) => r.requiredFields))].sort(),
    queryParams: [...new Set(list.flatMap((r) => r.queryParams ?? []))].sort(),
    requiredQueryParams: [...new Set(list.flatMap((r) => r.requiredQueryParams ?? []))].sort(),
  };
}

/**
 * The status codes a handler sends with a literal (`res.status(409)`, `res.sendStatus(204)`, `res`
 * being its second parameter) and the request headers it reads (`req.header('x')`, `req.get('x')`,
 * `req.headers['x']`, `req.headers.x`, `const { x } = req.headers`, `req` being its first).
 */
export function readFunction(fn: FunctionNode, consts?: Constants): HandlerReads {
  const statuses = new Set<number>();
  const headers = new Set<string>();
  const [first, second] = fn.parameters;
  const req = first !== undefined && ts.isIdentifier(first.name) ? first.name.text : undefined;
  const res = second !== undefined && ts.isIdentifier(second.name) ? second.name.text : undefined;
  const isReq = (e: ts.Expression): boolean => ts.isIdentifier(e) && e.text === req;
  const isHeaders = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) && e.name.text === 'headers' && isReq(e.expression);
  const query = new Set<string>();
  const isQuery = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) && e.name.text === 'query' && isReq(e.expression);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: target, name } = node.expression;
      const arg = node.arguments[0];
      if (res !== undefined && ts.isIdentifier(target) && target.text === res) {
        if (['status', 'sendStatus'].includes(name.text) && arg !== undefined) {
          const code = numberOf(arg, consts);
          if (code !== undefined) statuses.add(code);
        }
      } else if (
        isReq(target) &&
        ['header', 'get'].includes(name.text) &&
        arg !== undefined &&
        ts.isStringLiteralLike(arg)
      )
        headers.add(arg.text.toLowerCase());
    }
    if (ts.isElementAccessExpression(node) && isHeaders(node.expression)) {
      const key = node.argumentExpression;
      if (ts.isStringLiteralLike(key)) headers.add(key.text.toLowerCase());
    }
    if (ts.isPropertyAccessExpression(node) && isHeaders(node.expression))
      headers.add(node.name.text.toLowerCase());
    // `req.query.page`, `req.query['page']`, `const { page } = req.query`.
    if (ts.isPropertyAccessExpression(node) && isQuery(node.expression)) query.add(node.name.text);
    if (
      ts.isElementAccessExpression(node) &&
      isQuery(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression)
    )
      query.add(node.argumentExpression.text);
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
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      isHeaders(node.initializer)
    ) {
      if (ts.isObjectBindingPattern(node.name))
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(key) || ts.isStringLiteralLike(key))
            headers.add(key.text.toLowerCase());
        }
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body !== undefined) visit(fn.body);
  return {
    statuses: [...statuses].sort((a, b) => a - b),
    headers: [...headers].sort(),
    bodyFields: [],
    responseFields: [],
    requiredFields: [],
    queryParams: [...query].sort(),
  };
}

/**
 * The function a file exports under `name` (`default` for the default export), for a route or a
 * `use` that imports its handler from here.
 */
export function exportedHandler(
  sf: ts.SourceFile,
  name: string,
  consts?: Constants,
): { reads: HandlerReads; fn: FunctionNode } | undefined {
  const functions = collectFunctions(sf);
  const file: ExpressFile = {
    owners: new Map(),
    routes: [],
    mounts: [],
    middleware: [],
    namedExports: new Map(),
  };
  const visit = (node: ts.Node): void => {
    readExport(node, file);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let fn: FunctionNode | undefined;
  if (name === 'default') {
    const local = file.defaultExport;
    fn = local === undefined ? undefined : functions.get(local);
    // `export default function (req, res) {}`, `export default (req, res) => {}`
    for (const st of sf.statements) {
      if (
        ts.isFunctionDeclaration(st) &&
        st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
      )
        fn = st;
      if (
        ts.isExportAssignment(st) &&
        (ts.isArrowFunction(st.expression) || ts.isFunctionExpression(st.expression))
      )
        fn = st.expression;
    }
  } else fn = functions.get(file.namedExports.get(name) ?? name);
  return fn === undefined ? undefined : { reads: readFunction(fn, consts), fn };
}

function routeBase(
  expr: ts.Expression,
  file: ExpressFile,
  consts?: Constants,
): { owner: string; paths: string[] } | undefined {
  if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression))
    return undefined;
  const { name, expression } = expr.expression;
  if (name.text === 'route' && ts.isIdentifier(expression) && file.owners.has(expression.text))
    return { owner: expression.text, paths: paths(expr.arguments[0], consts) };
  return HTTP_METHODS.includes(name.text) ? routeBase(expression, file, consts) : undefined;
}

export function childOf(
  arg: ts.Expression,
  file: ExpressFile,
  imported: ReadonlyMap<string, ImportBinding>,
): FileMount['child'] | undefined {
  if (ts.isIdentifier(arg)) {
    if (file.owners.has(arg.text)) return { local: arg.text };
    const binding = imported.get(arg.text);
    if (binding === undefined) return undefined;
    return { specifier: binding.specifier, name: binding.namespace ? 'default' : binding.name };
  }
  // `app.use('/x', require('./routes'))`
  if (
    ts.isCallExpression(arg) &&
    ts.isIdentifier(arg.expression) &&
    arg.expression.text === 'require'
  ) {
    const spec = literal(arg.arguments[0]);
    return spec === undefined ? undefined : { specifier: spec, name: 'default' };
  }
  return undefined;
}

export function readExport(node: ts.Node, file: ExpressFile): void {
  if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression))
    file.defaultExport = node.expression.text;
  if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
    for (const e of node.exportClause.elements) {
      const local = (e.propertyName ?? e.name).text;
      if (e.name.text === 'default') file.defaultExport = local;
      else file.namedExports.set(e.name.text, local);
    }
  }
  if (
    ts.isVariableStatement(node) &&
    ts.getCombinedModifierFlags(node.declarationList.declarations[0] as ts.VariableDeclaration) &
      ts.ModifierFlags.Export
  ) {
    for (const d of node.declarationList.declarations)
      if (ts.isIdentifier(d.name)) file.namedExports.set(d.name.text, d.name.text);
  }
  // `module.exports = router`, `exports.router = router`
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const target = node.left.getText();
    if (ts.isIdentifier(node.right)) {
      if (target === 'module.exports') file.defaultExport = node.right.text;
      else if (/^(?:module\.)?exports\.\w+$/.test(target))
        file.namedExports.set(target.split('.').pop() ?? target, node.right.text);
    }
  }
}

/** A string the code fixes: a literal, or with `consts` a constant, template or `+` of them. */
export function literal(node: ts.Node | undefined, consts?: Constants): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  const v = consts?.value(node);
  return typeof v === 'string' ? v : undefined;
}

/** A number the code fixes: a literal, or with `consts` a constant or an `enum` member. */
export function numberOf(node: ts.Node | undefined, consts?: Constants): number | undefined {
  if (node === undefined) return undefined;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  const v = consts?.value(node);
  return typeof v === 'number' ? v : undefined;
}

/** A route path is a string, or an array of strings. Regular expressions are not read. */
export function paths(node: ts.Node | undefined, consts?: Constants): string[] {
  const single = literal(node, consts);
  if (single !== undefined) return [single];
  if (node !== undefined && ts.isArrayLiteralExpression(node))
    return node.elements.flatMap((e) => literal(e, consts) ?? []);
  return [];
}
