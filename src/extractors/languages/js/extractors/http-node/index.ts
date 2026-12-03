import ts from 'typescript';
import type { Confidence, ExposedContract } from '../../../../contracts/contract.js';
import {
  dialectForFile,
  dialectForVersion,
  frameworkVersion,
} from '../../../../contracts/dialects.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION, type VersionSupport } from '../../../../contracts/sdk.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import {
  exportsOf,
  FILE_FRAMEWORKS,
  methodsOf,
  routeOf,
  type FileFramework,
} from './file-routes.js';
import { analyseHapiFile } from './hapi.js';
import { analyseNestFile, nestSettingsOf, type NestSettings } from './nest.js';
import { analyseRouterFile } from './routers.js';
import {
  analyseExpressFile,
  type NodeFramework,
  exportedHandler,
  mergeReads,
  type ExpressFile,
  type FileMount,
  type HandlerReads,
  type Handlers,
} from './express.js';
import { readHandler } from './handler-reads.js';
import { toTemplate } from './path-template.js';
import { bodyFieldsOf } from '../shapes/reads.js';
import { responseFieldsOf } from '../shapes/responses.js';
import { DeclaredReader, mergeDeclared } from '../shapes/declared.js';
import { BodyShapes } from '../shapes/send.js';
import { World, type FunctionNode } from '../shapes/world.js';
import { Constants } from '../shapes/constants.js';

/**
 * Architecture, "Supported versions": Express 4 and 5 (5 changed the path syntax), Fastify 3 to 5,
 * Koa 2 and 3 with a router, Hono 3 and 4, NestJS 8 to 11, Hapi 20 and 21. The routes of all but
 * Express are written the same in every major we know, so each has one dialect.
 */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'express', range: '>=4.0.0 <5.0.0', dialect: 'express-4' },
  { framework: 'express', range: '>=5.0.0 <6.0.0', dialect: 'express-5' },
  { framework: 'fastify', range: '>=3.0.0 <6.0.0', dialect: 'fastify' },
  { framework: 'koa', range: '>=2.0.0 <4.0.0', dialect: 'koa-router' },
  { framework: 'hono', range: '>=3.0.0 <5.0.0', dialect: 'hono' },
  { framework: 'nestjs', range: '>=8.0.0 <12.0.0', dialect: 'nestjs' },
  { framework: 'hapi', range: '>=20.0.0 <22.0.0', dialect: 'hapi' },
  // The routes of these are files. Next.js has two syntaxes, so the file decides which dialect it is.
  { framework: 'nextjs', range: '>=9.0.0 <13.0.0', dialect: 'nextjs-pages' },
  { framework: 'nextjs', range: '>=13.0.0 <17.0.0', dialect: 'nextjs-app' },
  { framework: 'nuxt', range: '>=3.0.0 <5.0.0', dialect: 'nitro' },
  { framework: 'remix', range: '>=1.0.0 <8.0.0', dialect: 'remix-routes' },
  { framework: 'sveltekit', range: '>=1.0.0 <3.0.0', dialect: 'sveltekit' },
  { framework: 'astro', range: '>=2.0.0 <6.0.0', dialect: 'astro' },
  { framework: 'vercel', range: '>=1.0.0 <6.0.0', dialect: 'vercel-functions' },
  { framework: 'netlify', range: '>=1.0.0 <6.0.0', dialect: 'netlify-functions' },
];
type Framework = NodeFramework | FileFramework;
const isFileBased = (f: Framework): f is FileFramework =>
  (FILE_FRAMEWORKS as readonly string[]).includes(f);
/** The dependency whose declared version tells a framework's version. */
const VERSION_PACKAGE: Record<Framework, string> = {
  express: 'express',
  fastify: 'fastify',
  koa: 'koa',
  hono: 'hono',
  nestjs: 'nestjs',
  hapi: '@hapi/hapi',
  nextjs: 'next',
  nuxt: 'nuxt',
  remix: 'remix',
  sveltekit: 'sveltekit',
  astro: 'astro',
  vercel: 'vercel',
  netlify: 'netlify',
};
/** The packages that say a package uses a framework (Koa's routes come from a separate router package). */
const DEPENDENCIES: Record<Framework, RegExp> = {
  express: /^express(@|$)/,
  fastify: /^fastify(@|$)/,
  koa: /^(koa|@koa\/router|koa-router)(@|$)/,
  hono: /^(hono|@hono\/[a-z-]+)(@|$)/,
  // The detection rules call `@nestjs/core` `nestjs`.
  nestjs: /^nestjs(@|$)/,
  hapi: /^@hapi\/hapi(@|$)/,
  // The detection rules name these `next`, `nuxt`, `remix`, `sveltekit`, `astro`, `vercel` and `netlify`.
  nextjs: /^next(@|$)/,
  nuxt: /^nuxt(@|$)/,
  remix: /^remix(@|$)/,
  sveltekit: /^sveltekit(@|$)/,
  astro: /^astro(@|$)/,
  vercel: /^vercel(@|$)/,
  netlify: /^netlify(@|$)/,
};
const MAX_DEPTH = 10;

