import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { lastName } from '../../call-args.js';
import { qualified, type PyImport } from '../../imports.js';
import { bodyReads } from './body.js';
import { responseFieldsOf, type Functions } from './responses.js';
import { statusOf } from './statuses.js';

/**
 * What a handler of Django and Django REST Framework, Starlette, Litestar, aiohttp or Sanic reads
 * and sends, as FastAPI's and Flask's are read: the status codes it sends with a literal, the
 * request headers it reads, the request body fields it reads, and the fields of the success
 * responses it sends. Each framework names them its own way:
 *
 * | | body | status | JSON response |
 * | --- | --- | --- | --- |
 * | Django, DRF | `request.data`, `request.POST`, `json.loads(request.body)` | `JsonResponse(status=)`, `Response(status=)`, `Http404`, `HttpResponseNotFound()`, DRF's `NotFound()` … | `JsonResponse(d)`, `Response(d)` |
 * | Starlette | `await request.json()`, `await request.form()` | `JSONResponse(status_code=)`, `HTTPException(n)` | `JSONResponse(d)` |
 * | Litestar | the `data` parameter | the decorator's `status_code` (201 for POST, 204 for DELETE), `NotFoundException()` … | what is returned, `Response(d)` |
 * | aiohttp | `await request.json()`, `await request.post()` | `json_response(status=)`, `web.HTTPNotFound()` … | `web.json_response(d)` |
 * | Sanic | `request.json`, `request.form` | `json(d, status=)`, `NotFound()` … | `json(d)` |
 *
 * Headers are read off `request.headers` everywhere, and Django's `request.META['HTTP_X_Y']` too.
 */
export type PythonFramework = 'django' | 'starlette' | 'litestar' | 'aiohttp' | 'sanic';

export interface HandlerFields {
  statuses: number[];
  headers: string[];
  bodyFields: string[];
  responseFields: string[];
}

type Imports = ReadonlyMap<string, PyImport>;

