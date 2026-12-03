import ts from 'typescript';
import type { Confidence } from '../../../../contracts/contract.js';
import { EventCollector, lastSegment, type EventFamily } from '../../../../contracts/events.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { hasLiteral } from '../../../../contracts/url-template.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { collectConstants, urlOf } from '../http-client/url.js';
import { World } from '../shapes/world.js';
import {
  enclosing,
  handlerOf,
  linesByFile,
  payloadReads,
  type Decoding,
  type MessageAt,
} from './payload-reads.js';

const MAX_PER_FILE = 500;

/** Which broker libraries a file imports, so only their call shapes are looked for. */
const LIBRARIES: readonly { family: EventFamily[]; module: RegExp }[] = [
  { family: ['kafka'], module: /['"]kafkajs['"]/ },
  { family: ['amqp'], module: /['"]amqplib(?:\/[^'"]*)?['"]|['"]amqp-connection-manager['"]/ },
  { family: ['bullmq'], module: /['"]bullmq['"]/ },
  { family: ['sns'], module: /['"]@aws-sdk\/client-sns['"]/ },
  { family: ['sqs'], module: /['"]@aws-sdk\/client-sqs['"]|['"]sqs-consumer['"]/ },
  { family: ['eventbridge'], module: /['"]@aws-sdk\/client-eventbridge['"]/ },
  { family: ['pubsub'], module: /['"]@google-cloud\/pubsub['"]/ },
  { family: ['nats'], module: /['"]nats['"]/ },
  { family: ['redis'], module: /['"](?:ioredis|redis)['"]/ },
];

/**
 * `events`, JavaScript and TypeScript: the topics, queues and channels a package sends to and
 * receives from, for kafkajs, amqplib, BullMQ, AWS SNS, SQS and EventBridge, Google Pub/Sub (topics
 * published to), NATS and Redis pub/sub. A file is read for the libraries it imports. Producers are
 * exposed as `event` contracts `family:name` with the payload fields when the message is an object
 * literal (also inside `JSON.stringify`), subscribers are uses of the same. A name that is an
 * environment variable is `{env:NAME}`, one with an unknown start is `possible`, and one that is
 * only a variable is skipped.
 */
export const jsEvents = defineExtractor<JsSession>({
  name: 'events',
  version: '1.4.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'broker-clients', range: '*', dialect: 'broker-clients' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const events = new EventCollector('broker-clients');
    const files = [...input.files].filter(isJsFile).sort();
    const sources = new Map<string, ts.SourceFile>();
    for (const file of files) {
      if (signal.aborted) break;
      const parsed = await session.sources.get(file);
      if (parsed !== undefined) sources.set(file, parsed.sourceFile);
    }
    const world = new World(sources, session.resolver);
    for (const [file, sf] of sources) {
      if (signal.aborted) break;
      const families = new Set(
        LIBRARIES.filter((l) => l.module.test(sf.text)).flatMap((l) => l.family),
      );
      if (families.size === 0) continue;
      readFile(sf, file, families, events, world);
    }
    return { exposes: events.exposes(), consumes: events.consumes(), problems: [] };
  },
});

function readFile(
  sf: ts.SourceFile,
  file: string,
  families: ReadonlySet<EventFamily>,
  events: EventCollector,
  world: World,
): void {
  const constants = collectConstants(sf);
  let seen = 0;
  const queues = new Map<string, string>();
  const where = (node: ts.Node) => ({
    path: file,
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    snippet: node.getText(sf).split('\n')[0] ?? '',
  });
  const nameOf = (
    node: ts.Expression | undefined,
  ): { name: string; confidence: Confidence } | undefined => {
    if (node === undefined) return undefined;
    const t = urlOf(node, constants);
    return t === undefined || !(hasLiteral(t) || /^\{env:\w+\}$/.test(t.text))
      ? undefined
      : { name: t.text, confidence: t.anchored ? 'high' : 'possible' };
  };
  const send = (
    family: EventFamily,
    node: ts.Node,
    name: ReturnType<typeof nameOf>,
    payload: string[] = [],
  ) => {
    if (name !== undefined)
      events.produce(family, name.name, where(node), { payload, confidence: name.confidence });
  };
  // What the handler reads of the message goes with the use, in the file where each field is read.
  const receive = (
    family: EventFamily,
    node: ts.Node,
    name: ReturnType<typeof nameOf>,
    handler?: Handling,
  ) => {
    if (name === undefined) return;
    const found =
      handler === undefined
        ? undefined
        : handler.within !== undefined
          ? { fn: handler.within, file }
          : handlerOf(handler.arg, file, world);
    const reads =
      found === undefined || handler === undefined
        ? new Map<string, Record<string, number[]>>()
        : linesByFile(
            payloadReads(
              found,
              handler.message ?? { kind: 'param', at: handler.at ?? 0 },
              handler.decoding,
              world,
            ),
          );
    const here = where(node);
    events.consume(family, name.name, here, name.confidence, readsIn(reads.get(file)));
    for (const [other, lines] of reads) {
      if (other === file) continue;
      const first = Math.min(...Object.values(lines).flat());
      events.consume(
        family,
        name.name,
        { path: other, line: first },
        name.confidence,
        readsIn(lines),
      );
    }
  };
  // kafkajs and Redis name the topic apart from the handler: with one topic in the file, it is that one's.
  const topics = { kafka: new Set<string>(), redis: new Set<string>() };
  const later: { family: 'kafka' | 'redis'; node: ts.Node; handling: Handling }[] = [];

  // BullMQ queues are named where they are made; `queue.add(job, data)` is where the data is.
  const visitQueues = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      ts.isNewExpression(node.initializer) &&
      node.initializer.expression.getText(sf) === 'Queue' &&
      families.has('bullmq')
    ) {
      const n = nameOf(node.initializer.arguments?.[0]);
      if (n !== undefined) queues.set(node.name.text, n.name);
    }
    ts.forEachChild(node, visitQueues);
  };
  visitQueues(sf);

  const visit = (node: ts.Node): void => {
    if (seen >= MAX_PER_FILE) return;
    if (ts.isNewExpression(node)) {
      seen += 1;
      readNew(node, families, nameOf, send, receive);
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      seen += 1;
      readCall(node, node.expression.name.text, families, nameOf, send, receive, queues, {
        topics,
        later,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const { family, node, handling } of later) {
    const [only, ...rest] = [...topics[family]];
    if (only !== undefined && rest.length === 0)
      receive(family, node, { name: only, confidence: 'high' }, handling);
  }
}

const readsIn = (lines: Record<string, number[]> | undefined) =>
  lines === undefined ? undefined : { readsFields: lines };

type Name = { name: string; confidence: Confidence } | undefined;
type NameOf = (node: ts.Expression | undefined) => Name;
type Send = (family: EventFamily, node: ts.Node, name: Name, payload?: string[]) => void;
/**
 * The code that handles a message and how the message is decoded: a function given as the handler
 * (`arg`) whose parameter `at` is the message, or code written around the receive (`within`) where
 * `message` says what the message is.
 */
interface Handling {
  arg?: ts.Expression | undefined;
  at?: number;
  within?: ts.Node;
  message?: MessageAt;
  decoding: Decoding;
}
type Receive = (family: EventFamily, node: ts.Node, name: Name, handler?: Handling) => void;
interface Pending {
  topics: { kafka: Set<string>; redis: Set<string> };
  later: { family: 'kafka' | 'redis'; node: ts.Node; handling: Handling }[];
}

const objectOf = (node: ts.Node | undefined): ts.ObjectLiteralExpression | undefined =>
  node !== undefined && ts.isObjectLiteralExpression(node) ? node : undefined;

function prop(obj: ts.ObjectLiteralExpression | undefined, key: string): ts.Expression | undefined {
  for (const p of obj?.properties ?? []) {
    const k =
      p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : undefined;
    if (k !== key) continue;
    if (ts.isPropertyAssignment(p)) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p)) return p.name;
  }
  return undefined;
}

/** Keys of an object literal, or of the object literal inside `JSON.stringify(…)`. */
function fieldsOf(node: ts.Expression | undefined): string[] {
  if (node === undefined) return [];
  if (ts.isCallExpression(node) && node.expression.getText() === 'JSON.stringify')
    return fieldsOf(node.arguments[0]);
  const obj = objectOf(node);
  return (obj?.properties ?? []).flatMap((p) =>
    p.name !== undefined && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
      ? [p.name.text]
      : [],
  );
}

/** The first message's payload fields of a kafkajs `messages` array. */
function messageFields(messages: ts.Expression | undefined): string[] {
  if (messages === undefined || !ts.isArrayLiteralExpression(messages)) return [];
  return [...new Set(messages.elements.flatMap((m) => fieldsOf(prop(objectOf(m), 'value'))))];
}

const stringList = (node: ts.Expression | undefined): ts.Expression[] =>
  node !== undefined && ts.isArrayLiteralExpression(node)
    ? [...node.elements]
    : node === undefined
      ? []
      : [node];
// An ARN or queue URL names the queue by its last part; a bare `{env:NAME}` stays as it is.
const lastOf = (n: Name): Name =>
  n === undefined || /^\{env:\w+\}$/.test(n.name) ? n : { ...n, name: lastSegment(n.name) };

function readNew(
  node: ts.NewExpression,
  families: ReadonlySet<EventFamily>,
  nameOf: NameOf,
  send: Send,
  receive: Receive,
): void {
  const cls = node.expression.getText();
  const arg = node.arguments?.[0];
  const options = objectOf(arg);
  if (families.has('bullmq') && cls === 'Queue') send('bullmq', node, nameOf(arg));
  else if (families.has('bullmq') && cls === 'Worker')
    receive('bullmq', node, nameOf(arg), { arg: node.arguments?.[1], at: 0, decoding: 'job' });
  else if (families.has('sns') && (cls === 'PublishCommand' || cls === 'PublishBatchCommand'))
    send('sns', node, lastOf(nameOf(prop(options, 'TopicArn'))));
  else if (
    families.has('sqs') &&
    (cls === 'SendMessageCommand' || cls === 'SendMessageBatchCommand')
  )
    send(
      'sqs',
      node,
      lastOf(nameOf(prop(options, 'QueueUrl'))),
      fieldsOf(prop(options, 'MessageBody')),
    );
  else if (families.has('sqs') && cls === 'ReceiveMessageCommand')
    // The messages come back from `client.send(…)`; the code around reads `JSON.parse(m.Body)`.
    receive('sqs', node, lastOf(nameOf(prop(options, 'QueueUrl'))), {
      within: enclosing(node),
      message: { kind: 'property', name: 'Body' },
      decoding: 'json',
    });
  else if (families.has('sqs') && cls === 'Consumer')
    readSqsConsumer(node, options, nameOf, receive);
  else if (families.has('eventbridge') && cls === 'PutEventsCommand') {
    const entries = prop(options, 'Entries');
    for (const entry of stringList(entries)) {
      const detail = prop(objectOf(entry), 'DetailType');
      send('eventbridge', node, nameOf(detail), fieldsOf(prop(objectOf(entry), 'Detail')));
    }
  }
}

function readCall(
  call: ts.CallExpression,
  method: string,
  families: ReadonlySet<EventFamily>,
  nameOf: NameOf,
  send: Send,
  receive: Receive,
  queues: ReadonlyMap<string, string>,
  pending: Pending,
): void {
  const [a, b] = call.arguments;
  const options = objectOf(a);
  const receiver = (call.expression as ts.PropertyAccessExpression).expression;

  if (families.has('kafka')) {
    if (method === 'send' && options !== undefined && prop(options, 'topic') !== undefined)
      send('kafka', call, nameOf(prop(options, 'topic')), messageFields(prop(options, 'messages')));
    if (method === 'sendBatch' && options !== undefined)
      for (const tm of stringList(prop(options, 'topicMessages')))
        send(
          'kafka',
          call,
          nameOf(prop(objectOf(tm), 'topic')),
          messageFields(prop(objectOf(tm), 'messages')),
        );
    if (method === 'subscribe' && options !== undefined) {
      for (const t of stringList(prop(options, 'topics') ?? prop(options, 'topic'))) {
        const n = nameOf(t);
        if (n !== undefined) pending.topics.kafka.add(n.name);
        receive('kafka', call, n);
      }
    }
    if (method === 'run' && options !== undefined)
      pending.later.push({
        family: 'kafka',
        node: call,
        handling: { arg: prop(options, 'eachMessage'), at: 0, decoding: 'json' },
      });
  }
  // `channel.publish(exchange, routingKey, content)` has three arguments, `publish(subject, data)` two.
  const amqpPublish = families.has('amqp') && method === 'publish' && call.arguments.length >= 3;
  if (families.has('amqp')) {
    if (method === 'sendToQueue') send('amqp', call, nameOf(a));
    else if (amqpPublish) {
      // The exchange is the name, or the routing key when the default exchange (`''`) is used.
      send('amqp', call, nameOf(a) ?? nameOf(b));
    } else if (method === 'consume')
      receive('amqp', call, nameOf(a), { arg: b, at: 0, decoding: 'json' });
  }
  if (
    families.has('bullmq') &&
    method === 'add' &&
    ts.isIdentifier(receiver) &&
    queues.has(receiver.text)
  )
    send(
      'bullmq',
      call,
      { name: queues.get(receiver.text) ?? '', confidence: 'high' },
      fieldsOf(b),
    );
  if (
    families.has('pubsub') &&
    (method === 'publish' || method === 'publishMessage' || method === 'publishJSON') &&
    ts.isCallExpression(receiver) &&
    ts.isPropertyAccessExpression(receiver.expression) &&
    receiver.expression.name.text === 'topic'
  )
    send('pubsub', call, nameOf(receiver.arguments[0]), fieldsOf(a));
  if (
    families.has('sqs') &&
    method === 'create' &&
    ts.isIdentifier(receiver) &&
    receiver.text === 'Consumer'
  )
    readSqsConsumer(call, options, nameOf, receive);
  if (families.has('nats')) {
    if (method === 'publish' && !amqpPublish) send('nats', call, nameOf(a), fieldsOf(b));
    else if (method === 'subscribe') receive('nats', call, nameOf(a), natsHandling(call, b));
  }
  if (families.has('redis')) {
    if (method === 'publish' && !amqpPublish && !families.has('nats'))
      send('redis', call, nameOf(a), fieldsOf(b));
    else if (method === 'subscribe' || method === 'psubscribe')
      for (const c of call.arguments.filter(
        (x) => !ts.isArrowFunction(x) && !ts.isFunctionExpression(x),
      )) {
        const n = nameOf(c);
        if (n !== undefined) pending.topics.redis.add(n.name);
        receive('redis', call, n);
      }
    else if (
      method === 'on' &&
      a !== undefined &&
      ts.isStringLiteralLike(a) &&
      /^p?message$/.test(a.text)
    )
      pending.later.push({
        family: 'redis',
        node: call,
        handling: { arg: b, at: 1, decoding: 'json' },
      });
  }
}

/**
 * sqs-consumer: `Consumer.create({ queueUrl, handleMessage })` (or `new Consumer`), whose handler
 * gets one message, or `handleMessageBatch` with a list, each read by its `.Body`.
 */
function readSqsConsumer(
  node: ts.CallExpression | ts.NewExpression,
  options: ts.ObjectLiteralExpression | undefined,
  nameOf: NameOf,
  receive: Receive,
): void {
  const name = lastOf(nameOf(prop(options, 'queueUrl')));
  const one = prop(options, 'handleMessage');
  const batch = prop(options, 'handleMessageBatch');
  if (one !== undefined) receive('sqs', node, name, { arg: one, at: 0, decoding: 'json' });
  else
    receive('sqs', node, name, {
      arg: batch,
      message: { kind: 'property', name: 'Body' },
      decoding: 'json',
    });
}

/**
 * NATS: `nc.subscribe(subject, { callback: (err, msg) => … })`, or the messages of the
 * subscription in a loop, `for await (const m of sub)` with `sub` the subscription or the call.
 */
function natsHandling(call: ts.CallExpression, options: ts.Expression | undefined): Handling {
  const callback = prop(objectOf(options), 'callback');
  if (callback !== undefined) return { arg: callback, at: 1, decoding: 'json' };
  let top: ts.Node = call;
  while (ts.isAwaitExpression(top.parent) || ts.isParenthesizedExpression(top.parent))
    top = top.parent;
  const holder = top.parent;
  const held =
    ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) ? holder.name.text : undefined;
  const around = enclosing(call);
  const names: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isForOfStatement(n) &&
      n.awaitModifier !== undefined &&
      (n.expression === top || (held !== undefined && n.expression.getText() === held)) &&
      ts.isVariableDeclarationList(n.initializer)
    )
      for (const d of n.initializer.declarations)
        if (ts.isIdentifier(d.name)) names.push(d.name.text);
    ts.forEachChild(n, visit);
  };
  visit(around);
  return {
    within: around,
    message: { kind: 'names', names },
    decoding: 'json',
  };
}
