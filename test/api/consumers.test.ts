import type { Express } from 'express';
import type { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consumersResponseSchema } from '../../src/api/consumers/schemas.js';
import { errorResponseSchema } from '../../src/api/schemas/error.js';
import { BrainStore, openOnFirstUse } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createConsumersService } from '../../src/services/consumers.js';
import { asAdmin, createBrainTestApp } from '../helpers/app.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';

// The host's federation name is `shell`; remotes load it under the alias `host`.
describe('GET /api/v1/consumers', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let app: Express;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    const db = client.db('consumers-api');
    const store = await BrainStore.open(db);
    const repos: [string, Record<string, string>][] = [
      ['host', mfeHost(['Button', 'Card'])],
      ['cart', mfeRemote('cart', ['Button'])],
      ['account', mfeRemote('account', ['Button', 'Card'])],
    ];
    for (const [repoId, files] of repos) {
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha: 'a1', stack: profile, result });
    }
    await store.rebuildReverseIndex();
    app = createBrainTestApp({ consumers: createConsumersService(openOnFirstUse(db)) });
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  const get = (query: Record<string, string>) => asAdmin(app).get('/api/v1/consumers').query(query);

  it('answers "who uses shell/ui Button" with every consumer, file and line', async () => {
    const res = await get({ specifier: 'shell/ui', name: 'Button', kind: 'component' });
    expect(res.status).toBe(200);
    const body = consumersResponseSchema.parse(res.body);
    expect(body.contract).toMatchObject({
      contractId: 'host:component:./ui#Button',
      kind: 'component',
      providerRepo: 'host',
      providerVersion: 1,
      location: { path: 'src/ui.jsx', line: 1 },
    });
    expect(body.consumers.map((c) => c.repo)).toEqual(['account', 'cart']);
    expect(body.totalConsumers).toBe(2);
    expect(body.nextCursor).toBeNull();
    expect(body.builtFromVersions).toEqual({ account: 1, cart: 1, host: 1 });

    const jsx = body.consumers[1]?.usages.find((u) => u.line === 2);
    expect(jsx).toMatchObject({
      path: 'src/App.jsx',
      foundBy: ['js-modules@1.4.0', 'react@1.2.0'],
    });
    expect(jsx?.details).toHaveProperty('react');
  });

  it('gives the same answer for the contract id', async () => {
    const byName = await get({ specifier: 'shell/ui', name: 'Button', kind: 'component' });
    const byId = await get({ contractId: 'host:component:./ui#Button' });
    expect(byId.status).toBe(200);
    expect(byId.body).toEqual(byName.body);
  });

  it('pages through consumers with an opaque cursor', async () => {
    const first = consumersResponseSchema.parse(
      (await get({ specifier: 'shell/ui', name: 'Button', limit: '1' })).body,
    );
    expect(first.consumers.map((c) => c.repo)).toEqual(['account']);
    expect(first.nextCursor).not.toBeNull();
    const second = consumersResponseSchema.parse(
      (
        await get({
          specifier: 'shell/ui',
          name: 'Button',
          limit: '1',
          cursor: first.nextCursor ?? '',
        })
      ).body,
    );
    expect(second.consumers.map((c) => c.repo)).toEqual(['cart']);
    expect(second.nextCursor).toBeNull();
  });

  it('answers for a whole exposed module', async () => {
    const res = await get({ specifier: 'shell/ui' });
    expect(res.status).toBe(200);
    expect(consumersResponseSchema.parse(res.body).contract.contractId).toBe(
      'host:federation-module:./ui',
    );
  });

  it('returns 404 when the provider no longer exposes the name, or nothing tracked provides it', async () => {
    const gone = await get({ specifier: 'shell/ui', name: 'Gone' });
    expect(gone.status).toBe(404);
    expect(errorResponseSchema.parse(gone.body).error).toMatchObject({
      code: 'CONTRACT_NOT_FOUND',
      message: 'host does not expose Gone from shell/ui',
    });
    const external = await get({ specifier: 'react', name: 'useState' });
    expect(external.status).toBe(404);
    expect(errorResponseSchema.parse(external.body).error.message).toBe(
      'No tracked repo provides react',
    );
    const unknownId = await get({ contractId: 'host:component:./ui#Nope' });
    expect(unknownId.status).toBe(404);
  });

  it.each<[Record<string, string>, string]>([
    [{}, 'neither specifier nor contractId'],
    [{ specifier: 'shell/ui', contractId: 'host:component:./ui#Button' }, 'both forms'],
    [{ contractId: 'host:component:./ui#Button', name: 'Button' }, 'name with contractId'],
    [{ specifier: 'shell/ui', limit: '500' }, 'limit over 200'],
    [{ specifier: 'shell/ui', kind: 'widget' }, 'unknown kind'],
  ])('rejects %j (%s) with VALIDATION_FAILED', async (query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('VALIDATION_FAILED');
  });

  it('rejects a cursor it did not issue', async () => {
    const res = await get({ specifier: 'shell/ui', name: 'Button', cursor: 'bm90LWEtY3Vyc29y' });
    expect(res.status).toBe(400);
    expect(errorResponseSchema.parse(res.body).error.code).toBe('INVALID_CURSOR');
  });

  it('hides internal errors when the database is unreachable', async () => {
    const unreachable = createMongoClient(
      'mongodb://127.0.0.1:1/?directConnection=true&serverSelectionTimeoutMS=200',
    );
    try {
      const down = createBrainTestApp({
        consumers: createConsumersService(openOnFirstUse(unreachable.db('x'))),
      });
      const res = await asAdmin(down).get('/api/v1/consumers').query({ specifier: 'shell/ui' });
      expect(res.status).toBe(500);
      expect(errorResponseSchema.parse(res.body).error).toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      });
    } finally {
      await unreachable.close();
    }
  });
});
