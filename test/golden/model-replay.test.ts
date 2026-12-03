import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import { modelReport, replayModel } from './model-replay.js';

// A fake OpenAI-compatible endpoint: it finds the SQL injection at the right line, names a wrong
// line for the secret, and invents a problem in one clean file.
const answer = (body: string): unknown[] => {
  if (body.includes('path: src/orders/handler.js'))
    return [
      {
        category: 'security',
        severity: 'high',
        title: 'SQL injection',
        path: 'src/orders/handler.js',
        line: 5,
        reason: 'concatenated',
      },
    ];
  if (body.includes('path: src/billing/client.js'))
    return [
      {
        category: 'security',
        severity: 'high',
        title: 'Key in code',
        path: 'src/billing/client.js',
        line: 9,
        reason: 'secret',
      },
    ];
  if (body.includes('path: src/lib/money.js'))
    return [
      {
        category: 'static',
        severity: 'low',
        title: 'Odd',
        path: 'src/lib/money.js',
        line: 3,
        reason: 'x',
      },
    ];
  return [];
};
const fakeFetch = ((_url: unknown, init?: { body?: string }) =>
  Promise.resolve(
    new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ findings: answer(init?.body ?? '') }) } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  )) as typeof fetch;

describe('the model replay', () => {
  let replSet: MongoMemoryReplSet;
  let client: ReturnType<typeof createMongoClient>;
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 120_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  it('scores a planted problem by the line named and a clean file by having no finding', async () => {
    const results = await replayModel(client.db('replay'), {
      model: 'fake',
      baseUrl: 'http://models.test/v1',
      window: 8_000,
      maxOutput: 1_000,
      external: false,
      fetch: fakeFetch,
    });
    const byId = new Map(results.map((r) => [r.id, r]));
    expect(byId.get('sql-injection')?.right).toBe(true);
    expect(byId.get('hardcoded-secret')?.right).toBe(false);
    expect(byId.get('clean-utils')?.right).toBe(false);
    expect(byId.get('clean-handler')?.right).toBe(true);
    const text = modelReport('fake', results);
    expect(text).toContain('Planted problems found: 1 of 2');
    expect(text).toContain('Clean files with no finding: 1 of 2');
  });
});
