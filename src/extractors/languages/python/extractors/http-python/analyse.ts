import { collectImports, qualified, type PyImport } from '../../imports.js';
import { bodyParams, fastapiRawBody, flaskBody, type BodyParam } from './body.js';
import { fastapiHeaders, flaskHeaders } from './headers.js';
import { responseFieldsOf } from './responses.js';
import { readModels, type PyModel } from './models.js';
import { fastapiStatuses, flaskStatuses } from './statuses.js';
import {
  constantOf,
  dottedName,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';

export type OwnerKind = 'app' | 'router';

export interface PyOwner {
  kind: OwnerKind;
  framework: 'fastapi' | 'flask';
  /** The prefix given when it was made: `APIRouter(prefix=…)`, `Blueprint(url_prefix=…)`. */
  prefix: string;
}

export interface PyRoute {
  owner: string;
  method: string;
  path: string;
  line: number;
  /** The status codes the route sends that could be read; see `statuses.ts`. */
  statuses: number[];
  /** The request headers the handler reads, lower case; see `headers.ts`. */
  headers: string[];
  /** The request body fields read off the request itself; see `body.ts`. */
  bodyFields: string[];
  /** FastAPI parameters that may be the body, to be matched with the project's models. */
  bodyParams: BodyParam[];
  /** The success response fields read off what the handler returns; see `responses.ts`. */
  responseFields: string[];
  /** The annotation that names the response model (`response_model=`, else `-> X`), if any. */
  responseModel: PyValue | undefined;
}

/** What a mount points at: a name in this file, or `module` (+ `attr`) reached through an import. */
export type PyChild =
  { local: string } | { module: string; level: number; name: string; attr?: string };

export interface PyMount {
  owner: string;
  child: PyChild;
  /** The `prefix` / `url_prefix` of the include or registration, when given. */
  prefix: string | undefined;
}

export interface PyFile {
  owners: Map<string, PyOwner>;
  routes: PyRoute[];
  mounts: PyMount[];
  imports: Map<string, PyImport>;
  /** The Pydantic-looking classes of the file, whether or not it has routes. */
  models: Map<string, PyModel>;
  /** The module-level functions, to follow a handler's call into one. */
  functions: Map<string, PyNode>;
}

const FACTORIES: Readonly<Record<string, Omit<PyOwner, 'prefix'>>> = {
  'fastapi.FastAPI': { kind: 'app', framework: 'fastapi' },
  'fastapi.APIRouter': { kind: 'router', framework: 'fastapi' },
  'flask.Flask': { kind: 'app', framework: 'flask' },
  'flask.Blueprint': { kind: 'router', framework: 'flask' },
};
const VERBS = ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace'];
const MOUNTS = ['include_router', 'register_blueprint'];

/** Reads one file for FastAPI and Flask apps, routers, blueprints, their routes and their mounts. */
export function analysePythonFile(module: PyNode): PyFile {
  const file: PyFile = {
    owners: new Map(),
    routes: [],
    mounts: [],
    imports: new Map(),
    models: new Map(),
    functions: new Map(),
  };
  file.imports = collectImports(module);
  file.models = readModels(module, file.imports);
  for (const item of Array.isArray(module['body']) ? module['body'] : [])
    if (
      isPyNode(item) &&
      (item._ === 'FunctionDef' || item._ === 'AsyncFunctionDef') &&
      typeof item['name'] === 'string'
    )
      file.functions.set(item['name'], item);
  for (const assign of nodesOfType(module, 'Assign', 'AnnAssign')) readOwner(assign, file);
  if (file.owners.size === 0) return file;
  for (const fn of nodesOfType(module, 'FunctionDef', 'AsyncFunctionDef')) readRoutes(fn, file);
  for (const call of nodesOfType(module, 'Call')) readMount(call, file);
  return file;
}

function readOwner(assign: PyNode, file: PyFile): void {
  const targets = assign._ === 'Assign' ? assign['targets'] : [assign['target']];
  const target = Array.isArray(targets) ? targets[0] : undefined;
  const value = assign['value'];
  if (!isPyNode(target) || target._ !== 'Name' || !isPyNode(value) || value._ !== 'Call') return;
  const factory = FACTORIES[qualified(value['func'], file.imports) ?? ''];
  if (factory === undefined || typeof target['id'] !== 'string') return;
  const own = keyword(value, factory.framework === 'flask' ? 'url_prefix' : 'prefix');
  file.owners.set(target['id'], { ...factory, prefix: stringOf(own) ?? '' });
}

function readRoutes(fn: PyNode, file: PyFile): void {
  const decorators = Array.isArray(fn['decorator_list']) ? fn['decorator_list'] : [];
  for (const decorator of decorators) {
    if (!isPyNode(decorator) || decorator._ !== 'Call') continue;
    const func = decorator['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || typeof func['attr'] !== 'string') continue;
    const owner = dottedName(func['value']);
    if (owner === undefined || !file.owners.has(owner)) continue;
    const path = stringOf(
      firstArg(decorator) ?? keyword(decorator, 'path') ?? keyword(decorator, 'rule'),
    );
    if (path === undefined) continue;
    const line = decorator.line ?? fn.line ?? 1;
    const framework = file.owners.get(owner)?.framework;
    const statuses =
      framework === 'fastapi'
        ? fastapiStatuses(decorator, fn, file.imports)
        : flaskStatuses(fn, file.imports);
    const headers =
      framework === 'fastapi' ? fastapiHeaders(fn, file.imports) : flaskHeaders(fn, file.imports);
    const bodyFields =
      framework === 'fastapi' ? fastapiRawBody(fn, file.imports) : flaskBody(fn, file.imports);
    const params = framework === 'fastapi' ? bodyParams(fn, file.imports) : [];
    for (const method of methodsOf(func['attr'], decorator))
      file.routes.push({
        owner,
        method,
        path,
        line,
        statuses,
        headers,
        bodyFields,
        bodyParams: params,
        responseFields: responseFieldsOf(fn, file.imports, file.functions),
        responseModel:
          framework === 'fastapi'
            ? (keyword(decorator, 'response_model') ?? fn['returns'])
            : undefined,
      });
  }
}

/** `@app.get` is one method; `@app.route(..., methods=[…])` and `@router.api_route` list them. */
function methodsOf(attr: string, decorator: PyNode): string[] {
  if (VERBS.includes(attr)) return [attr.toUpperCase()];
  if (attr !== 'route' && attr !== 'api_route') return [];
  const listed = keyword(decorator, 'methods');
  const items = isPyNode(listed) && Array.isArray(listed['elts']) ? listed['elts'] : [];
  const methods = items.flatMap((m) => {
    const text = stringOf(m);
    return text === undefined ? [] : [text.toUpperCase()];
  });
  return methods.length > 0 ? methods : ['GET'];
}

function readMount(call: PyNode, file: PyFile): void {
  const func = call['func'];
  if (
    !isPyNode(func) ||
    func._ !== 'Attribute' ||
    typeof func['attr'] !== 'string' ||
    !MOUNTS.includes(func['attr'])
  )
    return;
  const owner = dottedName(func['value']);
  const first = firstArg(call) ?? keyword(call, 'router') ?? keyword(call, 'blueprint');
  if (owner === undefined || !file.owners.has(owner) || !isPyNode(first)) return;
  const child = childOf(first, file);
  if (child === undefined) return;
  const prefix = stringOf(keyword(call, 'prefix') ?? keyword(call, 'url_prefix'));
  file.mounts.push({ owner, child, prefix });
}

function childOf(node: PyNode, file: PyFile): PyChild | undefined {
  if (node._ === 'Name' && typeof node['id'] === 'string') {
    if (file.owners.has(node['id'])) return { local: node['id'] };
    const imported = file.imports.get(node['id']);
    return imported?.name === undefined
      ? undefined
      : { module: imported.module, level: imported.level, name: imported.name };
  }
  // `users.router`: the module is the import, the attribute is the router in it.
  if (node._ === 'Attribute' && typeof node['attr'] === 'string') {
    const base = dottedName(node['value']);
    const imported = base === undefined ? undefined : file.imports.get(base.split('.')[0] ?? '');
    if (imported === undefined) return undefined;
    const module =
      imported.name === undefined
        ? imported.module
        : `${imported.module}.${imported.name}`.replace(/^\./, '');
    return { module, level: imported.level, name: node['attr'], attr: node['attr'] };
  }
  return undefined;
}

function firstArg(call: PyNode): PyValue | undefined {
  return Array.isArray(call['args']) ? call['args'][0] : undefined;
}

function keyword(call: PyNode, name: string): PyValue | undefined {
  const keywords = Array.isArray(call['keywords']) ? call['keywords'] : [];
  const found = keywords.find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
}

function stringOf(node: PyValue | undefined): string | undefined {
  const value = constantOf(node);
  return typeof value === 'string' ? value : undefined;
}