/** Responses whose status is a keyword (and their default when it is not given). */
const STATUS_KEYWORD: Readonly<Record<string, { keyword: string; fallback: number }>> = {
  'django.http.JsonResponse': { keyword: 'status', fallback: 200 },
  'django.http.HttpResponse': { keyword: 'status', fallback: 200 },
  'django.http.response.JsonResponse': { keyword: 'status', fallback: 200 },
  'rest_framework.response.Response': { keyword: 'status', fallback: 200 },
  'starlette.responses.JSONResponse': { keyword: 'status_code', fallback: 200 },
  'starlette.responses.Response': { keyword: 'status_code', fallback: 200 },
  'starlette.responses.PlainTextResponse': { keyword: 'status_code', fallback: 200 },
  'litestar.Response': { keyword: 'status_code', fallback: 200 },
  'litestar.response.Response': { keyword: 'status_code', fallback: 200 },
  'aiohttp.web.json_response': { keyword: 'status', fallback: 200 },
  'aiohttp.web.Response': { keyword: 'status', fallback: 200 },
  'sanic.json': { keyword: 'status', fallback: 200 },
  'sanic.text': { keyword: 'status', fallback: 200 },
  'sanic.empty': { keyword: 'status', fallback: 204 },
  'sanic.response.json': { keyword: 'status', fallback: 200 },
  'sanic.response.text': { keyword: 'status', fallback: 200 },
  'sanic.response.empty': { keyword: 'status', fallback: 204 },
};
/** Exceptions whose status is a keyword or the first argument. */
const RAISES_WITH_CODE = new Set([
  'starlette.exceptions.HTTPException',
  'litestar.exceptions.HTTPException',
  'sanic.exceptions.SanicException',
]);
/** Responses and exceptions that are one status by their name. */
const FIXED: Readonly<Record<string, number>> = {
  HttpResponseNotFound: 404,
  HttpResponseBadRequest: 400,
  HttpResponseForbidden: 403,
  HttpResponseNotAllowed: 405,
  HttpResponseGone: 410,
  HttpResponseServerError: 500,
  HttpResponseRedirect: 302,
  HttpResponsePermanentRedirect: 301,
  HttpResponseNotModified: 304,
  Http404: 404,
  get_object_or_404: 404,
  get_list_or_404: 404,
  // Django REST Framework
  NotFound: 404,
  ValidationError: 400,
  ParseError: 400,
  PermissionDenied: 403,
  NotAuthenticated: 401,
  AuthenticationFailed: 401,
  MethodNotAllowed: 405,
  Throttled: 429,
  // Litestar
  NotFoundException: 404,
  ValidationException: 400,
  NotAuthorizedException: 401,
  PermissionDeniedException: 403,
  ClientException: 400,
  InternalServerException: 500,
  // Sanic (NotFound and the rest share DRF's names)
  BadRequest: 400,
  Unauthorized: 401,
  Forbidden: 403,
  ServerError: 500,
};
/** The modules a name of `FIXED` counts from, so a project's own `NotFound` is not taken for one. */
const FIXED_FROM = /^(?:django|rest_framework|litestar|sanic)\./;
/** aiohttp's `web.HTTPNotFound` and the rest carry the reason, and the class is the code. */
const AIOHTTP: Readonly<Record<string, number>> = {
  HTTPOk: 200,
  HTTPCreated: 201,
  HTTPAccepted: 202,
  HTTPNoContent: 204,
  HTTPFound: 302,
  HTTPSeeOther: 303,
  HTTPBadRequest: 400,
  HTTPUnauthorized: 401,
  HTTPForbidden: 403,
  HTTPNotFound: 404,
  HTTPMethodNotAllowed: 405,
  HTTPConflict: 409,
  HTTPGone: 410,
  HTTPUnprocessableEntity: 422,
  HTTPTooManyRequests: 429,
  HTTPInternalServerError: 500,
  HTTPServiceUnavailable: 503,
};

const asList = (v: PyValue | undefined): PyValue[] => (Array.isArray(v) ? v : []);
const keywordOf = (call: PyNode, name: string): PyValue | undefined => {
  const found = asList(call['keywords']).find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
};
const attr = (node: PyValue | undefined, name: string): PyNode | undefined =>
  isPyNode(node) && node._ === 'Attribute' && node['attr'] === name ? node : undefined;

