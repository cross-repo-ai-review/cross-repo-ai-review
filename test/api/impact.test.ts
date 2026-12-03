import type { Express } from 'express';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { impactResponseSchema } from '../../src/api/repos/schemas.js';
import { errorResponseSchema } from '../../src/api/schemas/error.js';
import { BrainStore, openOnFirstUse } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createImpactService } from '../../src/services/impact.js';
import { asAdmin, createBrainTestApp } from '../helpers/app.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';

// Host v1 is what the reverse index was built from; v2 is a proposed change, saved without
// rebuilding the index, as `pnpm scan:local --no-index` does.
describe('GET /api/v1/repos/{repoId}/impact', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let app: Express;

  const save = async (repoId: string, files: Record<string, string>, commitSha: string) => {
    const { profile, result } = await scanFiles(repoId, files);
    return store.saveVersion({ repoId, commitSha, stack: profile, result });
  };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    db = client.db('impact-api');
    store = await BrainStore.open(db);
    await save('host', mfeHost(['Button', 'Card']), 'main');
    await save('cart', mfeRemote('cart', ['Button']), 'main');
    await save('account', mfeRemote('account', ['Button', 'Card']), 'main');
    await store.rebuildReverseIndex();
    // The proposed change: Card is removed and Button's `label` prop becomes `text`.
    await save(
      'host',
      {
        ...mfeHost([]),
        'src/ui.jsx': 'export function Button({ text }) { return <button>{text}</button>; }\n',
      },
      'pr',
    );
    app = createBrainTestApp({ impact: createImpactService(openOnFirstUse(db)) });
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  const get = (repoId: string, query: Record<string, string> = {}) =>
    asAdmin(app).get(`/api/v1/repos/${repoId}/impact`).query(query);

  it('lists the consumer call sites the change breaks, with the reasons', async () => {
    const res = await get('host');
    expect(res.status).toBe(200);
    const body = impactResponseSchema.parse(res.body);
    if (!body.comparable) throw new Error('expected comparable versions');
    expect(body).toMatchObject({
      base: { version: 1, commitSha: 'main' },
      head: { version: 2, commitSha: 'pr' },
      consumersBuiltAgainst: 1,
      verdict: 'breaks-now',
    });

    const card = body.changes.find((c) => c.contractId === 'host:component:./ui#Card');
    expect(card).toMatchObject({ change: 'removed', severity: 'breaking' });
    expect(card?.consumers.map((c) => c.repo)).toEqual(['account']);

    const button = body.changes.find((c) => c.contractId === 'host:component:./ui#Button');
    expect(button?.changes.map((c) => `${c.part} ${c.name} ${c.change}`)).toEqual([
      'prop label removed',
      'prop text added',
    ]);
    expect(
      button?.consumers.map((c) => [c.repo, c.usages.map((u) => [u.line, u.verdict, u.reasons])]),
    ).toEqual([
      [
        'account',
        [
          [
            2,
            'breaks-now',
            [
              'does not pass prop text, which is now required',
              'passes prop label, which was removed',
            ],
          ],
        ],
      ],
      [
        'cart',
        [
          [
            2,
            'breaks-now',
            [
              'does not pass prop text, which is now required',
              'passes prop label, which was removed',
            ],
          ],
        ],
      ],
    ]);
  });

  it('compares any two versions it is given', async () => {
    const same = impactResponseSchema.parse((await get('host', { base: '1', head: '1' })).body);
    expect(same.comparable && same.changes).toEqual([]);
    expect(same.comparable && same.verdict).toBe('safe');
  });

  it('defaults the base to the previous version when the index does not cover the repo', async () => {
    await save('fresh', mfeHost(['Button']), 'one');
    await save('fresh', mfeHost(['Button', 'Card']), 'two');
    const body = impactResponseSchema.parse((await get('fresh')).body);
    expect(body).toMatchObject({
      base: { version: 1 },
      head: { version: 2 },
      consumersBuiltAgainst: null,
    });
    expect(body.comparable && body.verdict).toBe('safe');
  });

  it('reports versions made by different extractors as not comparable', async () => {
    const latest = await store.latestVersion('cart');
    if (latest === undefined) throw new Error('cart has no version');
    await store.saveVersion({
      repoId: 'cart',
      commitSha: 'upgraded',
      stack: latest.stack,
      result: { ...latest, extractorVersions: { ...latest.extractorVersions, react: '9.9.9' } },
    });
    const body = impactResponseSchema.parse((await get('cart')).body);
    expect(body).toMatchObject({
      comparable: false,
      mismatches: ['react: 1.2.0 → 9.9.9'],
    });
  });

  it('returns 404 for an unknown repo or version and 400 for an invalid version', async () => {
    const unknown = await get('nope');
    expect(unknown.status).toBe(404);
    expect(errorResponseSchema.parse(unknown.body).error.code).toBe('REPO_NOT_FOUND');
    const missing = await get('host', { head: '7' });
    expect(missing.status).toBe(404);
    expect(errorResponseSchema.parse(missing.body).error.code).toBe('VERSION_NOT_FOUND');
    const invalid = await get('host', { base: '0' });
    expect(invalid.status).toBe(400);
    expect(errorResponseSchema.parse(invalid.body).error.code).toBe('VALIDATION_FAILED');
  });
});
