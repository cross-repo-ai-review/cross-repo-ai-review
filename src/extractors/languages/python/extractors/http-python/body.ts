import { qualified, type PyImport } from '../../imports.js';
import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';

type Imports = ReadonlyMap<string, PyImport>;

const FASTAPI_REQUEST = new Set([
  'fastapi.Request',
  'starlette.requests.Request',
  'fastapi.requests.Request',
]);
const NOT_BODY = new Set([
  'fastapi.Header',
  'fastapi.Query',
  'fastapi.Path',
  'fastapi.Cookie',
  'fastapi.Depends',
  'fastapi.Security',
  'fastapi.Form',
  'fastapi.File',
  'fastapi.UploadFile',
  'fastapi.params.Header',
  'fastapi.params.Query',
  'fastapi.params.Path',
  'fastapi.params.Cookie',
  'fastapi.params.Depends',
]);

const asList = (value: PyValue | undefined): PyValue[] => (Array.isArray(value) ? value : []);
const join = (base: string, name: string) => (base === '' ? name : `${base}.${name}`);

/**
 * The request body fields a handler reads straight off the request, as dotted paths like the JS
 * side (`lines[].unitPrice`, `[]` for the items of a list). A value is followed through the names
 * it is assigned to and through loops and comprehensions over it. Calls that pass it on are not
 * followed. `isRoot` says which expressions are the body (`request.json`, `request.get_json()`).
 */
export function bodyReads(fn: PyNode, isRoot: (node: PyValue | undefined) => boolean): string[] {
  return [...bodyReadSites(fn, isRoot).keys()].sort();
}

/** The same reads, each with the lines that make it. */
export function bodyReadSites(
  fn: PyNode,
  isRoot: (node: PyValue | undefined) => boolean,
): Map<string, number[]> {
  const env = new Map<string, string>();
  const pathOf = (node: PyValue | undefined): string | undefined => {
    if (!isPyNode(node)) return undefined;
    if (isRoot(node)) return '';
    if (node._ === 'Await') return pathOf(node['value']);
    if (node._ === 'Name') return typeof node['id'] === 'string' ? env.get(node['id']) : undefined;
    if (node._ === 'Subscript') {
      const base = pathOf(node['value']);
      const slice =
        isPyNode(node['slice']) && node['slice']._ === 'Index'
          ? node['slice']['value']
          : node['slice'];
      const key = constantOf(slice);
      if (base === undefined) return undefined;
      if (typeof key === 'string') return join(base, key);
      return typeof key === 'number' ? `${base}[]` : undefined;
    }
    if (node._ === 'Call') return keyOfGet(node, pathOf);
    return undefined;
  };

  // Names take the path of what they are assigned or iterate. A few passes settle chains of
  // assignments written in any order; the sets only ever grow.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const node of nodesOfType(fn, 'Assign', 'AnnAssign', 'For', 'AsyncFor', 'comprehension')) {
      const isLoop = node._ === 'For' || node._ === 'AsyncFor' || node._ === 'comprehension';
      const source = pathOf(isLoop ? node['iter'] : node['value']);
      if (source === undefined) continue;
      const targets = isLoop
        ? [node['target']]
        : node._ === 'Assign'
          ? asList(node['targets'])
          : [node['target']];
      for (const target of targets)
        if (isPyNode(target) && target._ === 'Name' && typeof target['id'] === 'string')
          env.set(target['id'], isLoop ? `${source}[]` : source);
    }
  }

  const reads = new Map<string, number[]>();
  for (const node of nodesOfType(fn, 'Subscript', 'Call')) {
    const path = pathOf(node);
    if (path === undefined || path === '' || path.endsWith('[]')) continue;
    reads.set(
      path,
      [...new Set([...(reads.get(path) ?? []), node.line ?? 1])].sort((a, b) => a - b),
    );
  }
  return reads;
}

/** `x.get("key")` on something that is part of the body: the path of the key. */
function keyOfGet(
  call: PyNode,
  pathOf: (node: PyValue | undefined) => string | undefined,
): string | undefined {
  const func = call['func'];
  if (!isPyNode(func) || func._ !== 'Attribute' || func['attr'] !== 'get') return undefined;
  const key = constantOf(asList(call['args'])[0]);
  const base = pathOf(func['value']);
  return base === undefined || typeof key !== 'string' ? undefined : join(base, key);
}

