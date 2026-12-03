import ts from 'typescript';
import type { Constants } from '../shapes/constants.js';
import { collectImports, type ImportBinding } from '../modules/imports.js';
import { collectFunctions, type FunctionNode } from '../shapes/world.js';
import {
  childOf,
  handlersOf,
  HTTP_METHODS,
  literal,
  paths,
  readExport,
  type ExpressFile,
  type FileRoute,
  type Handlers,
} from './express.js';

/**
 * The route readers of the Node.js frameworks that are not Express (architecture: Extensibility
 * and versioning, Node.js HTTP frameworks): Fastify 3 to 5, Koa 2 and 3 with its router
 * (`@koa/router`, `koa-router`) and Hono 3 and 4. Each is read into the same shape as an Express
 * file (owners, routes, mounts), so a prefix is joined and a mounted router found by the same code.
 *
 * The routes are read here: the method, the path with its parameters, and where it is. What a
 * handler reads and sends is read in `handler-reads.ts`, by each framework's own names.
 */
export type RouterFramework = 'fastify' | 'koa' | 'hono';

/** The module a framework's app or router comes from, and how a file says it. */
const MODULES: Record<RouterFramework, readonly string[]> = {
  fastify: ['fastify'],
  koa: ['koa', '@koa/router', 'koa-router'],
  hono: ['hono', '@hono/zod-openapi', '@hono/node-server'],
};

/** The names a file imports to make an app or a router: the default export, the namespace, or the class. */
const MAKERS: Record<RouterFramework, readonly string[]> = {
  fastify: ['default', '*', 'fastify', 'Fastify'],
  koa: ['default', '*', 'Router'],
  hono: ['Hono', 'OpenAPIHono'],
};

const asFile = (framework: RouterFramework): ExpressFile => ({
  framework,
  owners: new Map(),
  routes: [],
  mounts: [],
  middleware: [],
  namedExports: new Map(),
});

export function analyseRouterFile(
  sf: ts.SourceFile,
  framework: RouterFramework,
  consts?: Constants,
): ExpressFile {
  const file = asFile(framework);
  const { bindings } = collectImports(sf);
  const imported = new Map(bindings.map((b) => [b.local, b] as const));
  const functions = collectFunctions(sf);
  const fromModule = bindings.filter(
    (b) => MODULES[framework].includes(b.specifier) && MAKERS[framework].includes(b.name),
  );
  if (fromModule.length === 0 && framework !== 'fastify') return file;
  // What each owner's own prefix is: `new Router({ prefix })`, `app.basePath('/api')`.
  const prefixes = new Map<string, string>();

  const makers = new Set(fromModule.map((b) => b.local));
  const isMaker = (callee: ts.Expression): boolean => {
    if (ts.isIdentifier(callee)) return makers.has(callee.text);
    // `require('fastify')()`
    if (
      ts.isCallExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'require'
    ) {
      const module = literal(callee.arguments[0]);
      return module !== undefined && MODULES[framework].includes(module);
    }
    // `Fastify.default()`, `new koa.Router()`
    return (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      makers.has(callee.expression.text)
    );
  };

  const kindOf = (init: ts.Expression): { prefix: string } | undefined => {
    // `app.basePath('/api')` (Hono): the same app under a prefix.
    if (
      framework === 'hono' &&
      ts.isCallExpression(init) &&
      ts.isPropertyAccessExpression(init.expression) &&
      init.expression.name.text === 'basePath'
    ) {
      const base = literal(init.arguments[0], consts);
      const inner = init.expression.expression;
      const parent =
        ts.isIdentifier(inner) && file.owners.has(inner.text)
          ? (prefixes.get(inner.text) ?? '')
          : ts.isNewExpression(inner) && isMaker(inner.expression)
            ? ''
            : undefined;
      return base === undefined || parent === undefined ? undefined : { prefix: parent + base };
    }
    if ((ts.isNewExpression(init) || ts.isCallExpression(init)) && isMaker(init.expression)) {
      const options = init.arguments?.[0];
      let prefix = '';
      // `new Router({ prefix: '/api' })`
      if (framework === 'koa' && options !== undefined && ts.isObjectLiteralExpression(options))
        prefix = literal(property(options, 'prefix'), consts) ?? '';
      return { prefix };
    }
    return undefined;
  };

  const visitOwners = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const made = kindOf(node.initializer);
      if (made !== undefined) {
        file.owners.set(node.name.text, 'app');
        if (made.prefix !== '') prefixes.set(node.name.text, made.prefix);
      }
    }
    ts.forEachChild(node, visitOwners);
  };
  visitOwners(sf);
  if (framework === 'fastify') readPlugins(sf, file, functions);
  if (file.owners.size === 0) return file;

  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node))
      readCall(node, sf, file, imported, functions, prefixes, framework, consts);
    else readExport(node, file);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  // An app that another app mounts, or one a file exports by name for others to mount, is a
  // router: it is found through its mount, not as a root of its own.
  if (framework !== 'fastify') {
    const mountedHere = new Set(
      file.mounts.flatMap((m) => ('local' in m.child ? [m.child.local] : [])),
    );
    const named = new Set(file.namedExports.values());
    for (const name of file.owners.keys())
      if ((mountedHere.has(name) || named.has(name)) && file.defaultExport !== name)
        file.owners.set(name, 'router');
  }
  return file;
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const p of object.properties)
    if (
      ts.isPropertyAssignment(p) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      p.name.text === name
    )
      return p.initializer;
  return undefined;
}

