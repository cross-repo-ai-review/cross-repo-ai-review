import ts from 'typescript';
import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { zodShape, type SchemaShape } from './zod.js';

const ROUTER_FACTORIES = new Set(['router', 'createTRPCRouter', 'createRouter']);
const PROCEDURE_KINDS = new Set(['query', 'mutation', 'subscription']);
// What a client calls on a procedure's path: the plain client and the React, Next and utils helpers.
const CLIENT_METHODS = new Set([
  'query',
  'mutate',
  'subscribe',
  'useQuery',
  'useMutation',
  'useSubscription',
  'useSuspenseQuery',
  'useInfiniteQuery',
  'useSuspenseInfiniteQuery',
  'prefetch',
  'prefetchInfinite',
  'fetch',
  'fetchInfinite',
  'ensureData',
  'invalidate',
  'setData',
  'getData',
]);
const CLIENT_ROOTS = /^(?:trpc|api|trpcClient|utils|trpcUtils)$/;
const MAX_CALLS_PER_FILE = 500;

type Entry =
  | { key: string; kind: 'procedure'; procedure: Procedure }
  | { key: string; kind: 'router'; router: RouterDef }
  | { key: string; kind: 'reference'; name: string };

interface Procedure {
  type: string;
  input?: SchemaShape;
  output?: SchemaShape;
  file: string;
  line: number;
}

interface RouterDef {
  entries: Entry[];
  file: string;
}

/**
 * `trpc`: the procedures a tRPC router offers (`router({ user: router({ get: p.input(z.object({ id:
 * z.string() })).query(...) }) })`), as `api-operation` contracts named by their path (`user.get`)
 * with their type and the fields of a zod input and output; and the calls clients make
 * (`trpc.user.get.useQuery({ id })`, `client.user.get.query(...)`) as uses of them. Routers are
 * followed through variables and imports, and only the routers nothing else mounts are roots, so a
 * procedure is named by its full path. Input and output other than zod are `unknown`.
 */
export const trpc = defineExtractor<JsSession>({
  name: 'trpc',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'trpc', range: '*', dialect: 'trpc' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const files = [...input.files].filter(isJsFile).sort();
    const defined = new Map<string, Map<string, RouterDef>>();
    const imports = new Map<string, Map<string, { file: string; name: string }>>();
    const roots: { file: string; router: RouterDef; variable?: string }[] = [];
    const consumed = new Map<string, ConsumedContract>();

    for (const file of files) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed === undefined) continue;
      const sf = parsed.sourceFile;
      const text = sf.text;
      if (/\b(?:router|createTRPCRouter|createRouter)\s*\(\s*\{/.test(text))
        readRouters(sf, file, defined, roots, imports, session);
      if (/@trpc\/|createTRPC|\b(?:trpc|api)\b/.test(text)) readClientCalls(sf, file, consumed);
    }

    // A router another router mounts (by variable, directly or through an import) is not a root.
    const mounted = new Set<RouterDef>();
    const resolve = (file: string, name: string, depth = 0): RouterDef | undefined => {
      if (depth > 5) return undefined;
      const local = defined.get(file)?.get(name);
      if (local !== undefined) return local;
      const imported = imports.get(file)?.get(name);
      return imported === undefined ? undefined : resolve(imported.file, imported.name, depth + 1);
    };
    for (const [file, routers] of defined)
      for (const router of routers.values()) markMounted(router, file, resolve, mounted);
    for (const r of roots) markMounted(r.router, r.file, resolve, mounted);

    const exposes = new Map<string, ExposedContract>();
    const all = [
      ...roots.map((r) => r.router),
      ...[...defined.values()].flatMap((m) => [...m.values()]),
    ];
    for (const router of new Set(all)) {
      if (mounted.has(router)) continue;
      flatten(router, '', resolve, (path, p) => {
        exposes.set(path, {
          kind: 'api-operation',
          name: path,
          location: { path: p.file, line: p.line },
          signature: {
            type: p.type,
            ...(p.input === undefined ? {} : { input: shape(p.input) }),
            ...(p.output === undefined ? {} : { output: shape(p.output) }),
          },
          exposedVia: 'trpc',
          confidence: 'high',
          dialect: 'trpc',
        });
      });
    }
    return {
      exposes: [...exposes.values()].sort((a, b) => a.name.localeCompare(b.name)),
      consumes: [...consumed.values()].sort((a, b) =>
        a.reference.name.localeCompare(b.reference.name),
      ),
      problems: [],
    };
  },
});

const shape = (
  s: SchemaShape,
): { type: string; fields?: { name: string; type: string; optional: boolean }[] } => ({
  type: s.type,
  ...(s.fields === undefined ? {} : { fields: s.fields }),
});

function markMounted(
  router: RouterDef,
  file: string,
  resolve: (file: string, name: string) => RouterDef | undefined,
  mounted: Set<RouterDef>,
): void {
  for (const e of router.entries) {
    if (e.kind === 'router') {
      mounted.add(e.router);
      markMounted(e.router, file, resolve, mounted);
    } else if (e.kind === 'reference') {
      const target = resolve(router.file, e.name);
      if (target !== undefined) mounted.add(target);
    }
  }
}

function flatten(
  router: RouterDef,
  prefix: string,
  resolve: (file: string, name: string) => RouterDef | undefined,
  emit: (path: string, p: Procedure) => void,
  depth = 0,
): void {
  if (depth > 8) return;
  for (const e of router.entries) {
    const path = prefix === '' ? e.key : `${prefix}.${e.key}`;
    if (e.kind === 'procedure') emit(path, e.procedure);
    else if (e.kind === 'router') flatten(e.router, path, resolve, emit, depth + 1);
    else {
      const target = resolve(router.file, e.name);
      if (target !== undefined) flatten(target, path, resolve, emit, depth + 1);
    }
  }
}

