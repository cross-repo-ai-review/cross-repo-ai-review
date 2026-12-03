import type { Confidence, ExposedContract } from '../../../../contracts/contract.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { PyNode } from '../../../../contracts/python-tree.js';
import type { PythonSession } from '../../session.js';
import { analysePythonFile, type PyChild, type PyFile } from './analyse.js';
import { djangoRoutes } from './django.js';
import { annotationFields, modelBodyFields, type ModelWorld } from './model-fields.js';
import { moduleFile } from './module-file.js';
import { MoreFrameworks } from './more-frameworks.js';
import { toTemplate } from './path-template.js';

const MAX_DEPTH = 10;

/**
 * `http-python`: the HTTP routes a Python service offers, as `http-endpoint` contracts named
 * `METHOD /path/{param}`. FastAPI (`@app.get`, `APIRouter`, `include_router`) and Flask
 * (`@app.route`, `@app.get`, `Blueprint`, `register_blueprint`) for now: routes on apps and
 * routers, routers mounted with a prefix, also from another module, with the prefixes joined.
 * A router nothing mounts is `possible`, its prefix being unknown. The status codes a route sends
 * are recorded as `statuses` (see `statuses.ts`) and the request headers it reads as
 * `requestHeaders` (see `headers.ts`), and the request body fields it takes as `requestFields`
 * (Pydantic models, and what it reads off the request: `body.ts`, `model-fields.ts`), the ones a
 * client must send as `requiredRequestFields`, and the
 * fields of its success responses as `responseFields` (`response_model`, return annotation, or
 * the literals it returns: `responses.ts`). Django and Django REST Framework (`django.ts`): the URL configuration from `ROOT_URLCONF` down, `path()`, `re_path()`, `url()`, `include()`, views by their methods, and DRF routers and viewsets with their `@action`s. Starlette, Litestar, aiohttp and Sanic: routes only (`more-frameworks.ts`).
 */