/** The owner a chain of calls starts from: `router.get(…).post(…)` starts at `router`. */
function rootOf(expr: ts.Expression, file: ExpressFile): string | undefined {
  let current = expr;
  for (;;) {
    if (ts.isIdentifier(current)) return file.owners.has(current.text) ? current.text : undefined;
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      current = current.expression.expression;
      continue;
    }
    return undefined;
  }
}

function readCall(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  file: ExpressFile,
  imported: ReadonlyMap<string, ImportBinding>,
  functions: ReadonlyMap<string, FunctionNode>,
  prefixes: ReadonlyMap<string, string>,
  framework: RouterFramework,
  consts?: Constants,
): void {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee)) return;
  const method = callee.name.text;
  const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
  const owner = rootOf(callee.expression, file);
  if (owner === undefined) return;
  const own = prefixes.get(owner) ?? '';
  const args = call.arguments;
  const add = (verb: string, path: string, handlers: Handlers) =>
    file.routes.push({
      owner,
      method: verb.toUpperCase(),
      path: join(own, normalise(path, framework)),
      line,
      handlers,
    });

  // Mounting another router.
  if (framework === 'hono' && method === 'route') {
    const prefix = literal(args[0], consts);
    const last = args[1];
    const child = last === undefined ? undefined : childOf(last, file, imported);
    if (prefix !== undefined && child !== undefined)
      file.mounts.push({ owner, prefix: join(own, prefix), child });
    return;
  }
  if (framework === 'koa' && method === 'use') {
    // `app.use(router.routes())`, `parent.use('/api', child.routes(), child.allowedMethods())`
    const target = args.map(routesCallTarget).find((t) => t !== undefined);
    const prefix =
      args.length > 1 && routesCallTarget(args[0]) === undefined ? literal(args[0], consts) : '';
    const child = target === undefined ? undefined : childOf(target, file, imported);
    if (prefix !== undefined && child !== undefined)
      file.mounts.push({ owner, prefix: join(own, prefix), child });
    return;
  }
  if (framework === 'fastify' && method === 'register') {
    const first = args[0];
    const options = args[1];
    const prefix =
      options !== undefined && ts.isObjectLiteralExpression(options)
        ? (literal(property(options, 'prefix'), consts) ?? '')
        : '';
    if (first === undefined) return;
    // `app.register(async (instance) => { instance.get(…) }, { prefix })`
    if (
      (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) &&
      first.parameters[0] !== undefined
    ) {
      const param = first.parameters[0].name;
      if (ts.isIdentifier(param)) {
        file.owners.set(param.text, 'router');
        file.mounts.push({ owner, prefix: join(own, prefix), child: { local: param.text } });
      }
      return;
    }
    const child = childOf(first, file, imported);
    if (child !== undefined) file.mounts.push({ owner, prefix: join(own, prefix), child });
    return;
  }

  // `app.route({ method, url, handler })`
  if (framework === 'fastify' && method === 'route') {
    const spec = args[0];
    if (spec === undefined || !ts.isObjectLiteralExpression(spec)) return;
    const url = literal(property(spec, 'url') ?? property(spec, 'path'), consts);
    const verbs = verbsOf(property(spec, 'method'));
    if (url === undefined) return;
    const handler = property(spec, 'handler');
    // The spec holds the `schema` too: it is passed along so the route's declared shapes are read.
    const handlers = handlersOf(
      handler === undefined ? [spec] : [spec, handler],
      functions,
      imported,
    );
    for (const verb of verbs) add(verb, url, handlers);
    return;
  }
  // Hono: `app.on('GET', '/x', h)`, `app.on(['GET', 'POST'], '/x', h)`
  if (framework === 'hono' && method === 'on') {
    const verbs = verbsOf(args[0]);
    for (const path of paths(args[1], consts)) {
      const handlers = handlersOf(args.slice(2), functions, imported);
      for (const verb of verbs) add(verb, path, handlers);
    }
    return;
  }

  if (!HTTP_METHODS.includes(method)) return;
  // Koa's named routes: `router.get('user', '/users/:id', h)`.
  const named =
    framework === 'koa' &&
    args.length > 2 &&
    literal(args[0]) !== undefined &&
    literal(args[1])?.startsWith('/') === true;
  const [pathArg, rest] = named ? [args[1], args.slice(2)] : [args[0], args.slice(1)];
  // `app.get('setting')` and the like have no handler: not a route.
  if (rest.length < 1) return;
  const handlers = handlersOf(rest, functions, imported);
  for (const path of paths(pathArg, consts)) add(method, path, handlers);
}

