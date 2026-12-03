import ts from 'typescript';

/**
 * Frameworks whose routes are files (architecture: Stack detection and extractors, `http-node`):
 * Next.js (the app router's `route.ts` and the pages router's `pages/api`), Nuxt and Nitro
 * (`server/api`, `server/routes`), Remix and React Router (resource routes), SvelteKit
 * (`+server.ts`), Astro (endpoints in `src/pages`), and serverless functions on Vercel and Netlify.
 * The path comes from where the file is, and the methods from what it exports, so nothing here
 * needs an app or a router to be found.
 */
export type FileFramework =
  'nextjs' | 'nuxt' | 'remix' | 'sveltekit' | 'astro' | 'vercel' | 'netlify';

export const FILE_FRAMEWORKS: readonly FileFramework[] = [
  'nextjs',
  'nuxt',
  'remix',
  'sveltekit',
  'astro',
  'vercel',
  'netlify',
];

const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** What a file is, from its place alone: the path it serves, and how its methods are told. */
export interface FileRoute {
  path: string;
  /** `exports`: the verbs the file exports. `default`: one handler for the path, any method. an object: the methods are in the file's name. */
  methods: 'exports' | 'default' | { only: readonly string[] };
  /** The syntax, when it says which dialect this is (Next's app and pages routers). */
  dialect?: string;
}

const strip = (name: string): string => name.replace(SOURCE, '');

/** `[id]`, `[...rest]`, `[[opt]]`, `[id=int]` as a `{param}`; `(group)` as nothing; anything else as it is. */
function segmentOf(segment: string): string | undefined {
  if (/^\(.*\)$/.test(segment)) return undefined;
  const dynamic = /^\[{1,2}(?:\.\.\.)?([A-Za-z_]\w*)(?:=\w+)?\]{1,2}$/.exec(segment);
  if (dynamic?.[1] !== undefined) return `{${dynamic[1]}}`;
  return segment;
}

function join(segments: readonly (string | undefined)[]): string {
  const kept = segments.filter((s): s is string => s !== undefined && s !== '' && s !== 'index');
  return `/${kept.join('/')}`;
}

/** Where a path starts under the package: directly, or under `src/`. */
const under = (rel: string, dir: string): string[] | undefined => {
  for (const base of ['', 'src/'])
    if (rel.startsWith(`${base}${dir}/`)) return rel.slice(base.length + dir.length + 1).split('/');
  return undefined;
};

