import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import type { PyImport } from '../../imports.js';
import { bodyReadSites } from '../http-python/body.js';
import { builtFields, type Functions } from '../http-python/responses.js';

/** What one call is known to send and to do with the answer; each part only when it was seen. */
export type CallDetails = Pick<
  UsageDetails,
  'statusChecks' | 'sendsHeaders' | 'sendsFields' | 'readsFields' | 'spreadsHeaders'
>;

const STATUS_ATTRS = new Set(['status_code', 'status']);
const COMPARED = new Set(['Eq', 'NotEq', 'In', 'NotIn']);

const asList = (value: PyValue | undefined): PyValue[] => (Array.isArray(value) ? value : []);

function keyword(call: PyNode, name: string): PyValue | undefined {
  const found = asList(call['keywords']).find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
}

const isStatus = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;

/**
 * What the code around one `requests`, `httpx` or `aiohttp` call tells about the contract it
 * uses, as the JS client records it: the headers and body fields it sends (`headers=`, `json=`,
 * `data=`, written as a literal, in a name or built by a function of the file), the status codes the
 * code compares the response with, and the fields it reads from `response.json()`. `scope` is the
 * function the call is in, or the module. Nothing is followed into another file.
 */
export function callDetails(
  call: PyNode,
  scope: PyNode,
  imports: ReadonlyMap<string, PyImport>,
  functions: Functions,
): CallDetails {
  const details: CallDetails = {};

  const headers = headersOf(keyword(call, 'headers'), scope, imports, functions);
  if (headers.names.size > 0)
    details.sendsHeaders = Object.fromEntries(
      [...headers.names].sort(([a], [b]) => a.localeCompare(b)),
    );
  if (headers.spreads) details.spreadsHeaders = true;

  const body = keyword(call, 'json') ?? keyword(call, 'data');
  if (body !== undefined) {
    const fields = builtFields(body, scope, imports, functions);
    if (fields.size > 0)
      details.sendsFields = Object.fromEntries(
        [...fields]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, lines]) => [path, lines.length > 0 ? lines : [call.line ?? 1]]),
      );
  }

  const answers = answerNames(scope, call);
  const statuses = statusChecks(scope, answers);
  if (Object.keys(statuses).length > 0) details.statusChecks = statuses;
  const reads = bodyReadSites(scope, (node) => isAnswerJson(node, answers, call));
  if (reads.size > 0)
    details.readsFields = Object.fromEntries([...reads].sort(([a], [b]) => a.localeCompare(b)));
  return details;
}

/** The names a headers dict sets (lower case, with their lines), and whether it spreads another dict. */
function headersOf(
  expr: PyValue | undefined,
  scope: PyNode,
  imports: ReadonlyMap<string, PyImport>,
  functions: Functions,
): { names: Map<string, number[]>; spreads: boolean } {
  const names = new Map<string, number[]>();
  for (const [path, lines] of builtFields(expr, scope, imports, functions))
    if (!path.includes('.') && !path.includes('[]'))
      names.set(path.toLowerCase(), lines.length > 0 ? lines : [1]);
  const literal = isPyNode(expr) && expr._ === 'Dict' ? expr : undefined;
  const spreads = literal !== undefined && asList(literal['keys']).some((k) => k === null);
  return { names, spreads };
}

/** The names the response is bound to: `r = requests.get(…)`, `with client.get(…) as r`, `await`ed too. */
function answerNames(scope: PyNode, call: PyNode): Set<string> {
  const names = new Set<string>();
  const isCall = (value: PyValue | undefined): boolean =>
    value === call || (isPyNode(value) && value._ === 'Await' && value['value'] === call);
  const bind = (target: PyValue | undefined) => {
    if (isPyNode(target) && target._ === 'Name' && typeof target['id'] === 'string')
      names.add(target['id']);
  };
  for (const node of nodesOfType(scope, 'Assign', 'AnnAssign')) {
    if (!isCall(node['value'])) continue;
    if (node._ === 'Assign') asList(node['targets']).forEach(bind);
    else bind(node['target']);
  }
  for (const item of nodesOfType(scope, 'withitem'))
    if (isCall(item['context_expr'])) bind(item['optional_vars']);
  return names;
}

/** `r.json()` on a name the response is bound to, or on the call itself (`requests.get(…).json()`). */
function isAnswerJson(
  node: PyValue | undefined,
  answers: ReadonlySet<string>,
  call: PyNode,
): boolean {
  if (!isPyNode(node) || node._ !== 'Call') return false;
  const func = node['func'];
  if (!isPyNode(func) || func._ !== 'Attribute' || func['attr'] !== 'json') return false;
  const owner = func['value'];
  if (owner === call) return true;
  if (isPyNode(owner) && owner._ === 'Await' && owner['value'] === call) return true;
  return (
    isPyNode(owner) &&
    owner._ === 'Name' &&
    typeof owner['id'] === 'string' &&
    answers.has(owner['id'])
  );
}

/** Per status code the response is compared with (`r.status_code == 404`, `in (404, 409)`), the lines. */
function statusChecks(scope: PyNode, answers: ReadonlySet<string>): Record<string, number[]> {
  const found = new Map<string, number[]>();
  const isStatusOf = (node: PyValue | undefined) =>
    isPyNode(node) &&
    node._ === 'Attribute' &&
    typeof node['attr'] === 'string' &&
    STATUS_ATTRS.has(node['attr']) &&
    isPyNode(node['value']) &&
    node['value']._ === 'Name' &&
    typeof node['value']['id'] === 'string' &&
    answers.has(node['value']['id']);
  const codesOf = (node: PyValue | undefined): number[] => {
    const literal = constantOf(node);
    if (isStatus(literal)) return [literal];
    return isPyNode(node) && ['Tuple', 'List', 'Set'].includes(node._)
      ? asList(node['elts']).flatMap(codesOf)
      : [];
  };
  for (const compare of nodesOfType(scope, 'Compare')) {
    const operands = [compare['left'], ...asList(compare['comparators'])];
    const ops = asList(compare['ops']).filter(isPyNode);
    if (!ops.every((op) => COMPARED.has(op._)) || !operands.some(isStatusOf)) continue;
    for (const code of operands.filter((o) => !isStatusOf(o)).flatMap(codesOf))
      found.set(String(code), [
        ...new Set([...(found.get(String(code)) ?? []), compare.line ?? 1]),
      ]);
  }
  return Object.fromEntries([...found].sort(([a], [b]) => Number(a) - Number(b)));
}
