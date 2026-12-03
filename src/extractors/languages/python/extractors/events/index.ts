import type { Confidence } from '../../../../contracts/contract.js';
import { EventCollector, lastSegment, type EventFamily } from '../../../../contracts/events.js';
import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { hasLiteral } from '../../../../contracts/url-template.js';
import { keyword, lastName, positional, stringOf } from '../../call-args.js';
import { collectImports, type PyImport } from '../../imports.js';
import type { PythonSession } from '../../session.js';
import { collectConstants, urlOf } from '../http-client/url.js';
import { importRoots, moduleName } from '../python-modules/roots.js';
import {
  isAmqpBody,
  isKafkaValue,
  isRedisData,
  messagePayloadReads,
  pikaBodies,
} from './payload-reads.js';

const MAX_PER_FILE = 500;
const MODULE_FAMILIES: Readonly<Record<string, EventFamily[]>> = {
  kafka: ['kafka'],
  confluent_kafka: ['kafka'],
  aiokafka: ['kafka'],
  pika: ['amqp'],
  aio_pika: ['amqp'],
  boto3: ['sns', 'sqs'],
  celery: ['celery'],
  redis: ['redis'],
  nats: ['nats'],
};

/**
 * `events`, Python: the topics, queues and channels a package sends to and receives from
 * (kafka-python, confluent-kafka, aiokafka, pika, boto3 SNS and SQS, redis, nats-py) and Celery
 * tasks. A file is read for the libraries it imports. Producers are exposed as `event` contracts
 * `family:name`, with payload fields when the message is a dict literal (also inside `json.dumps`),
 * and subscribers are uses of the same. A Celery task is exposed under its name (`name=` or
 * `<dotted module>.<function>`), and `send_task('name')` and `fn.delay(...)` on a task imported
 * from another project are uses of it.
 */
export const pythonEvents = defineExtractor<PythonSession>({
  name: 'events',
  version: '1.2.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'broker-clients', range: '*', dialect: 'broker-clients' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const events = new EventCollector('broker-clients');
    const roots = importRoots(input.package.path, session.sources.files);
    const files = [...input.files].filter((f) => f.endsWith('.py')).sort();
    const own = new Set(files.flatMap((f) => moduleName(f, roots)?.split('.').slice(0, 1) ?? []));
    for (const file of files) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      const imports = collectImports(tree);
      const families = new Set(
        [...imports.values()].flatMap((i) => MODULE_FAMILIES[i.module.split('.')[0] ?? ''] ?? []),
      );
      if (families.size === 0) continue;
      const source = ((await session.sources.text(file)) ?? '').split('\n');
      readFile(tree, file, moduleName(file, roots), families, imports, own, source, events);
    }
    return { exposes: events.exposes(), consumes: events.consumes(), problems: [] };
  },
});

