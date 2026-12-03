import { qualified, type PyImport } from '../../imports.js';
import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';

/** What the status codes of a route are read from, per framework. */
const RAISES = new Set([
  'fastapi.HTTPException',
  'starlette.exceptions.HTTPException',
  'fastapi.exceptions.HTTPException',
]);
const RESPONSES = new Set([
  'fastapi.Response',
  'fastapi.responses.Response',
  'fastapi.responses.JSONResponse',
  'fastapi.responses.PlainTextResponse',
  'fastapi.responses.HTMLResponse',
  'fastapi.responses.RedirectResponse',
  'fastapi.responses.ORJSONResponse',
  'starlette.responses.Response',
  'starlette.responses.JSONResponse',
  'starlette.responses.PlainTextResponse',
  'starlette.responses.HTMLResponse',
  'starlette.responses.RedirectResponse',
]);
const FLASK_RESPONSES = new Set(['flask.Response', 'flask.make_response']);
const ABORTS = new Set(['flask.abort', 'flask.helpers.abort', 'werkzeug.exceptions.abort']);

/** `100` to `599`: anything else is not a status code a route sends. */
const isStatus = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599;

/**
 * A status code written as a number, or as a named constant of `fastapi.status` or
 * `starlette.status` (`HTTP_201_CREATED`), which carries the code in its name.
 */
export function statusOf(node: PyValue | undefined): number | undefined {
  const literal = constantOf(node);
  if (isStatus(literal)) return literal;
  if (!isPyNode(node)) return undefined;
  const name = node._ === 'Attribute' ? node['attr'] : node._ === 'Name' ? node['id'] : undefined;
  const match = typeof name === 'string' ? /^HTTP_(\d{3})_/.exec(name) : null;
  const code = match === null ? undefined : Number(match[1]);
  return isStatus(code) ? code : undefined;
}

function argument(call: PyNode, index: number, keyword: string): PyValue | undefined {
  const args = Array.isArray(call['args']) ? call['args'] : [];
  if (args[index] !== undefined) return args[index];
  const keywords = Array.isArray(call['keywords']) ? call['keywords'] : [];
  const found = keywords.find((k) => isPyNode(k) && k['arg'] === keyword);
  return isPyNode(found) ? found['value'] : undefined;
}

/** The keys of a `responses={404: …, "409": …}` dict: the codes the route documents. */
function documented(decorator: PyNode): number[] {
  const keywords = Array.isArray(decorator['keywords']) ? decorator['keywords'] : [];
  const found = keywords.find((k) => isPyNode(k) && k['arg'] === 'responses');
  const dict = isPyNode(found) ? found['value'] : undefined;
  if (!isPyNode(dict) || dict._ !== 'Dict' || !Array.isArray(dict['keys'])) return [];
  return dict['keys'].flatMap((key) => {
    const literal = constantOf(key);
    const code = typeof literal === 'string' ? Number(literal) : (statusOf(key) ?? literal);
    return isStatus(code) ? [code] : [];
  });
}

/**
 * The status codes a FastAPI route sends: the one it declares (`status_code=`, 200 by default),
 * the ones it documents in `responses=`, and the ones its handler sends with a literal
 * (`raise HTTPException(404)`, `JSONResponse(…, status_code=409)`). A code held in a variable is
 * not read. Handlers it calls are not followed.
 */
export function fastapiStatuses(
  decorator: PyNode,
  fn: PyNode,
  imports: ReadonlyMap<string, PyImport>,
): number[] {
  const codes = new Set<number>();
  const keywords = Array.isArray(decorator['keywords']) ? decorator['keywords'] : [];
  const declared = keywords.find((k) => isPyNode(k) && k['arg'] === 'status_code');
  codes.add((isPyNode(declared) ? statusOf(declared['value']) : undefined) ?? 200);
  for (const code of documented(decorator)) codes.add(code);
  for (const call of nodesOfType(fn, 'Call')) {
    const callee = qualified(call['func'], imports) ?? '';
    const code = RAISES.has(callee)
      ? statusOf(argument(call, 0, 'status_code'))
      : RESPONSES.has(callee)
        ? statusOf(argument(call, 99, 'status_code'))
        : undefined;
    if (code !== undefined) codes.add(code);
  }
  return [...codes].sort((a, b) => a - b);
}

/**
 * The status codes a Flask view sends: `return body, 201`, `abort(404)` and
 * `make_response(body, 204)`. A return with no code is a 200. A code held in a variable is not read.
 */
export function flaskStatuses(fn: PyNode, imports: ReadonlyMap<string, PyImport>): number[] {
  const codes = new Set<number>();
  for (const ret of nodesOfType(fn, 'Return')) {
    const value = ret['value'];
    if (!isPyNode(value)) continue;
    const tuple = value._ === 'Tuple' && Array.isArray(value['elts']) ? value['elts'] : undefined;
    const second = tuple?.[1];
    if (second === undefined) {
      codes.add(200);
      continue;
    }
    // `(body, headers)` is a 200; `(body, 201)` is read; `(body, code)` with an unknown code says nothing.
    const coded = statusOf(second);
    if (coded !== undefined) codes.add(coded);
    else if (isPyNode(second) && (second._ === 'Dict' || second._ === 'List')) codes.add(200);
  }
  for (const call of nodesOfType(fn, 'Call')) {
    const callee = qualified(call['func'], imports) ?? '';
    const code = ABORTS.has(callee)
      ? statusOf(argument(call, 0, 'code'))
      : FLASK_RESPONSES.has(callee)
        ? statusOf(argument(call, 1, 'status'))
        : undefined;
    if (code !== undefined) codes.add(code);
  }
  return [...codes].sort((a, b) => a - b);
}
