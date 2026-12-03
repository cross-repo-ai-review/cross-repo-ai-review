import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { defaultRegistry } from '../../../../../src/extractors/core/packs.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import {
  avroFields,
  jsonSchemaFields,
  looksLikeAvro,
  type RefResolver,
} from '../../../../../src/extractors/languages/neutral/extractors/asyncapi/schema.js';

async function scan(files: Record<string, string>, asyncapiOptions?: Record<string, unknown>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['asyncapi', 'events']),
    registry,
  });
  return runExtractors({
    repoId: 'repo',
    repo,
    profile,
    registry,
    ...(asyncapiOptions === undefined ? {} : { extractorOptions: { asyncapi: asyncapiOptions } }),
  });
}
type Result = Awaited<ReturnType<typeof scan>>;
const fields = (r: Result, name: string): string[] => {
  const e = r.exposes.find((x) => x.name === name);
  return (e?.signature as { payload?: { fields: string[] } } | undefined)?.payload?.fields ?? [];
};
const uses = (r: Result) =>
  r.consumes
    .filter((c) => c.kind === 'event')
    .map((c) => `${c.reference.specifier}:${c.reference.name}`)
    .sort();
const none: RefResolver = { resolve: () => Promise.resolve(undefined) };

describe('the fields of a JSON Schema payload', () => {
  it('reads nested objects, arrays of objects, allOf and oneOf, and each parent as a path', async () => {
    const found = await jsonSchemaFields(
      {
        type: 'object',
        properties: {
          a: { type: 'string' },
          o: { type: 'object', properties: { x: { type: 'number' } } },
          l: { type: 'array', items: { type: 'object', properties: { k: { type: 'string' } } } },
          m: { allOf: [{ properties: { p: {} } }, { properties: { q: {} } }] },
          u: { oneOf: [{ properties: { v1: {} } }, { properties: { v2: {} } }] },
        },
      },
      none,
    );
    expect(found).toEqual(['a', 'l', 'l[].k', 'm', 'm.p', 'm.q', 'o', 'o.x', 'u', 'u.v1', 'u.v2']);
  });

  it('follows a reference through the resolver, and stops on one it cannot read or on a loop', async () => {
    const shapes: Record<string, unknown> = {
      '#/a': { properties: { fromA: { $ref: '#/b' } } },
      '#/b': { properties: { fromB: { $ref: '#/a' } } },
    };
    const resolver: RefResolver = {
      resolve: (ref) =>
        Promise.resolve(shapes[ref] === undefined ? undefined : { schema: shapes[ref], resolver }),
    };
    const found = await jsonSchemaFields(
      { properties: { x: { $ref: '#/a' }, y: { $ref: '#/missing' } } },
      resolver,
    );
    expect(found).toContain('x.fromA.fromB');
    expect(found).toContain('y');
    expect(found.length).toBeLessThan(20);
  });
});

describe('the fields of an Avro payload', () => {
  const schema = {
    type: 'record',
    name: 'Order',
    namespace: 'shop',
    fields: [
      { name: 'id', type: 'string' },
      {
        name: 'addr',
        type: { type: 'record', name: 'Addr', fields: [{ name: 'city', type: 'string' }] },
      },
      {
        name: 'items',
        type: {
          type: 'array',
          items: {
            type: 'record',
            name: 'Item',
            fields: [
              { name: 'sku', type: 'string' },
              { name: 'ship', type: 'Addr' },
            ],
          },
        },
      },
      { name: 'note', type: ['null', 'string'], default: null },
      { name: 'bill', type: ['null', 'shop.Addr'] },
      { name: 'tags', type: { type: 'map', values: 'string' } },
      { name: 'kind', type: { type: 'enum', name: 'Kind', symbols: ['A'] } },
    ],
  };

  it('reads records, nested records, arrays of records, unions, and named types by name or full name', () => {
    expect(avroFields(schema)).toEqual(
      [
        'addr',
        'addr.city',
        'bill',
        'bill.city',
        'id',
        'items',
        'items[].sku',
        'items[].ship',
        'items[].ship.city',
        'kind',
        'note',
        'tags',
      ].sort(),
    );
  });

  it('recognises Avro by its declared format or by its shape, and nothing else', () => {
    expect(looksLikeAvro({}, 'application/vnd.apache.avro;version=1.9.0')).toBe(true);
    expect(looksLikeAvro(schema, undefined)).toBe(true);
    expect(looksLikeAvro({ type: 'object', properties: {} }, undefined)).toBe(false);
    expect(avroFields('not a schema')).toEqual([]);
  });
});

