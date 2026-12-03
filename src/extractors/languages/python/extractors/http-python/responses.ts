import { qualified, type PyImport } from '../../imports.js';
import {
  constantOf,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { statusOf } from './statuses.js';

type Imports = ReadonlyMap<string, PyImport>;

/** A body as far as it can be read: its named fields, and what the items of a list are. */
interface Shape {
  fields: Map<string, Shape | undefined>;
  items?: Shape;
  /** The line each field is written on, when the key is a literal in the source. */
  at?: Map<string, number>;
}

const MAX_HOPS = 3;
const MAX_STEPS = 400;
/**
 * The JSON responses a handler builds: which keyword is the status (if any), which keyword holds
 * the body when it is not the first argument, and whether the keywords are the body's fields
 * (`jsonify(id=1, status="pending")`, where `status` is a field, not a status code).
 */
const JSON_RESPONSES: ReadonlyMap<
  string,
  { status?: string; body?: string; keywordsAreFields?: boolean }
> = new Map([
  ['flask.jsonify', { keywordsAreFields: true }],
  ['fastapi.responses.JSONResponse', { status: 'status_code', body: 'content' }],
  ['starlette.responses.JSONResponse', { status: 'status_code', body: 'content' }],
  ['fastapi.JSONResponse', { status: 'status_code', body: 'content' }],
  ['django.http.JsonResponse', { status: 'status', body: 'data' }],
  ['django.http.response.JsonResponse', { status: 'status', body: 'data' }],
  ['rest_framework.response.Response', { status: 'status', body: 'data' }],
  ['litestar.Response', { status: 'status_code', body: 'content' }],
  ['litestar.response.Response', { status: 'status_code', body: 'content' }],
  ['aiohttp.web.json_response', { status: 'status', body: 'data' }],
  ['sanic.json', { status: 'status', body: 'body' }],
  ['sanic.response.json', { status: 'status', body: 'body' }],
]);

const asList = (value: PyValue | undefined): PyValue[] => (Array.isArray(value) ? value : []);

function merge(a: Shape | undefined, b: Shape | undefined): Shape | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const fields = new Map(a.fields);
  for (const [name, field] of b.fields) {
    const mine = fields.get(name);
    fields.set(name, mine === undefined ? field : merge(mine, field));
  }
  const items = merge(a.items, b.items);
  const at = new Map([...(a.at ?? []), ...(b.at ?? [])]);
  return { fields, ...(items === undefined ? {} : { items }), ...(at.size > 0 ? { at } : {}) };
}

/** Every field of a shape as `lines[].unitPrice`, the way the JS side writes them. */
function flatten(shape: Shape, prefix = ''): string[] {
  const out: string[] = [];
  if (shape.items !== undefined) out.push(...flatten(shape.items, `${prefix}[]`));
  for (const [name, field] of shape.fields) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    out.push(path);
    if (field !== undefined) out.push(...flatten(field, path));
  }
  return out;
}

/** Every field of a shape with the line each is written on (0 when unknown), `lines[].sku` style. */
function flattenAt(shape: Shape, prefix = ''): [string, number][] {
  const out: [string, number][] = [];
  if (shape.items !== undefined) out.push(...flattenAt(shape.items, `${prefix}[]`));
  for (const [name, field] of shape.fields) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    out.push([path, shape.at?.get(name) ?? 0]);
    if (field !== undefined) out.push(...flattenAt(field, path));
  }
  return out;
}

/**
 * The fields of a body a caller builds (`json={...}`), with the lines they are written on: a
 * literal, a name assigned one, or a function of the file that returns one. `scope` is the
 * function (or module) the expression is in.
 */
export function builtFields(
  expr: PyValue | undefined,
  scope: PyNode,
  imports: Imports,
  functions: Functions,
): Map<string, number[]> {
  const shape = new Reader(imports, functions).shape(expr, scope);
  const out = new Map<string, number[]>();
  if (shape === undefined) return out;
  for (const [path, line] of flattenAt(shape))
    out.set(path, [...new Set([...(out.get(path) ?? []), ...(line > 0 ? [line] : [])])]);
  return out;
}

/** What the module-level functions of a file are, to follow a call into one. */
export type Functions = ReadonlyMap<string, PyNode>;

/**
 * The fields of the success responses a handler returns, read off the literals it builds:
 * `return {"a": 1}`, `jsonify(...)`, `JSONResponse(...)`, through the names the value was assigned
 * to and through the functions of the same file that build it (up to three calls away). A return
 * with a status of 400 or more, or one that cannot be read, adds nothing. A value from another file
 * is not followed.
 */
export function responseFieldsOf(fn: PyNode, imports: Imports, functions: Functions): string[] {
  const reader = new Reader(imports, functions);
  const shape = reader.returnsOf(fn, 0);
  return shape === undefined ? [] : [...new Set(flatten(shape))].sort();
}

class Reader {
  private steps = 0;

  constructor(
    private readonly imports: Imports,
    private readonly functions: Functions,
  ) {}

  shape(expr: PyValue | undefined, scope: PyNode): Shape | undefined {
    return this.shapeOf(expr, scope, 0);
  }

  returnsOf(fn: PyNode, hops: number): Shape | undefined {
    let found: Shape | undefined;
    for (const ret of nodesOfType(fn, 'Return')) {
      const value = ret['value'];
      if (!isPyNode(value)) continue;
      const shape = this.ofReturn(value, fn, hops);
      found = merge(found, shape);
    }
    return found;
  }