/** The route a file is for a framework, or `undefined` when it is not one. `rel` is relative to the package. */
export function routeOf(framework: FileFramework, rel: string): FileRoute | undefined {
  if (!SOURCE.test(rel)) return undefined;
  switch (framework) {
    case 'nextjs': {
      const app = under(rel, 'app');
      if (app !== undefined && /^route\.[cm]?[jt]sx?$/.test(app[app.length - 1] ?? '')) {
        const dirs = app.slice(0, -1);
        // Parallel (`@slot`), private (`_x`) and intercepting (`(.)x`) folders are not routes of their own.
        if (dirs.some((d) => d.startsWith('@') || d.startsWith('_') || /^\(\.+\)/.test(d)))
          return undefined;
        return { path: join(dirs.map(segmentOf)), methods: 'exports', dialect: 'nextjs-app' };
      }
      const pages = under(rel, 'pages/api');
      if (pages !== undefined) {
        const names = pages.map((p, i) => (i === pages.length - 1 ? strip(p) : p));
        return {
          path: join(['api', ...names.map(segmentOf)]),
          methods: 'default',
          dialect: 'nextjs-pages',
        };
      }
      return undefined;
    }
    case 'nuxt': {
      for (const [dir, prefix] of [
        ['server/api', 'api'],
        ['server/routes', undefined],
      ] as const) {
        const found = rel.startsWith(`${dir}/`) ? rel.slice(dir.length + 1).split('/') : undefined;
        if (found === undefined) continue;
        const last = strip(found[found.length - 1] ?? '');
        // `users.get.ts`: the method is a suffix of the name.
        const m = /^(.*)\.(get|post|put|patch|delete|head|options|connect|trace)$/.exec(last);
        const name = m?.[1] ?? last;
        const method = m?.[2]?.toUpperCase();
        return {
          path: join([prefix, ...found.slice(0, -1).map(segmentOf), segmentOf(name)]),
          methods: method === undefined ? 'default' : { only: [method] },
        };
      }
      return undefined;
    }
    case 'remix': {
      const routes = under(rel, 'app/routes') ?? under(rel, 'routes');
      if (routes === undefined) return undefined;
      const file = strip(routes[routes.length - 1] ?? '');
      // A folder route keeps its name in the folder: `users.$id/route.tsx`.
      const parts =
        file === 'route' && routes.length > 1
          ? routes.slice(0, -1)
          : [...routes.slice(0, -1), file];
      const segments = parts
        .flatMap((part) => part.split(/\.(?![^[]*\])/))
        .map((s) => {
          if (s === '_index' || s === 'index') return undefined;
          // `_auth`: a layout with no path of its own.
          if (s.startsWith('_')) return undefined;
          const bare = s.replace(/_$/, '').replace(/\[(.)\]/g, '$1');
          if (bare === '$') return '{splat}';
          const param = /^\(?\$([A-Za-z_]\w*)\)?$/.exec(bare);
          if (param?.[1] !== undefined) return `{${param[1]}}`;
          return bare.replace(/^\((.*)\)$/, '$1');
        });
      return { path: join(segments), methods: 'exports' };
    }
    case 'sveltekit': {
      const found = under(rel, 'routes');
      if (found === undefined || !/^\+server\.[cm]?[jt]s$/.test(found[found.length - 1] ?? ''))
        return undefined;
      return { path: join(found.slice(0, -1).map(segmentOf)), methods: 'exports' };
    }
    case 'astro': {
      const found = under(rel, 'pages');
      if (found === undefined || found.some((p) => p.startsWith('_'))) return undefined;
      const names = found.map((p, i) => (i === found.length - 1 ? strip(p) : p));
      return { path: join(names.map(segmentOf)), methods: 'exports' };
    }
    case 'vercel': {
      const found = rel.startsWith('api/') ? rel.slice(4).split('/') : undefined;
      if (found === undefined || found.some((p) => p.startsWith('_'))) return undefined;
      const names = found.map((p, i) => (i === found.length - 1 ? strip(p) : p));
      return { path: join(['api', ...names.map(segmentOf)]), methods: 'default' };
    }
    case 'netlify': {
      const found = /^netlify\/functions\/([^/]+)\.[cm]?[jt]s$/.exec(rel);
      return found?.[1] === undefined
        ? undefined
        : { path: `/.netlify/functions/${found[1]}`, methods: 'default' };
    }
  }
}

export interface Exports {
  /** The HTTP verbs the file exports, with the line of each. */
  verbs: Map<string, number>;
  /** Remix: `loader` and `action`. */
  loader?: number;
  action?: number;
  /** The line of the default export, when there is one. */
  defaultAt?: number;
  /** The line of an export called `handler` (`exports.handler = …`, Netlify's first kind of function). */
  handlerAt?: number;
  /** A path the file gives itself (`export const config = { path: '/x' }`, Netlify). */
  paths: string[];
  /** The methods a default handler tells apart (`req.method === 'POST'`). */
  checked: string[];
}

