import type { Redis } from 'ioredis';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMongoClient } from '../../src/db/mongo.js';
import { Slots } from '../../src/jobs/slots.js';
import { ProviderSettings } from '../../src/providers/settings.js';
import { definePrompt } from '../../src/review/agent/prompt.js';
import { createRoleRunner, type RoleSpec } from '../../src/review/agent/runner.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { reply, startFakeLlm, type FakeLlm } from '../helpers/fake-llm.js';
import { emptyDatabase } from '../helpers/mongo.js';
import { connectRedis, dropPrefix, uniquePrefix } from '../helpers/redis.js';

const verdict = z.object({ verdict: z.enum(['breaks', 'safe']), reason: z.string() });
const spec: RoleSpec<z.infer<typeof verdict>> = {
  prompt: definePrompt('test-judge', 2, 'Judge the use.'),
  providerRole: 'reasoning',
  schema: verdict,
};
const input = { task: 'Judge the use.', data: [{ label: 'use', text: 'Button size="lg"' }] };

// A provider's `maxConcurrency` (the model load check, Bottlenecks): calls wait in the hub, where no
// timeout runs, instead of in the model's queue, across every worker sharing the Redis.
describe('the calls at once to one provider', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let prefix: string;
  let settings: ProviderSettings;
  let llm: FakeLlm;
  let inFlight: number;
  let most: number;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    redis = await connectRedis();
  }, 180_000);
  afterAll(async () => {
    redis.disconnect();
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('provider-call-limit');
    await emptyDatabase(db);
    prefix = uniquePrefix();
    const secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    settings = await ProviderSettings.open(db, secrets);
    llm = await startFakeLlm();
    inFlight = 0;
    most = 0;
    // A model that takes a moment to answer, so calls overlap unless they are held back.
    llm.onChat((_req, res) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      setTimeout(() => {
        inFlight -= 1;
        reply(res, 200, {
          model: 'fake-model',
          choices: [{ message: { content: '{"verdict":"breaks","reason":"gone"}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }, 150);
    });
  });
  afterEach(async () => {
    await llm.close();
    await dropPrefix(redis, prefix);
  });

  async function provider(maxConcurrency?: number) {
    await settings.add(
      {
        name: 'local-ollama',
        type: 'openai-compatible',
        baseUrl: llm.baseUrl,
        model: 'fake-model',
        contextWindow: 8_000,
        maxOutputTokens: 256,
        supportsJsonOutput: true,
        dataLocation: 'local',
        ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
      },
      'cli:test',
    );
    await settings.setRoles({ reasoning: 'local-ollama' }, 'cli:test');
  }
  /** Four review steps asking at once, as two workers with two review slots each would. */
  const four = (slots?: Slots) => {
    const runner = createRoleRunner({
      settings,
      ...(slots === undefined ? {} : { callSlots: slots }),
    });
    return Promise.all(
      Array.from({ length: 4 }, () => runner.run(spec, input, { localOnly: false })),
    );
  };

  it('sends one call at a time by default, and every call still gets its answer', async () => {
    await provider();
    const outcomes = await four(new Slots(redis, 'provider-calls', prefix));
    expect(outcomes.map((o) => o.kind)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(most).toBe(1);
  });

  it('sends as many at once as the admin allows, across runners sharing the Redis', async () => {
    await provider(2);
    // Two workers: each has its own runner, both share the slots.
    await Promise.all([
      four(new Slots(redis, 'provider-calls', prefix)),
      four(new Slots(redis, 'provider-calls', prefix)),
    ]);
    expect(most).toBe(2);
  });

  it('gives the slot back after a call, also one that failed, so the next call is not held up', async () => {
    await provider();
    const slots = new Slots(redis, 'provider-calls', prefix);
    llm.onChat((_req, res) => {
      reply(res, 500, { error: 'down' });
    });
    const runner = createRoleRunner({ settings, callSlots: slots });
    expect((await runner.run(spec, input, { localOnly: false })).kind).toBe('failed');
    expect(await slots.taken('local-ollama')).toBe(0);
  });

  it('stops waiting for a slot when the review is stopped', async () => {
    await provider();
    const slots = new Slots(redis, 'provider-calls', prefix);
    // Another worker holds the only slot.
    await slots.acquire('local-ollama', 'other-worker', 1, 60_000);
    const stop = new AbortController();
    const asked = createRoleRunner({ settings, callSlots: slots }).run(
      spec,
      input,
      { localOnly: false },
      stop.signal,
    );
    setTimeout(() => {
      stop.abort(new Error('the review was stopped'));
    }, 200);
    await expect(asked).rejects.toThrow('the review was stopped');
    expect(llm.seen.filter((r) => r.path.endsWith('/chat/completions'))).toHaveLength(0);
  });

  it('does not limit a runner given no slots (the benchmark), so its calls overlap', async () => {
    await provider();
    await four();
    expect(most).toBeGreaterThan(1);
  });
});
