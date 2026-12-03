import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../../../src/extractors/contracts/toolchain.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { pythonPack } from '../../../../../src/extractors/languages/python/pack.js';
import { installToolchains } from '../../../../../src/extractors/toolchains/index.js';
import { findPython } from '../../../../helpers/python.js';

const python = findPython();

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(
      Object.entries({ 'requirements.txt': 'kafka-python\ncelery\nredis\npika\n', ...files }),
    ),
  );
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['events']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
const sent = (r: Result) => r.exposes.map((e) => e.name).sort();
const received = (r: Result) =>
  r.consumes.map((c) => `${c.reference.specifier}:${c.reference.name}`).sort();

describe.skipIf(python === undefined)('events (Python)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('reads Kafka producers (with payload fields) and consumers, and tells Kafka subscribe from Redis subscribe', async () => {
    const result = await scan({
      'm.py': `import json
from kafka import KafkaConsumer, KafkaProducer
import redis
p.send("orders", value=json.dumps({"id": 1, "total": 2}))
KafkaConsumer("a", "b")
kc.subscribe(["c"])
ps.subscribe("d")`,
    });
    expect(sent(result)).toEqual(['kafka:orders']);
    expect(result.exposes[0]?.signature).toEqual({
      family: 'kafka',
      payload: { fields: ['id', 'total'] },
    });
    expect(received(result)).toEqual(['kafka:a', 'kafka:b', 'kafka:c', 'redis:d']);
  });

  it('reads pika with the default exchange and with a named one', async () => {
    const result = await scan({
      'm.py': `import pika
ch.basic_publish(exchange="", routing_key="direct", body=b"")
ch.basic_publish("ex", "key", b"")
ch.basic_consume(queue="q", on_message_callback=cb)`,
    });
    expect(sent(result)).toEqual(['amqp:direct', 'amqp:ex']);
    expect(received(result)).toEqual(['amqp:q']);
  });

  it('exposes Celery tasks by name, and records send_task and delay on an imported task', async () => {
    const result = await scan({
      'proj/tasks.py': `from celery import shared_task
from other.jobs import run
@shared_task
def add(x): ...
@shared_task(name="explicit")
def sub(x): ...
add.delay(1)
run.delay(2)
app.send_task("remote.job")`,
    });
    expect(result.exposes.map((e) => [e.name, e.confidence]).sort()).toEqual([
      ['celery:explicit', 'high'],
      ['celery:proj.tasks.add', 'possible'],
    ]);
    expect(received(result)).toEqual(['celery:other.jobs.run', 'celery:remote.job']);
  });

  it('keeps an environment variable name and skips a bare variable', async () => {
    const result = await scan({
      'm.py': `import os
from kafka import KafkaProducer
p.send(os.environ["TOPIC"], b"x")
p.send(name, b"x")`,
    });
    expect(sent(result)).toEqual(['kafka:{env:TOPIC}']);
  });

  it('ignores files that import no broker library', async () => {
    const result = await scan({ 'm.py': 'bus.send("x")\nbus.subscribe("y")\n' });
    expect(result.exposes).toEqual([]);
    expect(result.consumes).toEqual([]);
  });

  it('reads what a Kafka consumer takes from the decoded message, and nothing when the file has two topics', async () => {
    const one = await scan({
      'c.py': `import json
from kafka import KafkaConsumer
consumer = KafkaConsumer("orders.created")
for message in consumer:
    order = json.loads(message.value)
    customer = order["customerId"]
    for line in order["lines"]:
        sku = line["sku"]
    city = order.get("address", {}).get("city")
    note = other["x"]`,
    });
    const reads = (r: Result) =>
      r.consumes.flatMap((c) => c.usages.map((u) => u.details)).filter((d) => d !== undefined);
    expect(reads(one)).toHaveLength(1);
    const paths = Object.keys(
      (reads(one)[0] as { readsFields: Record<string, number[]> }).readsFields,
    ).sort();
    expect(paths).toEqual(['address', 'address.city', 'customerId', 'lines', 'lines[].sku']);
    const two = await scan({
      'c.py': `import json
from kafka import KafkaConsumer
consumer = KafkaConsumer("a", "b")
for message in consumer:
    order = json.loads(message.value)
    x = order["id"]`,
    });
    expect(reads(two)).toEqual([]);
  });

  it('reads what a pika callback and a Redis pub/sub listener take from the message', async () => {
    const reads = (r: Result, event: string) =>
      Object.fromEntries(
        r.consumes
          .filter((c) => `${c.reference.specifier}:${c.reference.name}` === event)
          .flatMap((c) => c.usages.map((u) => u.details))
          .flatMap((d) =>
            Object.entries(
              (d as { readsFields?: Record<string, number[]> } | undefined)?.readsFields ?? {},
            ),
          ),
      );
    const result = await scan({
      'amqp.py': `import json
import pika
channel = pika.BlockingConnection().channel()

def on_order(ch, method, properties, payload):
    order = json.loads(payload)
    ship(order["address"]["city"])

channel.basic_consume(queue="orders", on_message_callback=on_order)`,
      'pubsub.py': `import json
import redis
p = redis.Redis().pubsub()
p.subscribe("prices")
for message in p.listen():
    if message["type"] != "message":
        continue
    price = json.loads(message["data"])
    update(price["sku"], price.get("amount"))`,
    });
    expect(reads(result, 'amqp:orders')).toEqual({ address: [7], 'address.city': [7] });
    expect(reads(result, 'redis:prices')).toEqual({ amount: [9], sku: [9] });
  });
});
