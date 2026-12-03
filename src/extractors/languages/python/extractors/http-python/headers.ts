import { qualified, type PyImport } from '../../imports.js';
import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';

type Imports = ReadonlyMap<string, PyImport>;

const HEADER = new Set(['fastapi.Header', 'fastapi.params.Header']);
const FASTAPI_REQUEST = new Set([
  'fastapi.Request',
  'starlette.requests.Request',
  'fastapi.requests.Request',
]);
const READS = new Set(['get', 'getlist']);

const asList = (value: PyValue | undefined): PyValue[] => (Array.isArray(value) ? value : []);
const keywordOf = (call: PyNode, name: string): PyValue | undefined => {
  const found = asList(call['keywords']).find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
};

/** The headers a route reads, lower case and sorted, which is how the diff compares them. */
const finish = (names: Set<string>): string[] => [...names].sort();

/** The parameters of a function with the default each has, if any: positional, then keyword-only. */
function parameters(fn: PyNode): { arg: PyNode; default?: PyValue }[] {
  const args = fn['args'];
  if (!isPyNode(args)) return [];
  const positional = [...asList(args['posonlyargs']), ...asList(args['args'])].filter(isPyNode);
  const defaults = asList(args['defaults']);
  const offset = positional.length - defaults.length;
  const out: { arg: PyNode; default?: PyValue }[] = positional.map((arg, i) => {
    const value = defaults[i - offset];
    return value === undefined || i < offset ? { arg } : { arg, default: value };
  });
  const keyword = asList(args['kwonlyargs']).filter(isPyNode);
  const keywordDefaults = asList(args['kw_defaults']);
  keyword.forEach((arg, i) => {
    const value = keywordDefaults[i];
    out.push(value === undefined || value === null ? { arg } : { arg, default: value });
  });
  return out;
}

/**
 * The name a `Header(...)` parameter reads: its `alias`, otherwise the parameter name with
 * underscores turned into hyphens (FastAPI's default), unless `convert_underscores=False`.
 */
function headerName(param: string, header: PyNode): string | undefined {
  const alias = constantOf(keywordOf(header, 'alias'));
  if (typeof alias === 'string' && alias !== '') return alias.toLowerCase();
  const convert = constantOf(keywordOf(header, 'convert_underscores'));
  return (convert === false ? param : param.replaceAll('_', '-')).toLowerCase();
}

function isHeaderCall(node: PyValue | undefined, imports: Imports): node is PyNode {
  return isPyNode(node) && node._ === 'Call' && HEADER.has(qualified(node['func'], imports) ?? '');
}

/** The `Header(...)` of a parameter: its default, or one inside `Annotated[str, Header()]`. */
function headerOf(param: { arg: PyNode; default?: PyValue }, imports: Imports): PyNode | undefined {
  if (isHeaderCall(param.default, imports)) return param.default;
  const annotation = param.arg['annotation'];
  if (!isPyNode(annotation)) return undefined;
  return nodesOfType(annotation, 'Call').find((call) => isHeaderCall(call, imports));
}

/** Header names read from `<headers>["x"]`, `<headers>.get("x")` where `isHeaders` says what `<headers>` is. */
function readHeaders(
  fn: PyNode,
  isHeaders: (node: PyValue | undefined) => boolean,
  into: Set<string>,
): void {
  for (const node of nodesOfType(fn, 'Subscript')) {
    const slice =
      isPyNode(node['slice']) && node['slice']._ === 'Index'
        ? node['slice']['value']
        : node['slice'];
    const key = constantOf(slice);
    if (isHeaders(node['value']) && typeof key === 'string') into.add(key.toLowerCase());
  }
  for (const call of nodesOfType(fn, 'Call')) {
    const func = call['func'];
    if (
      !isPyNode(func) ||
      func._ !== 'Attribute' ||
      typeof func['attr'] !== 'string' ||
      !READS.has(func['attr'])
    )
      continue;
    const key = constantOf(asList(call['args'])[0]);
    if (isHeaders(func['value']) && typeof key === 'string') into.add(key.toLowerCase());
  }
}

const isHeadersOf = (node: PyValue | undefined, ofRequest: (n: PyValue | undefined) => boolean) =>
  isPyNode(node) &&
  node._ === 'Attribute' &&
  node['attr'] === 'headers' &&
  ofRequest(node['value']);

/**
 * The request headers a FastAPI route reads: `Header()` parameters (default or `Annotated`), and
 * `request.headers["x"]` or `.get("x")` on a parameter annotated as the request.
 */
export function fastapiHeaders(fn: PyNode, imports: Imports): string[] {
  const names = new Set<string>();
  const requests = new Set<string>();
  for (const param of parameters(fn)) {
    const name = param.arg['arg'];
    if (typeof name !== 'string') continue;
    const header = headerOf(param, imports);
    if (header !== undefined) {
      const read = headerName(name, header);
      if (read !== undefined) names.add(read);
    }
    if (FASTAPI_REQUEST.has(qualified(param.arg['annotation'], imports) ?? '')) requests.add(name);
  }
  const ofRequest = (n: PyValue | undefined) =>
    isPyNode(n) && n._ === 'Name' && typeof n['id'] === 'string' && requests.has(n['id']);
  readHeaders(fn, (n) => isHeadersOf(n, ofRequest), names);
  return finish(names);
}

/** The request headers a Flask view reads: `request.headers["x"]` and `request.headers.get("x")`. */
export function flaskHeaders(fn: PyNode, imports: Imports): string[] {
  const names = new Set<string>();
  const ofRequest = (n: PyValue | undefined) => qualified(n, imports) === 'flask.request';
  readHeaders(fn, (n) => isHeadersOf(n, ofRequest), names);
  return finish(names);
}