function readRouters(
  sf: ts.SourceFile,
  file: string,
  defined: Map<string, Map<string, RouterDef>>,
  roots: { file: string; router: RouterDef; variable?: string }[],
  imports: Map<string, Map<string, { file: string; name: string }>>,
  session: JsSession,
): void {
  const mine = new Map<string, RouterDef>();
  defined.set(file, mine);
  const fileImports = new Map<string, { file: string; name: string }>();
  imports.set(file, fileImports);
  for (const s of sf.statements) {
    if (
      !ts.isImportDeclaration(s) ||
      !ts.isStringLiteral(s.moduleSpecifier) ||
      s.importClause?.namedBindings === undefined ||
      !ts.isNamedImports(s.importClause.namedBindings)
    )
      continue;
    const target = session.resolver.resolve(s.moduleSpecifier.text, file);
    if (target.kind !== 'file') continue;
    for (const e of s.importClause.namedBindings.elements)
      fileImports.set(e.name.text, { file: target.file, name: (e.propertyName ?? e.name).text });
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRouterCall(node)) {
      const router = readRouter(sf, file, node);
      const decl = node.parent;
      if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name))
        mine.set(decl.name.text, router);
      else if (!ts.isPropertyAssignment(decl)) roots.push({ file, router });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function isRouterCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : undefined;
  const arg = call.arguments[0];
  return (
    name !== undefined &&
    ROUTER_FACTORIES.has(name) &&
    arg !== undefined &&
    ts.isObjectLiteralExpression(arg)
  );
}

function readRouter(sf: ts.SourceFile, file: string, call: ts.CallExpression): RouterDef {
  const router: RouterDef = { entries: [], file };
  const obj = call.arguments[0] as ts.ObjectLiteralExpression;
  for (const p of obj.properties) {
    const key =
      p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : undefined;
    if (key === undefined) continue;
    const value = ts.isPropertyAssignment(p)
      ? p.initializer
      : ts.isShorthandPropertyAssignment(p)
        ? p.name
        : undefined;
    if (value === undefined) continue;
    if (ts.isIdentifier(value)) router.entries.push({ key, kind: 'reference', name: value.text });
    else if (ts.isCallExpression(value) && isRouterCall(value))
      router.entries.push({ key, kind: 'router', router: readRouter(sf, file, value) });
    else {
      const procedure = readProcedure(sf, file, value);
      if (procedure !== undefined) router.entries.push({ key, kind: 'procedure', procedure });
    }
  }
  return router;
}

/** `publicProcedure.input(z.object({...})).output(z.string()).query(...)`. */
function readProcedure(
  sf: ts.SourceFile,
  file: string,
  expr: ts.Expression,
): Procedure | undefined {
  let type: string | undefined;
  let input: SchemaShape | undefined;
  let output: SchemaShape | undefined;
  let current: ts.Expression = expr;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    const method = current.expression.name.text;
    if (PROCEDURE_KINDS.has(method) && type === undefined) type = method;
    else if (method === 'input') input = zodShape(current.arguments[0]);
    else if (method === 'output') output = zodShape(current.arguments[0]);
    current = current.expression.expression;
  }
  if (type === undefined) return undefined;
  return {
    type,
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    file,
    line: sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1,
  };
}

/** `trpc.user.get.useQuery({ id })`: a use of the procedure `user.get`. */
function readClientCalls(
  sf: ts.SourceFile,
  file: string,
  consumed: Map<string, ConsumedContract>,
): void {
  let seen = 0;
  const bound = new Set<string>();
  const visitBound = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      /createTRPC\w*\s*(?:<[^>]*>)?\(|\.useUtils\(|\.useContext\(/.test(
        node.initializer.getText(sf).slice(0, 80),
      )
    )
      bound.add(node.name.text);
    ts.forEachChild(node, visitBound);
  };
  visitBound(sf);
  const visit = (node: ts.Node): void => {
    if (seen >= MAX_CALLS_PER_FILE) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      CLIENT_METHODS.has(node.expression.name.text)
    ) {
      const path: string[] = [];
      let current: ts.Expression = node.expression.expression;
      while (ts.isPropertyAccessExpression(current)) {
        path.unshift(current.name.text);
        current = current.expression;
      }
      // A client made with createTRPC* (or a file that imports @trpc) may call a top level procedure;
      // a generic name such as `api` needs a router and a procedure, or `api.users.fetch()` would match.
      const strong =
        ts.isIdentifier(current) && (bound.has(current.text) || /@trpc\//.test(sf.text));
      if (
        ts.isIdentifier(current) &&
        path.length >= (strong ? 1 : 2) &&
        (CLIENT_ROOTS.test(current.text) || bound.has(current.text))
      ) {
        seen += 1;
        const name = path.join('.');
        const arg = node.arguments[0];
        const props =
          arg !== undefined && ts.isObjectLiteralExpression(arg)
            ? arg.properties
                .flatMap((p) =>
                  p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
                    ? [p.name.text]
                    : [],
                )
                .sort()
            : undefined;
        const usage = {
          location: {
            path: file,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          },
          snippet: node.getText(sf).split('\n')[0]?.slice(0, 200) ?? '',
          ...(props === undefined || props.length === 0
            ? {}
            : { details: { props } satisfies UsageDetails }),
        };
        const existing = consumed.get(name);
        if (existing === undefined)
          consumed.set(name, {
            kind: 'api-operation',
            reference: { specifier: 'trpc', name },
            usages: [usage],
            confidence: bound.has(current.text) || /@trpc\//.test(sf.text) ? 'high' : 'possible',
            evidence: 'trpc-call',
            dialect: 'trpc',
          });
        else if (existing.usages.length < 50) existing.usages.push(usage);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