/** What a Flask view reads off `request.json`, `request.get_json()` and `request.form`. */
export function flaskBody(fn: PyNode, imports: Imports): string[] {
  const isRequest = (n: PyValue | undefined) => qualified(n, imports) === 'flask.request';
  return bodyReads(fn, (node) => {
    if (!isPyNode(node)) return false;
    if (node._ === 'Attribute')
      return (node['attr'] === 'json' || node['attr'] === 'form') && isRequest(node['value']);
    const func = node._ === 'Call' ? node['func'] : undefined;
    return (
      isPyNode(func) &&
      func._ === 'Attribute' &&
      func['attr'] === 'get_json' &&
      isRequest(func['value'])
    );
  });
}

/** What a FastAPI handler reads off `await request.json()` on a parameter typed as the request. */
export function fastapiRawBody(fn: PyNode, imports: Imports): string[] {
  const requests = new Set(
    parametersOf(fn).flatMap((p) =>
      FASTAPI_REQUEST.has(qualified(p['annotation'], imports) ?? '') && typeof p['arg'] === 'string'
        ? [p['arg']]
        : [],
    ),
  );
  if (requests.size === 0) return [];
  return bodyReads(fn, (node) => {
    const call = isPyNode(node) && node._ === 'Call' ? node : undefined;
    const func = call?.['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || func['attr'] !== 'json') return false;
    const owner = func['value'];
    return (
      isPyNode(owner) &&
      owner._ === 'Name' &&
      typeof owner['id'] === 'string' &&
      requests.has(owner['id'])
    );
  });
}

function parametersOf(fn: PyNode): PyNode[] {
  const args = fn['args'];
  if (!isPyNode(args)) return [];
  return [
    ...asList(args['posonlyargs']),
    ...asList(args['args']),
    ...asList(args['kwonlyargs']),
  ].filter(isPyNode);
}

export interface BodyParam {
  name: string;
  annotation: PyValue | undefined;
  /** `Body(embed=True)`: the model is nested under the parameter's name. */
  embed: boolean;
  /** It has a default, so a client may leave the whole body out. */
  optional: boolean;
}

/**
 * The parameters of a FastAPI handler that can be the request body: the ones whose annotation or
 * default is not a header, query, path, cookie, dependency or file. Whether one is a model is
 * decided later, when the classes of the project are known.
 */
export function bodyParams(fn: PyNode, imports: Imports): BodyParam[] {
  const args = fn['args'];
  if (!isPyNode(args)) return [];
  const positional = [...asList(args['posonlyargs']), ...asList(args['args'])].filter(isPyNode);
  const defaults = asList(args['defaults']);
  const offset = positional.length - defaults.length;
  const all: { arg: PyNode; default?: PyValue }[] = [
    ...positional.map((arg, i) => {
      const value = i >= offset ? defaults[i - offset] : undefined;
      return value === undefined ? { arg } : { arg, default: value };
    }),
    ...asList(args['kwonlyargs'])
      .filter(isPyNode)
      .map((arg, i) => {
        const value = asList(args['kw_defaults'])[i];
        return value === undefined || value === null ? { arg } : { arg, default: value };
      }),
  ];
  return all.flatMap(({ arg, default: value }) => {
    const name = arg['arg'];
    if (typeof name !== 'string' || name === 'self') return [];
    const calls = [
      ...(isPyNode(value) ? nodesOfType(value, 'Call') : []),
      ...(isPyNode(arg['annotation']) ? nodesOfType(arg['annotation'], 'Call') : []),
    ];
    const names = calls.map((c) => qualified(c['func'], imports) ?? '');
    if (names.some((n) => NOT_BODY.has(n))) return [];
    const embed = calls.some((c) => {
      if (!['fastapi.Body', 'fastapi.params.Body'].includes(qualified(c['func'], imports) ?? ''))
        return false;
      const found = asList(c['keywords']).find((k) => isPyNode(k) && k['arg'] === 'embed');
      return isPyNode(found) && constantOf(found['value']) === true;
    });
    return [{ name, annotation: arg['annotation'], embed, optional: value !== undefined }];
  });
}
