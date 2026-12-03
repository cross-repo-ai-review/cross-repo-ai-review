import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>, dependency: string) {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': `{ "name": "svc", "dependencies": { "${dependency}": "1.0.0" } }`,
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['events']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
/** What the uses of one event say they read, per path, the lines. */
const reads = (r: Awaited<ReturnType<typeof scan>>, event: string) =>
  r.consumes
    .filter((c) => `${c.reference.specifier}:${c.reference.name}` === event)
    .flatMap((c) => c.usages.map((u) => u.details))
    .filter((d): d is { readsFields: Record<string, number[]> } => d !== undefined)
    .map((d) => d.readsFields);

/** Every path any use reads. */
const merged = (list: Record<string, number[]>[]): Record<string, number[]> =>
  Object.fromEntries(list.flatMap((r) => Object.entries(r)));

describe('events (JS): what a subscriber reads of the message', () => {
  it('follows a kafkajs message through JSON.parse, destructuring, a loop and a helper', async () => {
    const result = await scan(
      {
        'consumer.ts': `import { Kafka } from 'kafkajs';
import { ship } from './ship';
consumer.subscribe({ topic: 'orders.created' });
consumer.run({
  eachMessage: async ({ message }) => {
    const order = JSON.parse(message.value.toString());
    const { customerId } = order;
    for (const line of order.lines) log(line.sku);
    ship(order);
  },
});`,
        'ship.ts': `export function ship(o) { return o.address.city; }`,
      },
      'kafkajs',
    );
    const found = reads(result, 'kafka:orders.created');
    const all = merged(found);
    expect(Object.keys(all).sort()).toEqual([
      'address',
      'address.city',
      'customerId',
      'lines',
      'lines[].sku',
    ]);
    // The read in the other file is a use there, so a break is reported at its line.
    expect(result.consumes[0]?.usages.map((u) => u.location.path).sort()).toEqual([
      'consumer.ts',
      'consumer.ts',
      'ship.ts',
    ]);
  });

  it('reads what a BullMQ worker takes from job.data, and nothing from the rest of the job', async () => {
    const result = await scan(
      {
        'w.ts': `import { Worker } from 'bullmq';
new Worker('emails', async (job) => {
  const { to } = job.data;
  send(to, job.data.subject, job.id, job.attemptsMade);
});`,
      },
      'bullmq',
    );
    expect(Object.keys(merged(reads(result, 'bullmq:emails'))).sort()).toEqual(['subject', 'to']);
  });

  it('reads an amqplib consumer and a Redis message handler', async () => {
    const amqp = await scan(
      {
        'a.ts': `import amqp from 'amqplib';
channel.consume('invoices', (msg) => {
  const body = JSON.parse(msg.content.toString());
  pay(body.invoiceId, body.amount);
});`,
      },
      'amqplib',
    );
    expect(Object.keys(merged(reads(amqp, 'amqp:invoices'))).sort()).toEqual([
      'amount',
      'invoiceId',
    ]);
    const redis = await scan(
      {
        'r.ts': `import Redis from 'ioredis';
sub.subscribe('prices');
sub.on('message', (channel, message) => {
  const { sku, cents } = JSON.parse(message);
});`,
      },
      'ioredis',
    );
    expect(Object.keys(merged(reads(redis, 'redis:prices'))).sort()).toEqual(['cents', 'sku']);
  });

  it('says nothing when the topic cannot be told or the message is not decoded in the handler', async () => {
    const two = await scan(
      {
        'c.ts': `import { Kafka } from 'kafkajs';
consumer.subscribe({ topics: ['a', 'b'] });
consumer.run({ eachMessage: async ({ message }) => { const x = JSON.parse(message.value); use(x.id); } });`,
      },
      'kafkajs',
    );
    expect(reads(two, 'kafka:a')).toEqual([]);
    expect(reads(two, 'kafka:b')).toEqual([]);
    const opaque = await scan(
      {
        'c.ts': `import { Kafka } from 'kafkajs';
consumer.subscribe({ topic: 'a' });
consumer.run({ eachMessage: async ({ message }) => { handle(message); } });`,
      },
      'kafkajs',
    );
    expect(reads(opaque, 'kafka:a')).toEqual([]);
  });

  it('reads SQS messages: sqs-consumer handlers and the Body of what a receive returns', async () => {
    const consumer = await scan(
      {
        'one.ts': `import { Consumer } from 'sqs-consumer';
Consumer.create({
  queueUrl: 'https://sqs.eu-west-1.amazonaws.com/1/orders',
  handleMessage: async (message) => {
    const order = JSON.parse(message.Body);
    process(order.id);
  },
});`,
        'batch.ts': `import { Consumer } from 'sqs-consumer';
new Consumer({
  queueUrl: 'https://sqs.eu-west-1.amazonaws.com/1/refunds',
  handleMessageBatch: async (messages) => {
    for (const m of messages) {
      const refund = JSON.parse(m.Body);
      log(refund.amount);
    }
  },
});`,
      },
      'sqs-consumer',
    );
    expect(merged(reads(consumer, 'sqs:orders'))).toEqual({ id: [6] });
    expect(merged(reads(consumer, 'sqs:refunds'))).toEqual({ amount: [7] });
    const sdk = await scan(
      {
        'poll.ts': `import { SQSClient, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
const client = new SQSClient({});
export async function poll() {
  const { Messages } = await client.send(new ReceiveMessageCommand({ QueueUrl: 'https://sqs/1/payments' }));
  for (const m of Messages ?? []) {
    const { paymentId, total } = JSON.parse(m.Body!);
    settle(paymentId, total);
  }
}
export function audit(row) {
  const r = JSON.parse(row.Body);
  return r.unrelated;
}`,
      },
      '@aws-sdk/client-sqs',
    );
    expect(merged(reads(sdk, 'sqs:payments'))).toEqual({ paymentId: [6], total: [6] });
  });

  it('reads NATS messages: a callback, and a for await loop with msg.json() or a JSON codec', async () => {
    const result = await scan(
      {
        'cb.ts': `import { connect } from 'nats';
const nc = await connect();
nc.subscribe('users.created', { callback: (err, msg) => { const u = JSON.parse(msg.string()); greet(u.email); } });`,
        'loop.ts': `import { connect, JSONCodec } from 'nats';
const jc = JSONCodec();
export async function run(nc) {
  const sub = nc.subscribe('orders.paid');
  for await (const m of sub) {
    const paid = jc.decode(m.data);
    book(paid.orderId);
  }
}`,
        'text.ts': `import { connect, StringCodec } from 'nats';
const sc = StringCodec();
export async function run(nc) {
  for await (const m of nc.subscribe('logs.line')) {
    const text = sc.decode(m.data);
    print(text.level);
  }
}`,
        'direct.ts': `import { connect } from 'nats';
export async function run(nc) {
  for await (const m of nc.subscribe('stock.low')) {
    const s = m.json();
    alert(s.sku);
  }
}`,
      },
      'nats',
    );
    expect(merged(reads(result, 'nats:users.created'))).toEqual({ email: [3] });
    expect(merged(reads(result, 'nats:orders.paid'))).toEqual({ orderId: [7] });
    expect(merged(reads(result, 'nats:stock.low'))).toEqual({ sku: [5] });
    // A string codec decodes text, not an object: nothing is read of it.
    expect(merged(reads(result, 'nats:logs.line'))).toEqual({});
  });
});