  /** `return body`, or `return body, status` / `return body, headers`. */
  private ofReturn(value: PyNode, fn: PyNode, hops: number): Shape | undefined {
    if (value._ === 'Tuple') {
      const [body, second] = asList(value['elts']);
      if (second !== undefined && isPyNode(second) && second._ !== 'Dict') {
        const code = statusOf(second);
        if (code === undefined || code >= 400) return undefined;
      }
      return this.shapeOf(body, fn, hops);
    }
    return this.shapeOf(value, fn, hops);
  }

  private shapeOf(node: PyValue | undefined, fn: PyNode, hops: number): Shape | undefined {
    if (!isPyNode(node) || (this.steps += 1) > MAX_STEPS) return undefined;
    switch (node._) {
      case 'Dict':
        return this.dict(node, fn, hops);
      case 'List':
      case 'Tuple':
      case 'Set':
        return this.list(asList(node['elts']), fn, hops);
      case 'ListComp':
      case 'GeneratorExp':
      case 'SetComp':
        return this.list([node['elt']], fn, hops);
      case 'Name':
        return this.named(node, fn, hops);
      case 'Call':
        return this.call(node, fn, hops);
      default:
        return undefined;
    }
  }

  private dict(node: PyNode, fn: PyNode, hops: number): Shape {
    const fields = new Map<string, Shape | undefined>();
    const at = new Map<string, number>();
    const keys = asList(node['keys']);
    const values = asList(node['values']);
    let spread: Shape | undefined;
    keys.forEach((key, i) => {
      if (key === null) {
        spread = merge(spread, this.shapeOf(values[i], fn, hops));
        return;
      }
      const name = constantOf(key);
      if (typeof name === 'string') {
        fields.set(name, this.shapeOf(values[i], fn, hops));
        at.set(name, isPyNode(key) ? (key.line ?? 0) : 0);
      }
    });
    return merge({ fields, at }, spread) ?? { fields, at };
  }

  private list(elements: (PyValue | undefined)[], fn: PyNode, hops: number): Shape {
    let items: Shape | undefined;
    for (const element of elements) items = merge(items, this.shapeOf(element, fn, hops));
    return { fields: new Map(), ...(items === undefined ? {} : { items }) };
  }

  /** A name: what it is assigned in the function, and the keys set on it (`data["k"] = v`). */
  private named(node: PyNode, fn: PyNode, hops: number): Shape | undefined {
    const name = node['id'];
    if (typeof name !== 'string') return undefined;
    let found: Shape | undefined;
    for (const assign of nodesOfType(fn, 'Assign', 'AnnAssign')) {
      const targets = assign._ === 'Assign' ? asList(assign['targets']) : [assign['target']];
      for (const target of targets) {
        if (isPyNode(target) && target._ === 'Name' && target['id'] === name)
          found = merge(found, this.shapeOf(assign['value'], fn, hops));
        if (
          isPyNode(target) &&
          target._ === 'Subscript' &&
          isPyNode(target['value']) &&
          target['value']._ === 'Name' &&
          target['value']['id'] === name
        ) {
          const slice =
            isPyNode(target['slice']) && target['slice']._ === 'Index'
              ? target['slice']['value']
              : target['slice'];
          const key = constantOf(slice);
          if (typeof key === 'string')
            found = merge(found, {
              fields: new Map([
                [key, assign._ === 'Assign' ? this.shapeOf(assign['value'], fn, hops) : undefined],
              ]),
            });
        }
      }
    }
    return found;
  }

  private call(node: PyNode, fn: PyNode, hops: number): Shape | undefined {
    const callee = qualified(node['func'], this.imports) ?? '';
    const func = node['func'];
    const plain = isPyNode(func) && func._ === 'Name' ? func['id'] : undefined;
    const keywords = asList(node['keywords']).filter(isPyNode);
    const responder = JSON_RESPONSES.get(callee);
    if (responder !== undefined) {
      const status =
        responder.status === undefined
          ? undefined
          : keywords.find((k) => k['arg'] === responder.status);
      const code = status === undefined ? undefined : statusOf(status['value']);
      if (status !== undefined && (code === undefined || code >= 400)) return undefined;
      const content =
        asList(node['args'])[0] ??
        (responder.body === undefined
          ? undefined
          : keywords.find((k) => k['arg'] === responder.body)?.['value']);
      if (content !== undefined) return this.shapeOf(content, fn, hops);
      return responder.keywordsAreFields === true
        ? this.keywordFields(keywords, fn, hops)
        : undefined;
    }
    if (plain === 'dict') return this.keywordFields(keywords, fn, hops);
    if (typeof plain === 'string' && hops < MAX_HOPS) {
      const target = this.functions.get(plain);
      if (target !== undefined && target !== fn) return this.returnsOf(target, hops + 1);
    }
    return undefined;
  }

  private keywordFields(keywords: PyNode[], fn: PyNode, hops: number): Shape | undefined {
    const fields = new Map<string, Shape | undefined>();
    for (const k of keywords)
      if (typeof k['arg'] === 'string') fields.set(k['arg'], this.shapeOf(k['value'], fn, hops));
    return fields.size === 0 ? undefined : { fields };
  }
}