/**
 * `http-node`: the HTTP routes a Node.js service offers, as `http-endpoint` contracts named
 * `METHOD /path/{param}`. Express (4 and 5) for now: routes on apps and routers, `route()`
 * chains, and routers mounted with a prefix, also from another file. The full path joins the
 * mount prefixes. A router that nothing mounts is reported with `possible` confidence, because
 * its prefix is unknown. The status codes a handler sends with a literal are recorded as `statuses` the request headers it reads as `requestHeaders` and the fields of the success responses it sends as `responseFields` (what it passes to `res.json` or `res.send`, followed through the functions that build the object), the fields of the request body it reads as `requestFields` (`lines[].unitPrice`, followed through destructuring, loops, `map` and calls up to three functions away), from handlers written in the route call, named in the file or imported from another file, and from `use(middleware)` on the router or the routers it is mounted on. Request and response fields come in a later version.
 */
export const httpNode = defineExtractor<JsSession>({
  name: 'http-node',
  version: '1.14.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.frameworks.some((f) => Object.values(DEPENDENCIES).some((re) => re.test(f))),
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const used = (Object.keys(DEPENDENCIES) as Framework[]).filter((f) =>
      input.package.frameworks.some((d) => DEPENDENCIES[f].test(d)),
    );
    // The dialect each framework's version gives, with a note when the version is not one we know.
    const fromVersions = new Map<Framework, ReturnType<typeof dialectForVersion>>();
    for (const framework of used) {
      const version = frameworkVersion(input.package, VERSION_PACKAGE[framework]);
      const choice =
        version === undefined ? undefined : dialectForVersion(SUPPORTS, framework, version);
      fromVersions.set(framework, choice);
      if (choice?.note !== undefined)
        problems.push({ path: input.package.path, message: choice.note });
    }

    const files = new Map<string, ExpressFile>();
    const sources = new Map<string, ts.SourceFile>();
    // NestJS sets its global prefix and URI versioning once, in `main.ts`, for every controller.
    const nest: NestSettings = {};
    if (used.includes('nestjs'))
      for (const file of [...input.files].filter(isJsFile).sort()) {
        const parsed = await session.sources.get(file);
        if (parsed !== undefined) Object.assign(nest, nestSettingsOf(parsed.sourceFile));
      }
    // Every file is parsed first, so a path, prefix or status written as a constant of another
    // file can be worked out while the routes are read.
    for (const file of [...input.files].filter(isJsFile).sort()) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed !== undefined) sources.set(file, parsed.sourceFile);
    }
    const world = new World(sources, session.resolver);
    const consts = new Constants(world);
    for (const [file, sourceFile] of sources) {
      if (signal.aborted) break;
      // The first framework whose calls the file makes: a file is one framework's.
      for (const framework of used) {
        if (isFileBased(framework)) continue;
        const analysed =
          framework === 'express'
            ? analyseExpressFile(sourceFile, consts)
            : framework === 'nestjs'
              ? analyseNestFile(sourceFile, nest, consts)
              : framework === 'hapi'
                ? analyseHapiFile(sourceFile, consts)
                : analyseRouterFile(sourceFile, framework, consts);
        if (analysed.owners.size > 0) {
          files.set(file, analysed);
          break;
        }
      }
    }

    // Handlers and middleware imported from other files, read once.
    const imported = new Map<
      string,
      { reads: HandlerReads; fn: FunctionNode; file: string } | undefined
    >();
    const shapes = new BodyShapes(world);
    for (const [file, analysed] of files) {
      const lists = [
        ...analysed.routes.map((r) => r.handlers),
        ...analysed.middleware.map((m) => m.handlers),
      ];
      for (const ref of lists.flatMap((h) => h.imported)) {
        const key = `${file}\u0000${ref.specifier}\u0000${ref.name}`;
        if (imported.has(key)) continue;
        const target = session.resolver.resolve(ref.specifier, file);
        const parsed = target.kind === 'file' ? await session.sources.get(target.file) : undefined;
        const found =
          parsed === undefined ? undefined : exportedHandler(parsed.sourceFile, ref.name, consts);
        imported.set(
          key,
          found === undefined || target.kind !== 'file'
            ? undefined
            : { ...found, file: target.file },
        );
      }
    }
    const declared = new DeclaredReader(world);
    const readsOf = (file: string, handlers: Handlers, method?: string): HandlerReads => {
      const framework = files.get(file)?.framework;
      const isExpress = framework === undefined || framework === 'express';
      // Handlers written in another file: imported by name, or a method of an object or class.
      const taken = [
        ...handlers.imported.flatMap(
          (ref) => imported.get(`${file}\u0000${ref.specifier}\u0000${ref.name}`) ?? [],
        ),
        ...(handlers.members ?? []),
      ];
      // What the body is declared to be: a schema a validator among the handlers checks it with
      // (any framework), and, for Express, the type of `req` and the schemas the handler parses
      // `req.body` with.
      // A route's `schema` (Fastify): its `body`, and its success `response`s.
      const routeSchemas = (handlers.schemas ?? []).map((schema) => schemaParts(schema));
      const fromDeclared = mergeDeclared([
        ...handlers.validators.flatMap((v) => declared.ofValidator(v, file, method) ?? []),
        ...routeSchemas.flatMap((r) =>
          r.body === undefined ? [] : (declared.ofAnySchema(r.body, file) ?? []),
        ),
        ...(isExpress
          ? [
              ...handlers.functions.flatMap((fn) => declared.ofHandler(fn, file)),
              ...taken.flatMap((t) => declared.ofHandler(t.fn, t.file)),
            ]
          : []),
      ]);
      // What the route is declared to answer with: its schema's success responses, and the
      // response type its handlers declare (`Response<Dto>`, `Promise<Dto>`).
      const declaredResponse = mergeDeclared([
        ...routeSchemas.flatMap((r) =>
          r.responses.flatMap((x) => declared.ofAnySchema(x, file) ?? []),
        ),
        ...(isExpress ||
        framework === 'fastify' ||
        framework === 'koa' ||
        framework === 'hono' ||
        framework === 'hapi'
          ? [
              ...handlers.functions.flatMap((fn) => declared.ofResponse(fn, file)),
              ...taken.flatMap((t) => declared.ofResponse(t.fn, t.file)),
            ]
          : []),
      ]);
      // The query it declares: a validator's query schema, Fastify's `querystring`, Express's `Request<…, Query>`.
      const declaredQuery = mergeDeclared([
        ...handlers.validators.flatMap((v) => declared.ofQueryValidator(v, file) ?? []),
        ...routeSchemas.flatMap((r) =>
          r.querystring === undefined ? [] : (declared.ofAnySchema(r.querystring, file) ?? []),
        ),
        ...(isExpress
          ? [
              ...handlers.functions.flatMap((fn) => declared.ofQueryType(fn, file) ?? []),
              ...taken.flatMap((t) => declared.ofQueryType(t.fn, t.file) ?? []),
            ]
          : []),
      ]);
      const fromTypes = {
        statuses: [],
        headers: [],
        bodyFields: fromDeclared.fields,
        responseFields: declaredResponse.fields,
        requiredFields: fromDeclared.required,
        queryParams: declaredQuery.fields,
        requiredQueryParams: declaredQuery.required,
      };
      // Fastify, Koa, Hono and Hapi name the request and the reply their own way (`handler-reads.ts`).
      if (
        framework === 'fastify' ||
        framework === 'koa' ||
        framework === 'hono' ||
        framework === 'hapi'
      )
        return mergeReads([
          ...handlers.functions.map((fn) => readHandler(fn, framework, file, world, shapes)),
          ...taken.map((t) => readHandler(t.fn, framework, t.file, world, shapes)),
          fromTypes,
        ]);
      // NestJS and the file-based frameworks are read their own way, elsewhere.
      if (!isExpress) return fromTypes;
      // What the request body is read for, in the handlers written or named here and in the ones imported.
      const bodyFields = [
        ...handlers.functions.map((fn) => bodyFieldsOf(fn, file, world)),
        ...taken.map((t) => bodyFieldsOf(t.fn, t.file, world)),
      ].flat();
      const responseFields = [
        ...handlers.functions.map((fn) => responseFieldsOf(fn, file, shapes)),
        ...taken.map((t) => responseFieldsOf(t.fn, t.file, shapes)),
      ].flat();
      return mergeReads([
        handlers.reads,
        ...taken.map((t) => t.reads),
        { statuses: [], headers: [], bodyFields, responseFields, requiredFields: [] },
        fromTypes,
      ]);
    };

    /** What every route of an app starts with: NestJS's global prefix, set in `main.ts`. */
    const rootPrefix = (analysed: ExpressFile): string => {
      const prefix = analysed.framework === 'nestjs' ? (nest.globalPrefix ?? '') : '';
      const trimmed = prefix.replace(/^\/+|\/+$/g, '');
      return trimmed === '' ? '' : `/${trimmed}`;
    };

    const exposes = new Map<string, ExposedContract>();
    const mounted = new Set<string>();
    const emit = (
      file: string,
      owner: string,
      prefix: string,
      confidence: Confidence,
      depth: number,
      seen: readonly string[],
      inherited: HandlerReads = {
        statuses: [],
        headers: [],
        bodyFields: [],
        responseFields: [],
        requiredFields: [],
      },
    ) => {
      const key = `${file}#${owner}`;
      if (depth > MAX_DEPTH || seen.includes(key)) return;
      mounted.add(key);
      const analysed = files.get(file);
      if (analysed === undefined) return;
      // Middleware of this owner, and of the routers it is mounted on, runs for each route.
      const around = mergeReads([
        inherited,
        ...analysed.middleware
          .filter((m) => m.owner === owner)
          .map((m) => readsOf(file, m.handlers)),
      ]);
      for (const route of analysed.routes.filter((r) => r.owner === owner)) {
        const { path, params, syntax } = toTemplate(prefix, route.path);
        const framework = analysed.framework ?? 'express';
        const choice =
          framework === 'express'
            ? dialectForFile(syntax, fromVersions.get('express'), 'express-4')
            : dialectForFile(undefined, fromVersions.get(framework), dialectNamed(framework));
        const name = `${route.method} ${path}`;
        // A NestJS `@Body() dto: CreateDto` is a type the body is declared as.
        const typed = mergeDeclared(
          (route.bodyTypes ?? []).flatMap((t) => declared.ofType(t, file) ?? []),
        );
        const reads = mergeReads([
          around,
          readsOf(file, route.handlers, route.method),
          {
            statuses: [],
            headers: [],
            bodyFields: typed.fields,
            responseFields: [],
            requiredFields: typed.required,
          },
        ]);
        const contract: ExposedContract = {
          kind: 'http-endpoint',
          name,
          location: { path: file, line: route.line },
          signature: {
            method: route.method,
            path,
            params,
            ...(reads.statuses.length > 0 ? { statuses: reads.statuses } : {}),
            ...(reads.headers.length > 0 ? { requestHeaders: reads.headers } : {}),
            ...(reads.bodyFields.length > 0 ? { requestFields: reads.bodyFields } : {}),
            ...(reads.requiredFields.length > 0
              ? { requiredRequestFields: reads.requiredFields }
              : {}),
            ...(reads.responseFields.length > 0 ? { responseFields: reads.responseFields } : {}),
            ...((reads.queryParams?.length ?? 0) > 0 ? { queryParams: reads.queryParams } : {}),
            ...((reads.requiredQueryParams?.length ?? 0) > 0
              ? { requiredQueryParams: reads.requiredQueryParams }
              : {}),
          },
          confidence: confidence === 'high' ? choice.confidence : 'possible',
          dialect: choice.dialect,
        };
        exposes.set(`${name}\u0000${file}\u0000${route.line}`, contract);
      }
      for (const mount of analysed.mounts.filter((m) => m.owner === owner)) {
        const target = resolveChild(file, mount.child, files, session);
        if (target !== undefined)
          emit(
            target.file,
            target.owner,
            joinPrefix(prefix, mount.prefix),
            confidence,
            depth + 1,
            [...seen, key],
            around,
          );
      }
    };

    for (const [file, analysed] of files)
      for (const [owner, kind] of analysed.owners)
        if (kind === 'app') emit(file, owner, rootPrefix(analysed), 'high', 0, []);
    // Routers nothing mounts: their own paths are all that is known.
    for (const [file, analysed] of files)
      for (const owner of analysed.owners.keys())
        if (!mounted.has(`${file}#${owner}`))
          emit(file, owner, rootPrefix(analysed), 'possible', 0, []);

    // Frameworks whose routes are files: the path is where the file is, the methods what it exports.
    const pkg = input.package.path === '.' ? '' : input.package.path.replace(/\/+$/, '');
    for (const framework of used.filter(isFileBased)) {
      for (const file of [...input.files].filter(isJsFile).sort()) {
        if (signal.aborted) break;
        const rel =
          pkg === '' ? file : file.startsWith(`${pkg}/`) ? file.slice(pkg.length + 1) : undefined;
        const route = rel === undefined ? undefined : routeOf(framework, rel);
        if (route === undefined) continue;
        const source = sources.get(file) ?? (await session.sources.get(file))?.sourceFile;
        if (source === undefined) continue;
        const found = exportsOf(source);
        // A file may give its own path (Netlify's `export const config = { path }`).
        const served =
          framework === 'netlify' && found.paths.length > 0 ? found.paths : [route.path];
        const choice = dialectForFile(
          route.dialect,
          fromVersions.get(framework),
          dialectNamed(framework),
        );
        for (const { method, line } of methodsOf(framework, route, found))
          for (const path of served) {
            // The path is already in the template form: `{id}` for every dynamic segment.
            const params = [...path.matchAll(/\{(\w+)\}/g)].flatMap((m) => m[1] ?? []);
            const name = `${method} ${path}`;
            exposes.set(`${name}\u0000${file}\u0000${String(line)}`, {
              kind: 'http-endpoint',
              name,
              location: { path: file, line },
              signature: { method, path, params },
              confidence: choice.confidence,
              dialect: choice.dialect,
            });
          }
      }
    }

    return {
      exposes: [...exposes.values()].sort(
        (a, b) =>
          a.name.localeCompare(b.name) ||
          a.location.path.localeCompare(b.location.path) ||
          a.location.line - b.location.line,
      ),
      consumes: [],
      problems,
    };
  },
});