/** `x.routes()` (Koa), the router a `use` mounts. */
function routesCallTarget(expr: ts.Expression | undefined): ts.Expression | undefined {
  return expr !== undefined &&
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === 'routes'
    ? expr.expression.expression
    : undefined;
}

function verbsOf(node: ts.Expression | undefined): string[] {
  if (node === undefined) return ['GET'];
  const single = literal(node);
  if (single !== undefined) return [single];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((e) => literal(e) ?? []);
  return [];
}

/**
 * A path as Express writes it, which the shared template code reads: Hono's `:id{[0-9]+}` carries
 * its pattern in braces, and Koa's path-to-regexp writes an unnamed wildcard as `(.*)`.
 */
function normalise(path: string, framework: RouterFramework): string {
  if (framework === 'hono') return path.replace(/(:\w+)\{[^}]*\}/g, '$1');
  if (framework === 'koa') return path.replace(/\(\.\*\)/g, '*');
  return path;
}

const join = (a: string, b: string): string =>
  a === '' ? b : `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;

/**
 * Fastify plugins: a function exported from a file, whose first parameter is the instance, is a
 * router that `register` mounts with a prefix. It is read when the parameter is used for a route
 * (`instance.get('/x', handler)`, `instance.route({…})`), because a plugin file need not import
 * Fastify at all.
 */
function readPlugins(
  sf: ts.SourceFile,
  file: ExpressFile,
  functions: ReadonlyMap<string, FunctionNode>,
): void {
  const routeLike = (fn: FunctionNode): string | undefined => {
    const first = fn.parameters[0]?.name;
    if (first === undefined || !ts.isIdentifier(first) || fn.body === undefined) return undefined;
    const name = first.text;
    const seen = { used: false };
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === name &&
        (node.expression.name.text === 'route' ||
          node.expression.name.text === 'register' ||
          (HTTP_METHODS.includes(node.expression.name.text) &&
            node.arguments.length >= 2 &&
            literal(node.arguments[0]) !== undefined))
      )
        seen.used = true;
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return seen.used ? name : undefined;
  };
  const claim = (fn: FunctionNode | undefined, exportAs: string): void => {
    if (fn === undefined) return;
    const owner = routeLike(fn);
    if (owner === undefined) return;
    file.owners.set(owner, 'router');
    if (exportAs === 'default') file.defaultExport = owner;
    else file.namedExports.set(exportAs, owner);
  };
  // Unwraps `fp(async (app) => …)` (fastify-plugin) to the function inside.
  const unwrap = (e: ts.Expression): FunctionNode | undefined => {
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
    if (ts.isIdentifier(e)) return functions.get(e.text);
    if (ts.isCallExpression(e) && e.arguments[0] !== undefined) return unwrap(e.arguments[0]);
    return undefined;
  };
  for (const st of sf.statements) {
    const exported = ts.canHaveModifiers(st)
      ? ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : false;
    const isDefault = ts.canHaveModifiers(st)
      ? ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
      : false;
    if (ts.isFunctionDeclaration(st) && exported)
      claim(st, isDefault ? 'default' : (st.name?.text ?? 'default'));
    if (ts.isExportAssignment(st)) claim(unwrap(st.expression), 'default');
    // `module.exports = async function (fastify) {…}`
    if (
      ts.isExpressionStatement(st) &&
      ts.isBinaryExpression(st.expression) &&
      st.expression.left.getText() === 'module.exports'
    )
      claim(unwrap(st.expression.right), 'default');
    if (ts.isVariableStatement(st) && exported)
      for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer !== undefined)
          claim(unwrap(d.initializer), d.name.text);
  }
}

export type { FileRoute };