describe('asyncapi (the extractor)', () => {
  const v2 = (channels: string, servers = '  s: { url: "k:1", protocol: kafka }') =>
    `asyncapi: '2.6.0'\ninfo: { title: t, version: '1' }\nservers:\n${servers}\nchannels:\n${channels}\n`;

  it('says AsyncAPI 2’s subscribe is what the application sends and publish what it receives', async () => {
    const result = await scan({
      'asyncapi.yaml': v2(`  out:
    subscribe:
      message:
        payload: { type: object, properties: { a: { type: string } } }
  in:
    publish:
      message:
        payload: { type: object, properties: { b: { type: string } } }`),
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['kafka:out']);
    expect(fields(result, 'kafka:out')).toEqual(['a']);
    expect(uses(result)).toEqual(['kafka:in']);
  });

  it('names the event by the kafka binding’s topic, and AsyncAPI 3 by the address then the channel', async () => {
    const two = await scan({
      'asyncapi.yaml': v2(`  chan:
    bindings: { kafka: { topic: real.topic } }
    subscribe: { message: { payload: { type: object } } }`),
    });
    expect(two.exposes.map((e) => e.name)).toEqual(['kafka:real.topic']);
    const three = await scan({
      'asyncapi.yaml': `asyncapi: 3.0.0
servers: { b: { host: "h:1", protocol: amqp } }
channels:
  withAddress: { address: orders.q, messages: { m: { payload: { type: object } } } }
  noAddress: { messages: { m: { payload: { type: object } } } }
operations:
  s1: { action: send, channel: { $ref: '#/channels/withAddress' } }
  s2: { action: send, channel: { $ref: '#/channels/noAddress' } }
`,
    });
    expect(three.exposes.map((e) => e.name)).toEqual(['amqp:noAddress', 'amqp:orders.q']);
  });

  it('puts an event on every family its servers give, and uses a channel’s own server list', async () => {
    const both = await scan({
      'asyncapi.yaml': v2(
        `  c:\n    subscribe: { message: { payload: { type: object } } }`,
        '  a: { url: "k:1", protocol: kafka }\n  b: { url: "m:1", protocol: mqtt }',
      ),
    });
    expect(both.exposes.map((e) => e.name)).toEqual(['kafka:c', 'mqtt:c']);
    const one = await scan({
      'asyncapi.yaml': v2(
        `  c:\n    servers: [b]\n    subscribe: { message: { payload: { type: object } } }`,
        '  a: { url: "k:1", protocol: kafka }\n  b: { url: "m:1", protocol: mqtt }',
      ),
    });
    expect(one.exposes.map((e) => e.name)).toEqual(['mqtt:c']);
  });

  it('reads a payload from a file of the repo, but not from outside it or from the network', async () => {
    const result = await scan({
      'docs/asyncapi.yaml': v2(`  a:
    subscribe: { message: { payload: { $ref: './s/a.json' } } }
  b:
    subscribe: { message: { payload: { $ref: '../../outside.json' } } }
  c:
    subscribe: { message: { payload: { $ref: 'https://example.com/c.json' } } }`),
      'docs/s/a.json': '{"type":"object","properties":{"fromFile":{"type":"string"}}}',
    });
    expect(fields(result, 'kafka:a')).toEqual(['fromFile']);
    expect(fields(result, 'kafka:b')).toEqual([]);
    expect(fields(result, 'kafka:c')).toEqual([]);
  });

  it('skips what is not an AsyncAPI document, reports a file it cannot parse and a protocol it does not know', async () => {
    const result = await scan({
      'a.asyncapi.yaml': 'openapi: 3.0.0\npaths: {}\n',
      'b.asyncapi.yaml': 'asyncapi: "2.6.0"\nchannels: [unclosed\n',
      'c.asyncapi.yaml': v2(
        '  x:\n    subscribe: { message: { payload: { type: object } } }',
        '  s: { url: "j:1", protocol: jms }',
      ),
    });
    expect(result.exposes).toEqual([]);
    const messages = result.problems.map((p) => p.message).join(' | ');
    expect(messages).toContain('Could not parse the AsyncAPI file');
    expect(messages).toContain('has no protocol the scan knows');
    expect(messages).toContain('The protocol jms');
  });

  it('merges an event that the spec declares and the code sends into one, with every field', async () => {
    const result = await scan({
      'package.json': '{ "name": "svc", "dependencies": { "kafkajs": "2.2.4" } }',
      'asyncapi.yaml': v2(`  orders.created:
    subscribe:
      message:
        payload: { type: object, properties: { id: { type: string }, declaredOnly: { type: string } } }`),
      'src/send.ts': `import { Kafka } from 'kafkajs';
const producer = new Kafka({}).producer();
producer.send({ topic: 'orders.created', messages: [{ value: JSON.stringify({ id: 1, codeOnly: 2 }) }] });`,
    });
    const events = result.exposes.filter((e) => e.name === 'kafka:orders.created');
    expect(events).toHaveLength(1);
    expect(fields(result, 'kafka:orders.created')).toEqual(['codeOnly', 'declaredOnly', 'id']);
    expect(events[0]?.confidence).toBe('high');
  });
});

describe('schema files that no AsyncAPI document points at', () => {
  const avro = (...names: string[]) =>
    JSON.stringify({
      type: 'record',
      name: 'R',
      fields: names.map((name) => ({ name, type: 'string' })),
    });
  const kafkaSender = {
    'package.json': '{ "name": "svc", "dependencies": { "kafkajs": "2.2.4" } }',
    'src/send.ts': `import { Kafka } from 'kafkajs';
const producer = new Kafka({}).producer();
producer.send({ topic: 'orders', messages: [{ value: JSON.stringify({ id: 1 }) }] });`,
  };
  const messages = (r: Result) => r.problems.map((p) => p.message).join(' | ');

  it('lends a schema named for a topic to the event the code sends, keeping the code as its source', async () => {
    const result = await scan({ ...kafkaSender, 'avro/orders-value.avsc': avro('id', 'total') });
    const events = result.exposes.filter((e) => e.name === 'kafka:orders');
    expect(events).toHaveLength(1);
    expect(fields(result, 'kafka:orders')).toEqual(['id', 'total']);
    expect(events[0]?.location.path).toBe('src/send.ts');
    expect(events[0]?.confidence).toBe('high');
  });

  it('does not make a repo that keeps a copy of a schema look like its sender', async () => {
    const result = await scan({ 'avro/orders-value.avsc': avro('id') });
    expect(result.exposes).toEqual([]);
    expect(messages(result)).toContain(
      'named for the event kafka:orders, which this repo does not send',
    );
  });

  it('declares the event of a schema the config file lists, on any family, even with no sender', async () => {
    const result = await scan(
      {
        '.cross-repo-ai-review.yml': 'version: 1\n',
        'schemas/order.json': '{"type":"object","properties":{"id":{"type":"string"}}}',
        'schemas/bad.avsc': avro('x'),
      },
      {
        schemas: [
          { path: 'schemas/order.json', event: 'sqs:orders' },
          { path: 'schemas/bad.avsc', event: 'jms:orders' },
          { path: 'schemas/missing.avsc', event: 'kafka:gone' },
        ],
      },
    );
    expect(result.exposes.map((e) => e.name)).toEqual(['sqs:orders']);
    expect(fields(result, 'sqs:orders')).toEqual(['id']);
    expect(result.exposes[0]?.confidence).toBe('high');
    const said = messages(result);
    expect(said).toContain('attaches schemas/bad.avsc to jms, which is not an event family');
    expect(said).toContain('lists the schema schemas/missing.avsc, which is not in the repo');
    // An entry with an unknown family attaches nothing, so its file counts as not linked.
    expect(said).toContain('1 Avro schema is not linked to an event: schemas/bad.avsc');
  });

  it('reports Avro files attached to nothing once, but not key schemas, referenced ones or other JSON', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`avro/t${String(i).padStart(2, '0')}.avsc`, avro('a')]),
    );
    const result = await scan({
      ...many,
      'avro/orders-key.avsc': avro('id'),
      'avro/used.avsc': avro('u'),
      'config.schema.json': '{"type":"object","properties":{"port":{}}}',
      'asyncapi.yaml': `asyncapi: '2.6.0'
info: { title: t, version: '1' }
servers: { s: { url: 'k:1', protocol: kafka } }
channels:
  used:
    subscribe: { message: { schemaFormat: 'application/vnd.apache.avro;version=1.9.0', payload: { $ref: './avro/used.avsc' } } }`,
    });
    const notLinked = result.problems.filter((p) => p.message.includes('not linked'));
    expect(notLinked).toHaveLength(1);
    expect(notLinked[0]?.path).toBe('.');
    expect(notLinked[0]?.message).toMatch(
      /^12 Avro schemas are not linked.*avro\/t09\.avsc and 2 more\./,
    );
    expect(messages(result)).not.toMatch(/orders-key|used\.avsc|config\.schema/);
    expect(result.scanCoverage.notFullyRead).toBe(0);
  });

  it('reports a file named for a topic that has no fields', async () => {
    const result = await scan({ ...kafkaSender, 'avro/orders-value.json': '[1, 2]' });
    expect(messages(result)).toContain(
      'avro/orders-value.json is named for a topic but no fields were read',
    );
  });
});