export function readHandlerFields(options: {
  fn: PyNode;
  framework: PythonFramework;
  /** Which expressions are the request: the handler's parameter, or `self.request`. */
  isRequest: (node: PyValue | undefined) => boolean;
  imports: Imports;
  functions: Functions;
  /** The status the route sends by default (Litestar's decorator: 201 for POST, 204 for DELETE). */
  defaultStatus?: number;
}): HandlerFields {
  const { fn, framework, isRequest, imports, functions } = options;
  const q = (node: PyValue | undefined) => qualified(node, imports) ?? '';
  const onRequest = (node: PyValue | undefined, name: string) =>
    isRequest(attr(node, name)?.['value']);

  // The body, by framework.
  const parameterNamed = (name: string) =>
    asList(isPyNode(fn['args']) ? fn['args']['args'] : undefined).some(
      (a) => isPyNode(a) && a['arg'] === name,
    );
  const litestarData = framework === 'litestar' && parameterNamed('data');
  const isBody = (node: PyValue | undefined): boolean => {
    if (!isPyNode(node)) return false;
    if (framework === 'django')
      return (
        onRequest(node, 'data') ||
        onRequest(node, 'POST') ||
        (node._ === 'Call' &&
          lastName(node['func']) === 'loads' &&
          onRequest(asList(node['args'])[0], 'body'))
      );
    if (framework === 'litestar') return litestarData && node._ === 'Name' && node['id'] === 'data';
    if (framework === 'sanic') return onRequest(node, 'json') || onRequest(node, 'form');
    // Starlette and aiohttp: `await request.json()`, `request.form()` / `request.post()`.
    if (node._ !== 'Call') return false;
    const func = node['func'];
    return ['json', 'form', 'post'].some((m) => isRequest(attr(func, m)?.['value']));
  };
  const bodyFields = bodyReads(fn, isBody);

  // Headers: `request.headers["x"]`, `.get("x")`, and Django's `request.META["HTTP_X_Y"]`.
  const headers = new Set<string>();
  const keyOf = (node: PyNode): string | undefined => {
    const slice =
      isPyNode(node['slice']) && node['slice']._ === 'Index'
        ? node['slice']['value']
        : node['slice'];
    const key = constantOf(slice);
    return typeof key === 'string' ? key : undefined;
  };
  const metaHeader = (key: string) =>
    key.startsWith('HTTP_') ? key.slice(5).toLowerCase().replaceAll('_', '-') : undefined;
  for (const node of nodesOfType(fn, 'Subscript')) {
    const key = keyOf(node);
    if (key === undefined) continue;
    if (onRequest(node['value'], 'headers')) headers.add(key.toLowerCase());
    if (framework === 'django' && onRequest(node['value'], 'META')) {
      const h = metaHeader(key);
      if (h !== undefined) headers.add(h);
    }
  }
  for (const call of nodesOfType(fn, 'Call')) {
    const func = call['func'];
    const key = constantOf(asList(call['args'])[0]);
    if (
      typeof key !== 'string' ||
      !isPyNode(func) ||
      func._ !== 'Attribute' ||
      func['attr'] !== 'get'
    )
      continue;
    if (onRequest(func['value'], 'headers')) headers.add(key.toLowerCase());
    if (framework === 'django' && onRequest(func['value'], 'META')) {
      const h = metaHeader(key);
      if (h !== undefined) headers.add(h);
    }
  }

  // Statuses: responses with a status, exceptions, and the route's default for what it returns.
  const statuses = new Set<number>();
  let answers = false;
  for (const call of nodesOfType(fn, 'Call')) {
    const name = q(call['func']);
    const keyed = STATUS_KEYWORD[name];
    if (keyed !== undefined) {
      const given = keywordOf(call, keyed.keyword);
      const code = given === undefined ? keyed.fallback : statusOf(given);
      if (code !== undefined) statuses.add(code);
      continue;
    }
    if (RAISES_WITH_CODE.has(name)) {
      const code = statusOf(keywordOf(call, 'status_code') ?? asList(call['args'])[0]);
      if (code !== undefined) statuses.add(code);
      continue;
    }
    const last = lastName(call['func']) ?? '';
    if (FIXED[last] !== undefined && FIXED_FROM.test(name)) statuses.add(FIXED[last] ?? 500);
    if (framework === 'aiohttp' && AIOHTTP[last] !== undefined && name.startsWith('aiohttp.'))
      statuses.add(AIOHTTP[last] ?? 500);
  }
  // `raise Http404` written without a call.
  for (const raise of nodesOfType(fn, 'Raise')) {
    const exc = raise['exc'];
    if (!isPyNode(exc) || exc._ === 'Call') continue;
    const last = lastName(exc) ?? '';
    if (FIXED[last] !== undefined && FIXED_FROM.test(q(exc))) statuses.add(FIXED[last] ?? 500);
  }
  // A handler that returns something answers with the route's default status.
  for (const ret of nodesOfType(fn, 'Return'))
    if (ret['value'] !== null && ret['value'] !== undefined) answers = true;
  if (options.defaultStatus !== undefined && answers) statuses.add(options.defaultStatus);

  return {
    statuses: [...statuses].sort((a, b) => a - b),
    headers: [...headers].sort(),
    bodyFields,
    responseFields: responseFieldsOf(fn, imports, functions),
  };
}