function readFile(
  tree: PyNode,
  file: string,
  module: string | undefined,
  families: ReadonlySet<EventFamily>,
  imports: ReadonlyMap<string, PyImport>,
  own: ReadonlySet<string>,
  source: readonly string[],
  events: EventCollector,
): void {
  const constants = collectConstants(tree, imports);
  const where = (node: PyNode) => ({
    path: file,
    line: node.line ?? 1,
    snippet: (source[(node.line ?? 1) - 1] ?? '').trim(),
  });
  const nameOf = (
    node: PyValue | undefined,
  ): { name: string; confidence: Confidence } | undefined => {
    const t = node === undefined ? undefined : urlOf(node, constants, imports);
    return t === undefined || !(hasLiteral(t) || /^\{env:\w+\}$/.test(t.text))
      ? undefined
      : { name: t.text, confidence: t.anchored ? 'high' : 'possible' };
  };
  const send = (
    family: EventFamily,
    node: PyNode,
    name: ReturnType<typeof nameOf>,
    payload: string[] = [],
  ) => {
    if (name !== undefined)
      events.produce(family, name.name, where(node), { payload, confidence: name.confidence });
  };
  // The topics, queues and channels received from, by family, to give the reads of the file to.
  const received = new Map<EventFamily, Set<string>>();
  const receive = (family: EventFamily, node: PyNode, name: ReturnType<typeof nameOf>) => {
    if (name === undefined) return;
    received.set(family, (received.get(family) ?? new Set()).add(name.name));
    events.consume(family, name.name, where(node), name.confidence);
  };
  const lastOf = (n: ReturnType<typeof nameOf>) =>
    n === undefined || /^\{env:\w+\}$/.test(n.name) ? n : { ...n, name: lastSegment(n.name) };

  if (families.has('celery') && module !== undefined) readTasks(tree, module, where, events);

  let seen = 0;
  for (const call of nodesOfType(tree, 'Call')) {
    if (++seen > MAX_PER_FILE) break;
    const func = call['func'];
    const args = positional(call);
    const kw = (name: string) => keyword(call, name);
    if (isPyNode(func) && func._ === 'Name') {
      const cls = typeof func['id'] === 'string' ? func['id'] : '';
      if (families.has('kafka') && /Consumer$/.test(cls))
        for (const a of args) receive('kafka', call, nameOf(a));
      continue;
    }
    if (!isPyNode(func) || func._ !== 'Attribute' || typeof func['attr'] !== 'string') continue;
    const method = func['attr'];
    if (families.has('kafka')) {
      if (method === 'send' || method === 'send_and_wait' || method === 'produce')
        send('kafka', call, nameOf(args[0] ?? kw('topic')), fieldsOf(kw('value') ?? args[1]));
      // Kafka's `subscribe` takes a list of topics; Redis and NATS take names, so a list says Kafka.
      else if (method === 'subscribe' && (kw('topics') !== undefined || isList(args[0])))
        for (const t of listOf(args[0] ?? kw('topics'))) receive('kafka', call, nameOf(t));
    }
    if (families.has('amqp')) {
      if (method === 'basic_publish') {
        const exchange = nameOf(kw('exchange') ?? args[0]);
        send(
          'amqp',
          call,
          exchange ?? nameOf(kw('routing_key') ?? args[1]),
          fieldsOf(kw('body') ?? args[2]),
        );
      } else if (method === 'basic_consume') receive('amqp', call, nameOf(kw('queue') ?? args[0]));
    }
    if (families.has('sns') && method === 'publish' && kw('TopicArn') !== undefined)
      send('sns', call, lastOf(nameOf(kw('TopicArn'))), fieldsOf(kw('Message')));
    if (families.has('sqs')) {
      if (method === 'send_message' && kw('QueueUrl') !== undefined)
        send('sqs', call, lastOf(nameOf(kw('QueueUrl'))), fieldsOf(kw('MessageBody')));
      else if (method === 'receive_message' && kw('QueueUrl') !== undefined)
        receive('sqs', call, lastOf(nameOf(kw('QueueUrl'))));
    }
    if (families.has('redis')) {
      if (method === 'publish' && !families.has('nats'))
        send('redis', call, nameOf(args[0] ?? kw('channel')), fieldsOf(args[1] ?? kw('message')));
      else if (method === 'subscribe' || method === 'psubscribe')
        for (const a of args) receive('redis', call, nameOf(a));
    }
    if (families.has('nats')) {
      if (method === 'publish')
        send('nats', call, nameOf(args[0] ?? kw('subject')), fieldsOf(args[1] ?? kw('payload')));
      else if (method === 'subscribe') receive('nats', call, nameOf(args[0] ?? kw('subject')));
    }
    if (families.has('celery')) readCelerySend(call, method, func, imports, own, nameOf, receive);
  }

  // What the code reads of the decoded message goes with the topic, queue or channel, when the
  // file receives from just one of that family.
  const readers: [EventFamily, (n: PyValue | undefined) => boolean][] = [
    ['kafka', isKafkaValue],
    ['amqp', isAmqpBody(pikaBodies(tree))],
    ['redis', isRedisData],
  ];
  for (const [family, isMessage] of readers) {
    const [topic, ...others] = [...(received.get(family) ?? [])];
    if (!families.has(family) || topic === undefined || others.length > 0) continue;
    const lines = new Map<string, number[]>();
    for (const r of messagePayloadReads(tree, isMessage))
      lines.set(r.path, [...(lines.get(r.path) ?? []), r.line]);
    if (lines.size === 0) continue;
    const readsFields = Object.fromEntries(
      [...lines]
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([path, at]) => [path, [...new Set(at)].sort((x, y) => x - y)]),
    );
    const first = Math.min(...Object.values(readsFields).flat());
    events.consume(
      family,
      topic,
      { path: file, line: first, snippet: (source[first - 1] ?? '').trim() },
      'high',
      { readsFields },
    );
  }
}

