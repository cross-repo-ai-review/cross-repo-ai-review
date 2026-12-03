import {
  constantOf,
  dottedName,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { hasLiteral, joinUrl, type UrlTemplate } from '../../../../contracts/url-template.js';
import { collectImports, qualified, type PyImport } from '../../imports.js';
import { callDetails, type CallDetails } from './shapes.js';
import { collectConstants, urlOf, type Constants } from './url.js';

export interface PyHttpCall {
  client: string;
  method: string;
  url: UrlTemplate;
  line: number;
  snippet: string;
  /** What the code around the call sends and reads; see `shapes.ts`. */
  details: CallDetails;
}

const VERBS = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
// Calls that take the method as their first argument.
const GENERIC = ['request', 'stream'];
const MODULES = ['requests', 'httpx', 'aiohttp'];
const CLIENT_FACTORIES: Readonly<Record<string, string>> = {
  'requests.Session': 'requests',
  'httpx.Client': 'httpx',
  'httpx.AsyncClient': 'httpx',
  'aiohttp.ClientSession': 'aiohttp',
};

interface Instance {
  family: string;
  base?: UrlTemplate;
}

/** Every call through `requests`, `httpx` or `aiohttp` whose URL can be read. */
export function findPythonHttpCalls(module: PyNode, lines: (node: PyNode) => string): PyHttpCall[] {
  const imports = collectImports(module);
  const constants = collectConstants(module, imports);
  const instances = findInstances(module, imports, constants);
  const functions = new Map<string, PyNode>();
  const scopes = new Map<PyNode, PyNode>();
  for (const item of Array.isArray(module['body']) ? module['body'] : [])
    if (isPyNode(item) && (item._ === 'FunctionDef' || item._ === 'AsyncFunctionDef'))
      if (typeof item['name'] === 'string') functions.set(item['name'], item);
  // The innermost function a call is in: functions come parents first, so later ones win.
  for (const fn of nodesOfType(module, 'FunctionDef', 'AsyncFunctionDef'))
    for (const inner of nodesOfType(fn, 'Call')) scopes.set(inner, fn);
  const calls: PyHttpCall[] = [];
  for (const call of nodesOfType(module, 'Call')) {
    const found = readCall(call, imports, constants, instances);
    if (found === undefined) continue;
    const details = callDetails(call, scopes.get(call) ?? module, imports, functions);
    calls.push({ ...found, line: call.line ?? 1, snippet: lines(call), details });
  }
  return calls;
}

/** `s = requests.Session()`, `with httpx.Client(base_url=…) as c:`, `self.http = aiohttp.ClientSession(…)`. */
function findInstances(
  module: PyNode,
  imports: ReadonlyMap<string, PyImport>,
  constants: Constants,
): Map<string, Instance> {
  const found = new Map<string, Instance>();
  const add = (target: PyValue | undefined, value: PyValue | undefined) => {
    const key = dottedName(target);
    if (key === undefined || !isPyNode(value) || value._ !== 'Call') return;
    const family = CLIENT_FACTORIES[qualified(value['func'], imports) ?? ''];
    if (family === undefined) return;
    const base = keyword(value, 'base_url');
    const url = base === undefined ? undefined : urlOf(base, constants, imports);
    found.set(key, url === undefined ? { family } : { family, base: url });
  };
  for (const assign of nodesOfType(module, 'Assign', 'AnnAssign')) {
    const targets = assign._ === 'Assign' ? assign['targets'] : [assign['target']];
    add(Array.isArray(targets) ? targets[0] : undefined, assign['value']);
  }
  for (const item of nodesOfType(module, 'withitem'))
    add(item['optional_vars'], item['context_expr']);
  return found;
}

function readCall(
  call: PyNode,
  imports: ReadonlyMap<string, PyImport>,
  constants: Constants,
  instances: ReadonlyMap<string, Instance>,
): Omit<PyHttpCall, 'line' | 'snippet' | 'details'> | undefined {
  const func = call['func'];
  if (!isPyNode(func)) return undefined;
  let client: Instance | undefined;
  let verb: string | undefined;
  if (func._ === 'Attribute' && typeof func['attr'] === 'string') {
    verb = func['attr'];
    const owner = dottedName(func['value']);
    const module = owner === undefined ? undefined : qualified(func['value'], imports);
    if (owner !== undefined && instances.has(owner)) client = instances.get(owner);
    else if (module !== undefined && MODULES.includes(module)) client = { family: module };
  } else if (func._ === 'Name') {
    // `from requests import get`
    const imported = typeof func['id'] === 'string' ? imports.get(func['id']) : undefined;
    if (imported?.name !== undefined && MODULES.includes(imported.module)) {
      client = { family: imported.module };
      verb = imported.name;
    }
  }
  if (client === undefined || verb === undefined) return undefined;

  const args = Array.isArray(call['args']) ? call['args'] : [];
  let method: string;
  let urlNode: PyValue | undefined;
  if (VERBS.includes(verb)) {
    method = verb.toUpperCase();
    urlNode = args[0] ?? keyword(call, 'url');
  } else if (GENERIC.includes(verb)) {
    const given = constantOf(args[0] ?? keyword(call, 'method'));
    method = typeof given === 'string' ? given.toUpperCase() : 'ANY';
    urlNode = args[1] ?? keyword(call, 'url');
  } else {
    return undefined;
  }
  const url = urlNode === undefined ? undefined : urlOf(urlNode, constants, imports);
  if (url === undefined) return undefined;
  const full = joinUrl(client.base, url);
  return hasLiteral(full) ? { client: client.family, method, url: full } : undefined;
}

function keyword(call: PyNode, name: string): PyValue | undefined {
  const keywords = Array.isArray(call['keywords']) ? call['keywords'] : [];
  const found = keywords.find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
}