export const httpPython = defineExtractor<PythonSession>({
  name: 'http-python',
  version: '1.8.0',
  sdkVersion: SDK_VERSION,
  // Decorator syntax is the same across the supported majors of both frameworks.
  supports: [
    { framework: 'fastapi', range: '>=0.0.0', dialect: 'fastapi' },
    { framework: 'flask', range: '>=0.0.0', dialect: 'flask' },
    // `url()` is Django 1.x and 2, `path()` and `re_path()` are 2 and later, and they are read alike.
    { framework: 'django', range: '>=1.8.0', dialect: 'django' },
    // Routes only, from the syntax their current majors share (see `more-frameworks.ts`).
    { framework: 'starlette', range: '>=0.13.0', dialect: 'starlette' },
    { framework: 'litestar', range: '>=2.0.0', dialect: 'litestar' },
    { framework: 'aiohttp', range: '>=3.0.0', dialect: 'aiohttp' },
    { framework: 'sanic', range: '>=21.0.0', dialect: 'sanic' },
  ],
  detect: (pkg) =>
    pkg.frameworks.some((f) =>
      /^(?:fastapi|flask|django|djangorestframework|starlette|litestar|aiohttp|sanic)(@|$)/.test(f),
    ),
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const files = new Map<string, PyFile>();
    // Every parsed file, with or without routes: the models a route takes may live anywhere.
    const parsed = new Map<string, PyFile>();
    // The syntax trees themselves, for the Django reader, which follows names across files.
    const trees = new Map<string, PyNode>();
    const more = new MoreFrameworks();
    for (const file of [...input.files].filter((f) => f.endsWith('.py')).sort()) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      trees.set(file, tree);
      more.read(tree, file);
      const analysed = analysePythonFile(tree);
      parsed.set(file, analysed);
      if (analysed.owners.size > 0) files.set(file, analysed);
    }
    problems.push(...session.sources.problems.filter((p) => input.files.includes(p.path)));

    const repoFiles = new Set(input.files);
    const world: ModelWorld = {
      models: (file) => parsed.get(file)?.models,
      imports: (file) => parsed.get(file)?.imports,
      moduleFile: (from, module, level) => moduleFile(from, module, level, repoFiles),
    };
    const exposes = new Map<string, ExposedContract>();
    const mounted = new Set<string>();
    const emit = (
      file: string,
      owner: string,
      base: string,
      override: string | undefined,
      confidence: Confidence,
      depth: number,
      seen: readonly string[],
    ): void => {
      const key = `${file}#${owner}`;
      const analysed = files.get(file);
      const info = analysed?.owners.get(owner);
      if (analysed === undefined || info === undefined || depth > MAX_DEPTH || seen.includes(key))
        return;
      mounted.add(key);
      const own = override ?? info.prefix;
      for (const route of analysed.routes.filter((r) => r.owner === owner)) {
        const { path: template, params } = toTemplate(`${base}${own}`, route.path);
        const name = `${route.method} ${template}`;
        const responseFields =
          annotationFields(world, file, route.responseModel) ?? route.responseFields;
        const models = modelBodyFields(world, file, route.bodyParams);
        const fields = [...new Set([...route.bodyFields, ...models.fields])].sort();
        exposes.set(`${name}\u0000${file}\u0000${route.line}`, {
          kind: 'http-endpoint',
          name,
          location: { path: file, line: route.line },
          signature: {
            method: route.method,
            path: template,
            params,
            ...(route.statuses.length > 0 ? { statuses: route.statuses } : {}),
            ...(route.headers.length > 0 ? { requestHeaders: route.headers } : {}),
            ...(fields.length > 0 ? { requestFields: fields } : {}),
            ...(models.required.length > 0 ? { requiredRequestFields: models.required } : {}),
            ...(responseFields.length > 0 ? { responseFields } : {}),
          },
          confidence,
          dialect: info.framework,
        });
      }
      for (const mount of analysed.mounts.filter((m) => m.owner === owner)) {
        const target = resolveChild(file, mount.child, files, input.files);
        if (target === undefined) continue;
        const child = files.get(target.file)?.owners.get(target.owner);
        const prefix = mount.prefix;
        // Flask's registration prefix replaces the blueprint's own; FastAPI's adds to the router's.
        const flask = child?.framework === 'flask';
        emit(
          target.file,
          target.owner,
          flask ? base : `${base}${prefix ?? ''}`,
          flask ? prefix : undefined,
          confidence,
          depth + 1,
          [...seen, key],
        );
      }
    };

    for (const [file, analysed] of files)
      for (const [owner, info] of analysed.owners)
        if (info.kind === 'app') emit(file, owner, '', undefined, 'high', 0, []);
    // Routers nothing mounts: their own paths are all that is known.
    for (const [file, analysed] of files)
      for (const owner of analysed.owners.keys())
        if (!mounted.has(`${file}#${owner}`)) emit(file, owner, '', undefined, 'possible', 0, []);

    // Django and Django REST Framework: the URL configuration, from `ROOT_URLCONF` down.
    if (input.package.frameworks.some((f) => /^(?:django|djangorestframework)(@|$)/.test(f))) {
      const django = djangoRoutes({ trees, files: input.files });
      for (const contract of django.exposes)
        exposes.set(
          `${contract.name}\u0000${contract.location.path}\u0000${String(contract.location.line)}`,
          contract,
        );
      problems.push(...django.problems);
    }

    // Starlette, Litestar, aiohttp and Sanic.
    for (const contract of more.exposes(new Set(input.files)))
      exposes.set(
        `${contract.name}\u0000${contract.location.path}\u0000${String(contract.location.line)}`,
        contract,
      );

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

function resolveChild(
  from: string,
  child: PyChild,
  files: ReadonlyMap<string, PyFile>,
  repoFiles: readonly string[],
): { file: string; owner: string } | undefined {
  if ('local' in child) return { file: from, owner: child.local };
  const target = moduleFile(from, child.module, child.level, new Set(repoFiles));
  if (target === undefined || !files.get(target)?.owners.has(child.name)) return undefined;
  return { file: target, owner: child.name };
}