/** `@app.task`, `@shared_task` and `@task(name='x')` on a function: the task a worker offers. */
function readTasks(
  tree: PyNode,
  module: string,
  where: (n: PyNode) => { path: string; line: number; snippet: string },
  events: EventCollector,
): void {
  for (const fn of nodesOfType(tree, 'FunctionDef', 'AsyncFunctionDef')) {
    const decorators = Array.isArray(fn['decorator_list']) ? fn['decorator_list'] : [];
    const task = decorators.find((d) => ['task', 'shared_task'].includes(lastName(d) ?? ''));
    if (task === undefined || typeof fn['name'] !== 'string') continue;
    const written =
      isPyNode(task) && task._ === 'Call' ? stringOf(keyword(task, 'name')) : undefined;
    events.produce('celery', written ?? `${module}.${fn['name']}`, where(fn), {
      confidence: written === undefined ? 'possible' : 'high',
    });
  }
}

/** `app.send_task('x')`, and `fn.delay(...)` where `fn` is a task imported from another project. */
function readCelerySend(
  call: PyNode,
  method: string,
  func: PyNode,
  imports: ReadonlyMap<string, PyImport>,
  own: ReadonlySet<string>,
  nameOf: (n: PyValue | undefined) => { name: string; confidence: Confidence } | undefined,
  receive: (family: EventFamily, node: PyNode, name: ReturnType<typeof nameOf>) => void,
): void {
  if (method === 'send_task') {
    receive('celery', call, nameOf(positional(call)[0] ?? keyword(call, 'name')));
    return;
  }
  if (
    !['delay', 'apply_async', 's', 'si', 'signature'].includes(method) ||
    !isPyNode(func['value'])
  )
    return;
  const target = func['value'];
  const local = target._ === 'Name' && typeof target['id'] === 'string' ? target['id'] : undefined;
  const imported = local === undefined ? undefined : imports.get(local);
  if (
    imported?.name === undefined ||
    imported.level > 0 ||
    own.has(imported.module.split('.')[0] ?? '')
  )
    return;
  receive('celery', call, { name: `${imported.module}.${imported.name}`, confidence: 'high' });
}

const isList = (node: PyValue | undefined): boolean =>
  isPyNode(node) && (node._ === 'List' || node._ === 'Tuple');
const listOf = (node: PyValue | undefined): PyValue[] =>
  isPyNode(node) && (node._ === 'List' || node._ === 'Tuple') && Array.isArray(node['elts'])
    ? node['elts']
    : node === undefined
      ? []
      : [node];

/** Keys of a dict literal, or of the dict inside `json.dumps(…)`. */
function fieldsOf(node: PyValue | undefined): string[] {
  if (!isPyNode(node)) return [];
  if (node._ === 'Call' && lastName(node['func']) === 'dumps') return fieldsOf(positional(node)[0]);
  if (node._ !== 'Dict' || !Array.isArray(node['keys'])) return [];
  return node['keys'].flatMap((k) => stringOf(k) ?? []);
}