/** The dialect of a framework with one, used when its version is not known. */
const dialectNamed = (framework: Framework): string =>
  SUPPORTS.find((s) => s.framework === framework)?.dialect ?? framework;

function joinPrefix(a: string, b: string): string {
  return `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`.replace(/\/+$/, '');
}

function resolveChild(
  from: string,
  child: FileMount['child'],
  files: ReadonlyMap<string, ExpressFile>,
  session: JsSession,
): { file: string; owner: string } | undefined {
  if ('local' in child) return { file: from, owner: child.local };
  const target = session.resolver.resolve(child.specifier, from);
  if (target.kind !== 'file') return undefined;
  const analysed = files.get(target.file);
  const owner =
    child.name === 'default' || child.name === '*'
      ? analysed?.defaultExport
      : analysed?.namedExports.get(child.name);
  return owner === undefined ? undefined : { file: target.file, owner };
}

/**
 * The parts of a Fastify route `schema` that say what goes in and out: `body`, and the `response`s
 * of the success codes (`200`, `201`, `'2xx'`, `default`), not the error ones.
 */
function schemaParts(schema: ts.Expression): {
  body?: ts.Expression;
  querystring?: ts.Expression;
  responses: ts.Expression[];
} {
  let e = schema;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))
    e = e.expression;
  if (!ts.isObjectLiteralExpression(e)) return { responses: [] };
  const prop = (o: ts.ObjectLiteralExpression, key: string) =>
    o.properties.find(
      (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && keyText(p.name) === key,
    )?.initializer;
  const body = prop(e, 'body');
  const querystring = prop(e, 'querystring') ?? prop(e, 'query');
  const response = prop(e, 'response');
  const responses: ts.Expression[] = [];
  if (response !== undefined && ts.isObjectLiteralExpression(response))
    for (const p of response.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const code = keyText(p.name) ?? '';
      if (/^(?:[123]\d\d|[123]xx|default)$/.test(code)) responses.push(p.initializer);
    }
  return {
    ...(body === undefined ? {} : { body }),
    ...(querystring === undefined ? {} : { querystring }),
    responses,
  };
}

function keyText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)
    ? name.text
    : undefined;
}
