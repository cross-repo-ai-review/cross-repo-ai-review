import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { lastName, positional, stringOf } from '../../call-args.js';

/**
 * What a Python subscriber reads of a message it decodes with `json.loads(…)`: `data["id"]`,
 * `data.get("id")`, and what is read through a name made from them (`for line in data["lines"]`,
 * `address = data["address"]`). A path is `lines[].sku`, with the line where it is read. What is
 * decoded is the message by the library's way of handing it over (`isMessage`):
 * - Kafka (kafka-python, confluent-kafka, aiokafka): `msg.value`, `msg.value()`;
 * - pika: the `body` parameter of the `on_message_callback`, and aio-pika's `message.body`;
 * - Redis pub/sub: `message["data"]` of what `listen()` or `get_message()` gives.
 */
export interface PyRead {
  path: string;
  line: number;
}

const join = (base: string, name: string) => (base === '' ? name : `${base}.${name}`);
const named = (node: PyValue | undefined): string | undefined =>
  isPyNode(node) && node._ === 'Name' && typeof node['id'] === 'string' ? node['id'] : undefined;

/** `x.value` and `x.value()`: the bytes a Kafka client hands over. */
export function isKafkaValue(node: PyValue | undefined): boolean {
  if (!isPyNode(node)) return false;
  if (node._ === 'Call') return isKafkaValue(node['func']);
  return node._ === 'Attribute' && node['attr'] === 'value';
}

/** pika's `body` parameter (by the names given), and aio-pika's `message.body`. */
export function isAmqpBody(bodies: ReadonlySet<string>) {
  return (node: PyValue | undefined): boolean =>
    isPyNode(node) &&
    ((node._ === 'Name' && typeof node['id'] === 'string' && bodies.has(node['id'])) ||
      (node._ === 'Attribute' && node['attr'] === 'body'));
}

/** `message["data"]` and `message.get("data")`: what a Redis pub/sub message carries. */
export function isRedisData(node: PyValue | undefined): boolean {
  if (!isPyNode(node)) return false;
  if (node._ === 'Subscript') return stringOf(sliceOf(node)) === 'data';
  return (
    node._ === 'Call' &&
    isPyNode(node['func']) &&
    node['func']._ === 'Attribute' &&
    node['func']['attr'] === 'get' &&
    stringOf(positional(node)[0]) === 'data'
  );
}

function holds(node: PyValue | undefined, isMessage: (n: PyValue | undefined) => boolean): boolean {
  if (!isPyNode(node)) return false;
  if (isMessage(node)) return true;
  return Object.values(node).some((v) =>
    Array.isArray(v) ? v.some((x) => holds(x, isMessage)) : holds(v, isMessage),
  );
}

/**
 * The names of the `body` parameter of the functions given to pika's `basic_consume` as
 * `on_message_callback` (the fourth: `channel, method, properties, body`).
 */
export function pikaBodies(tree: PyNode): Set<string> {
  const callbacks = new Set<string>();
  for (const call of nodesOfType(tree, 'Call')) {
    const func = call['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || func['attr'] !== 'basic_consume') continue;
    const kw = (Array.isArray(call['keywords']) ? call['keywords'] : []).find(
      (k) => isPyNode(k) && k['arg'] === 'on_message_callback',
    );
    const given = isPyNode(kw) ? kw['value'] : positional(call)[1];
    const name = isPyNode(given) && given._ === 'Attribute' ? given['attr'] : named(given);
    if (typeof name === 'string') callbacks.add(name);
  }
  const out = new Set<string>();
  for (const fn of nodesOfType(tree, 'FunctionDef', 'AsyncFunctionDef')) {
    if (typeof fn['name'] !== 'string' || !callbacks.has(fn['name'])) continue;
    const params =
      isPyNode(fn['args']) && Array.isArray(fn['args']['args']) ? fn['args']['args'] : [];
    // A method has `self` first.
    const body = params.at(-1);
    if (params.length >= 4 && isPyNode(body) && typeof body['arg'] === 'string')
      out.add(body['arg']);
  }
  return out;
}

export function messagePayloadReads(
  tree: PyNode,
  isMessage: (node: PyValue | undefined) => boolean,
): PyRead[] {
  // Names that hold the decoded message.
  const paths = new Map<string, string>();
  for (const assign of nodesOfType(tree, 'Assign')) {
    const [target] = Array.isArray(assign['targets']) ? assign['targets'] : [];
    const value = assign['value'];
    const name = named(target);
    if (
      name !== undefined &&
      isPyNode(value) &&
      value._ === 'Call' &&
      lastName(value['func']) === 'loads' &&
      holds(positional(value)[0], isMessage)
    )
      paths.set(name, '');
  }
  if (paths.size === 0) return [];

  /** Where in the message an expression is, when it is the message or a part of it. */
  const pathOf = (node: PyValue | undefined): string | undefined => {
    if (!isPyNode(node)) return undefined;
    if (node._ === 'Name')
      return typeof node['id'] === 'string' ? paths.get(node['id']) : undefined;
    if (node._ === 'Subscript') {
      const base = pathOf(node['value']);
      const key = stringOf(sliceOf(node));
      return base === undefined || key === undefined ? undefined : join(base, key);
    }
    if (
      node._ === 'Call' &&
      isPyNode(node['func']) &&
      node['func']._ === 'Attribute' &&
      node['func']['attr'] === 'get'
    ) {
      const base = pathOf(node['func']['value']);
      const key = stringOf(positional(node)[0]);
      return base === undefined || key === undefined ? undefined : join(base, key);
    }
    return undefined;
  };

  // Names made from a part of the message: `address = data["address"]`, `for line in data["lines"]`.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const assign of nodesOfType(tree, 'Assign')) {
      const [target] = Array.isArray(assign['targets']) ? assign['targets'] : [];
      const name = named(target);
      const at = pathOf(assign['value']);
      if (name !== undefined && at !== undefined && !paths.has(name)) paths.set(name, at);
    }
    for (const loop of nodesOfType(tree, 'For', 'AsyncFor')) {
      const name = named(loop['target']);
      const at = pathOf(loop['iter']);
      if (name !== undefined && at !== undefined && !paths.has(name)) paths.set(name, `${at}[]`);
    }
  }

  const found = new Map<string, number>();
  for (const node of nodesOfType(tree, 'Subscript', 'Call')) {
    const at = pathOf(node);
    if (at === undefined || at === '') continue;
    const line = node.line ?? 1;
    found.set(`${at}\u0000${String(line)}`, line);
  }
  return [...found].map(([key, line]) => ({ path: key.split('\u0000')[0] ?? '', line }));
}

/** The index of a subscript: Python 3.9 and later put it in `slice`, 3.8 wraps it in `Index`. */
function sliceOf(node: PyNode): PyValue | undefined {
  const slice = node['slice'];
  return isPyNode(slice) && slice._ === 'Index' ? slice['value'] : slice;
}
