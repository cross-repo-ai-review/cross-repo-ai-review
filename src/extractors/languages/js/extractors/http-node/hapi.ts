import ts from 'typescript';
import type { Constants } from '../shapes/constants.js';
import { collectImports, type ImportBinding } from '../modules/imports.js';
import { collectFunctions } from '../shapes/world.js';
import {
  handlersOf,
  literal,
  readExport,
  type ExpressFile,
  type FileMount,
  type Handlers,
} from './express.js';

/**
 * Hapi 20 and later (`@hapi/hapi`): `server.route({ method, path, handler })`, also an array of
 * them, and plugins (`{ name, register(server) {…} }`) that `server.register` mounts with
 * `{ routes: { prefix } }`. A plugin's server parameter is a router of its own, found through the
 * mount; a plugin nothing registers is `possible`. Hapi writes a parameter `{id}`, `{id?}` and a
 * wildcard `{path*}`, which `normalise` turns into the Express form the shared template reads.
 */
const NO_HANDLERS: Handlers = {
  validators: [],
  reads: { statuses: [], headers: [], bodyFields: [], responseFields: [], requiredFields: [] },
  functions: [],
  imported: [],
};

export function analyseHapiFile(sf: ts.SourceFile, consts?: Constants): ExpressFile {
  const file: ExpressFile = {
    framework: 'hapi',
    owners: new Map(),
    routes: [],
    mounts: [],
    middleware: [],
    namedExports: new Map(),
  };
  const { bindings } = collectImports(sf);
  const hapi = bindings.filter((b) => b.specifier === '@hapi/hapi');
  const imported = new Map(bindings.map((b) => [b.local, b] as const));
  const functions = collectFunctions(sf);
  const factories = new Set(hapi.map((b) => b.local));
  // Plugin objects written in this file: the variable that holds each, and the name of its server parameter.
  const plugins = new Map<string, string>();

  const isServerFactory = (e: ts.Expression): boolean => {
    // `Hapi.server(…)`, `new Hapi.Server(…)`, `server(…)`, `new Server(…)`
    if (ts.isPropertyAccessExpression(e))
      return (
        ts.isIdentifier(e.expression) &&
        factories.has(e.expression.text) &&
        (e.name.text === 'server' || e.name.text === 'Server')
      );
    return ts.isIdentifier(e) && factories.has(e.text) && /^[sS]erver$/.test(bindingName(e.text));
  };
  const bindingName = (local: string): string => imported.get(local)?.name ?? '';

  // The `register` function of each plugin written in this file, with its server parameter and the key of the router it is.
  const pluginFns = new Map<ts.Node, { param: string; key: string }>();
  // A plugin: an object with a `register` function, whose first parameter is the server. Its key is
  // its own: a plugin's parameter is usually called `server`, like the app's variable.
  const pluginOf = (object: ts.ObjectLiteralExpression): string | undefined => {
    for (const p of object.properties) {
      const fn = ts.isMethodDeclaration(p)
        ? p
        : ts.isPropertyAssignment(p) &&
            (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))
          ? p.initializer
          : undefined;
      const key = p.name?.getText();
      const first = fn?.parameters[0]?.name;
      if (fn !== undefined && key === 'register' && first !== undefined && ts.isIdentifier(first)) {
        const owner = `${first.text}:${String(fn.pos)}`;
        pluginFns.set(fn, { param: first.text, key: owner });
        return owner;
      }
    }
    return undefined;
  };
  /** The owner a name stands for at a place: a plugin's own server parameter, or the file's app. */
  const ownerAt = (name: string, at: ts.Node): string | undefined => {
    for (let n: ts.Node = at.parent; n.kind !== ts.SyntaxKind.SourceFile; n = n.parent) {
      const found = pluginFns.get(n);
      if (found?.param === name) return found.key;
    }
    return file.owners.has(name) ? name : undefined;
  };

  const visitOwners = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init = node.initializer;
      if (ts.isAwaitExpression(init)) init = init.expression;
      if (
        (ts.isCallExpression(init) || ts.isNewExpression(init)) &&
        isServerFactory(init.expression)
      )
        file.owners.set(node.name.text, 'app');
      if (ts.isObjectLiteralExpression(init)) {
        const owner = pluginOf(init);
        if (owner !== undefined) {
          file.owners.set(owner, 'router');
          plugins.set(node.name.text, owner);
        }
      }
    }
    // `exports.plugin = { register }`, `module.exports = { register }`, `export default { register }`
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = node.left.getText();
      if (ts.isObjectLiteralExpression(node.right) && /^(module\.)?exports(\.\w+)?$/.test(target)) {
        const owner = pluginOf(node.right);
        if (owner !== undefined) {
          file.owners.set(owner, 'router');
          if (target === 'module.exports' || target === 'exports') file.defaultExport = owner;
          else file.namedExports.set(target.split('.').pop() ?? target, owner);
        }
      }
    }
    if (ts.isExportAssignment(node) && ts.isObjectLiteralExpression(node.expression)) {
      const owner = pluginOf(node.expression);
      if (owner !== undefined) {
        file.owners.set(owner, 'router');
        file.defaultExport = owner;
      }
    }
    ts.forEachChild(node, visitOwners);
  };
  visitOwners(sf);
  if (file.owners.size === 0) return file;

  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) readCall(node);
    else readExport(node, file);
    // `export const plugin = { register }` is a named export of the owner.
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      plugins.has(node.name.text) &&
      ts.isVariableStatement(node.parent.parent)
    ) {
      const exported = ts
        .getModifiers(node.parent.parent)
        ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const owner = plugins.get(node.name.text);
      if (exported === true && owner !== undefined) file.namedExports.set(node.name.text, owner);
    }
    ts.forEachChild(node, walk);
  };
  const readCall = (call: ts.CallExpression): void => {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return;
    const owner = ownerAt(callee.expression.text, call);
    if (owner === undefined) return;

    if (callee.name.text === 'route') {
      const arg = call.arguments[0];
      const configs =
        arg === undefined ? [] : ts.isArrayLiteralExpression(arg) ? [...arg.elements] : [arg];
      for (const config of configs) {
        if (!ts.isObjectLiteralExpression(config)) continue;
        const prop = (key: string) =>
          config.properties.find(
            (p): p is ts.PropertyAssignment =>
              ts.isPropertyAssignment(p) && p.name.getText() === key,
          )?.initializer;
        const path = literal(prop('path'), consts);
        if (path === undefined) continue;
        // The handler, at the top of the route or in its `options` (`config` before Hapi 17).
        const options = prop('options') ?? prop('config');
        const inner =
          options !== undefined && ts.isObjectLiteralExpression(options)
            ? options.properties.find(
                (p): p is ts.PropertyAssignment =>
                  ts.isPropertyAssignment(p) && p.name.getText() === 'handler',
              )?.initializer
            : undefined;
        const handler = prop('handler') ?? inner;
        const handlers =
          handler === undefined ? NO_HANDLERS : handlersOf([handler], functions, imported);
        const at = sf.getLineAndCharacterOfPosition(config.getStart(sf)).line + 1;
        for (const verb of verbsOf(prop('method')))
          file.routes.push({
            owner,
            method: verb === '*' ? 'ALL' : verb.toUpperCase(),
            path: normalise(path),
            line: at,
            handlers,
          });
      }
      return;
    }

    if (callee.name.text === 'register') {
      const [first, second] = call.arguments;
      if (first === undefined) return;
      // The prefix is in the options (`{ routes: { prefix } }`), or beside the plugin in `{ plugin, routes }`.
      const prefix =
        prefixOf(second) ??
        (ts.isObjectLiteralExpression(first) ? prefixOf(first) : undefined) ??
        '';
      const list = ts.isArrayLiteralExpression(first) ? [...first.elements] : [first];
      for (const item of list) {
        // `register({ name, register: (server) => {…} }, { routes: { prefix } })`: a plugin written in the call.
        if (ts.isObjectLiteralExpression(item)) {
          const inline = pluginOf(item);
          if (inline !== undefined) {
            file.owners.set(inline, 'router');
            file.mounts.push({ owner, prefix: normalise(prefix), child: { local: inline } });
            continue;
          }
        }
        const target = ts.isObjectLiteralExpression(item)
          ? item.properties.find(
              (p): p is ts.PropertyAssignment =>
                ts.isPropertyAssignment(p) && p.name.getText() === 'plugin',
            )?.initializer
          : item;
        if (target !== undefined && ts.isObjectLiteralExpression(target)) {
          const inline = pluginOf(target);
          if (inline !== undefined) {
            file.owners.set(inline, 'router');
            file.mounts.push({ owner, prefix: normalise(prefix), child: { local: inline } });
          }
          continue;
        }
        const child = target === undefined ? undefined : childOf(target);
        if (child !== undefined) file.mounts.push({ owner, prefix: normalise(prefix), child });
      }
    }
  };

  const childOf = (arg: ts.Expression): FileMount['child'] | undefined => {
    if (ts.isIdentifier(arg)) {
      const owner = plugins.get(arg.text);
      if (owner !== undefined) return { local: owner };
      const binding = imported.get(arg.text);
      return binding === undefined ? undefined : importedPlugin(binding, undefined);
    }
    // `users.plugin`, with `users` a namespace or default import of the plugin's file
    if (ts.isPropertyAccessExpression(arg) && ts.isIdentifier(arg.expression)) {
      const binding = imported.get(arg.expression.text);
      return binding === undefined ? undefined : importedPlugin(binding, arg.name.text);
    }
    // `require('./users')`, `require('./users').plugin`
    const call = ts.isPropertyAccessExpression(arg) ? arg.expression : arg;
    if (
      ts.isCallExpression(call) &&
      ts.isIdentifier(call.expression) &&
      call.expression.text === 'require'
    ) {
      const spec = literal(call.arguments[0]);
      if (spec !== undefined)
        return {
          specifier: spec,
          name: ts.isPropertyAccessExpression(arg) ? arg.name.text : 'default',
        };
    }
    return undefined;
  };
  const importedPlugin = (
    binding: ImportBinding,
    property: string | undefined,
  ): FileMount['child'] => ({
    specifier: binding.specifier,
    name: property ?? (binding.namespace ? 'default' : binding.name),
  });

  walk(sf);
  return file;
}

function prefixOf(options: ts.Expression | undefined): string | undefined {
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return undefined;
  const routes = options.properties.find(
    (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === 'routes',
  )?.initializer;
  if (routes === undefined || !ts.isObjectLiteralExpression(routes)) return undefined;
  return literal(
    routes.properties.find(
      (p): p is ts.PropertyAssignment =>
        ts.isPropertyAssignment(p) && p.name.getText() === 'prefix',
    )?.initializer,
  );
}

function verbsOf(node: ts.Expression | undefined): string[] {
  if (node === undefined) return ['GET'];
  const single = literal(node);
  if (single !== undefined) return [single];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((e) => literal(e) ?? []);
  return [];
}

/** Hapi's `{id}`, `{id?}` and `{path*}` as Express writes them. */
function normalise(path: string): string {
  return path.replace(/\{(\w+)\*\d*\}/g, '*$1').replace(/\{(\w+)\??\}/g, ':$1');
}