/** What a source file exports, by name: the verbs, `loader`, `action`, and whether there is a default. */
export function exportsOf(sf: ts.SourceFile): Exports {
  const out: Exports = { verbs: new Map(), paths: [], checked: [] };
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const note = (name: string, node: ts.Node) => {
    if ((VERBS as readonly string[]).includes(name) || name === 'ALL')
      out.verbs.set(name, lineOf(node));
    if (name === 'loader') out.loader = lineOf(node);
    if (name === 'action') out.action = lineOf(node);
    if (name === 'default') out.defaultAt = lineOf(node);
    if (name === 'handler') out.handlerAt = lineOf(node);
  };
  const exported = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
  const isDefault = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) === true;

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && exported(st))
      note(isDefault(st) ? 'default' : (st.name?.text ?? ''), st);
    else if (ts.isClassDeclaration(st) && exported(st))
      note(isDefault(st) ? 'default' : (st.name?.text ?? ''), st);
    else if (ts.isVariableStatement(st) && exported(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          note(d.name.text, d);
          // `export const config = { path: '/x' }` or `{ path: ['/a', '/b'] }`
          if (
            d.name.text === 'config' &&
            d.initializer &&
            ts.isObjectLiteralExpression(d.initializer)
          ) {
            const prop = d.initializer.properties.find(
              (p): p is ts.PropertyAssignment =>
                ts.isPropertyAssignment(p) && p.name.getText() === 'path',
            );
            const value = prop?.initializer;
            if (value !== undefined && ts.isStringLiteralLike(value)) out.paths.push(value.text);
            if (value !== undefined && ts.isArrayLiteralExpression(value))
              for (const e of value.elements) if (ts.isStringLiteralLike(e)) out.paths.push(e.text);
          }
        } else if (ts.isObjectBindingPattern(d.name)) {
          // `export const { GET, POST } = handlers;`
          for (const element of d.name.elements) note(element.name.getText(), d);
        }
      }
    } else if (ts.isExportAssignment(st)) note('default', st);
    else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause))
      for (const e of st.exportClause.elements) note(e.name.text, st);
    // `exports.handler = async () => …`
    else if (
      ts.isExpressionStatement(st) &&
      ts.isBinaryExpression(st.expression) &&
      /^(module\.)?exports\.handler$/.test(st.expression.left.getText())
    )
      note('handler', st);
    // `module.exports = handler`
    else if (
      ts.isExpressionStatement(st) &&
      ts.isBinaryExpression(st.expression) &&
      /^(module\.)?exports$/.test(st.expression.left.getText())
    )
      note('default', st);
  }

  // The methods a default handler tells apart: `req.method === 'POST'`, `case 'PUT':` after `switch (req.method)`.
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(
        node.operatorToken.kind,
      )
    ) {
      for (const [a, b] of [
        [node.left, node.right],
        [node.right, node.left],
      ] as const)
        if (
          ts.isPropertyAccessExpression(a) &&
          a.name.text === 'method' &&
          ts.isStringLiteralLike(b) &&
          (VERBS as readonly string[]).includes(b.text.toUpperCase())
        )
          out.checked.push(b.text.toUpperCase());
    }
    if (
      ts.isSwitchStatement(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'method'
    )
      for (const clause of node.caseBlock.clauses)
        if (
          ts.isCaseClause(clause) &&
          ts.isStringLiteralLike(clause.expression) &&
          (VERBS as readonly string[]).includes(clause.expression.text.toUpperCase())
        )
          out.checked.push(clause.expression.text.toUpperCase());
    ts.forEachChild(node, visit);
  };
  visit(sf);
  out.checked = [...new Set(out.checked)];
  return out;
}

/** The methods a file serves for its route, with the line of each. Empty when it serves none. */
export function methodsOf(
  framework: FileFramework,
  route: FileRoute,
  found: Exports,
): { method: string; line: number }[] {
  if (framework === 'remix') {
    // A resource route has no default export; a route with a page is not an API.
    if (found.defaultAt !== undefined) return [];
    return [
      ...(found.loader === undefined ? [] : [{ method: 'GET', line: found.loader }]),
      ...(found.action === undefined
        ? []
        : ['POST', 'PUT', 'PATCH', 'DELETE'].map((method) => ({
            method,
            line: found.action ?? 1,
          }))),
    ];
  }
  if (route.methods === 'exports') {
    return [...found.verbs].map(([method, line]) => ({ method, line }));
  }
  if (typeof route.methods === 'object') {
    const at = found.defaultAt;
    return at === undefined ? [] : route.methods.only.map((method) => ({ method, line: at }));
  }
  // One handler for the path: the methods it tells apart, or any.
  const line = found.defaultAt ?? found.handlerAt ?? [...found.verbs.values()][0];
  if (line === undefined) return [];
  // A file that exports verbs by name (Vercel's newer functions) is read by them.
  if (found.verbs.size > 0 && framework === 'vercel')
    return [...found.verbs].map(([method, at]) => ({ method, line: at }));
  return found.checked.length > 0
    ? found.checked.map((method) => ({ method, line }))
    : [{ method: 'ALL', line }];
}
