import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>, dependency = 'kafkajs') {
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
const sent = (r: Awaited<ReturnType<typeof scan>>) => r.exposes.map((e) => e.name).sort();
const received = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => `${c.reference.specifier}:${c.reference.name}`).sort();

describe('events (JS)', () => {
  it('reads kafkajs producers with payload fields, and consumers with one topic or a list', async () => {
    const result = await scan({
      'a.ts': `import { Kafka } from 'kafkajs';
const T = 'orders';
producer.send({ topic: T, messages: [{ value: JSON.stringify({ id, total }) }, { value: { extra: 1 } }] });
producer.sendBatch({ topicMessages: [{ topic: 'audit', messages: [] }] });
consumer.subscribe({ topic: 'a' });
consumer.subscribe({ topics: ['b', 'c'] });`,
    });
    expect(sent(result)).toEqual(['kafka:audit', 'kafka:orders']);
    expect(result.exposes.find((e) => e.name === 'kafka:orders')?.signature).toEqual({
      family: 'kafka',
      payload: { fields: ['extra', 'id', 'total'] },
    });
    expect(received(result)).toEqual(['kafka:a', 'kafka:b', 'kafka:c']);
  });

  it('keeps an environment variable name, marks an unknown start possible, and skips a bare variable', async () => {
    const result = await scan({
      'a.ts': `import { Kafka } from 'kafkajs';
producer.send({ topic: process.env.TOPIC, messages: [] });
producer.send({ topic: \`\${tenant}-orders\`, messages: [] });
producer.send({ topic: name, messages: [] });`,
    });
    expect(result.exposes.map((e) => [e.name, e.confidence]).sort()).toEqual([
      ['kafka:{env:TOPIC}', 'high'],
      ['kafka:{tenant}-orders', 'possible'],
    ]);
  });

  it('tells AMQP and NATS apart by the arguments when a file imports both', async () => {
    const result = await scan(
      {
        'a.ts': `import amqp from 'amqplib';
import { connect } from 'nats';
ch.publish('ex', 'key', Buffer.from(''));
ch.publish('', 'direct', Buffer.from(''));
nc.publish('subject', 'data');`,
      },
      'amqplib',
    );
    expect(sent(result)).toEqual(['amqp:direct', 'amqp:ex', 'nats:subject']);
  });

  it('names a BullMQ queue where it is made and reads the data of add()', async () => {
    const result = await scan(
      {
        'a.ts': `import { Queue, Worker } from 'bullmq';\nconst q = new Queue('mail');\nq.add('send', { to: 1 });\nnew Worker('thumbs', fn);`,
      },
      'bullmq',
    );
    expect(result.exposes[0]?.signature).toEqual({ family: 'bullmq', payload: { fields: ['to'] } });
    expect(received(result)).toEqual(['bullmq:thumbs']);
  });

  it('takes the last part of an ARN or queue URL for SNS and SQS', async () => {
    const result = await scan({
      'a.ts': `import { PublishCommand } from '@aws-sdk/client-sns';
import { SendMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
new PublishCommand({ TopicArn: 'arn:aws:sns:eu:1:alerts' });
new SendMessageCommand({ QueueUrl: 'https://sqs.eu.amazonaws.com/1/jobs' });
new ReceiveMessageCommand({ QueueUrl: 'https://sqs.eu.amazonaws.com/1/results' });`,
    });
    expect(sent(result)).toEqual(['sns:alerts', 'sqs:jobs']);
    expect(received(result)).toEqual(['sqs:results']);
  });

  it('ignores calls in files that import no broker library', async () => {
    const result = await scan({
      'a.ts': `emitter.publish('x'); socket.subscribe('y'); bus.send({ topic: 'z' });`,
    });
    expect(result.exposes).toEqual([]);
    expect(result.consumes).toEqual([]);
  });
});
