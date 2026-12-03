import type { Express } from 'express';
import type { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consumersResponseSchema } from '../../src/api/consumers/schemas.js';
import { impactResponseSchema } from '../../src/api/repos/schemas.js';
import { BrainStore, openOnFirstUse } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createConsumersService } from '../../src/services/consumers.js';
import { createImpactService } from '../../src/services/impact.js';
import { asAdmin, createBrainTestApp } from '../helpers/app.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';

// The host loads three remotes. Repos are added over time; what a host PR can see changes at
// each step, and the response has to say so (architecture: Edge cases).
type Remote = 'cart' | 'catalog' | 'account';
// Catalog's federation name is `remote`, not `catalog`: the linker matches on that.
const CONTAINER: Record<Remote, string> = { cart: 'cart', catalog: 'remote', account: 'account' };
const DECLARED = Object.values(CONTAINER);

describe('coverage as repos are added', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  /** Host main is scanned with the given remotes tracked, then a host PR renames a prop. */
  async function world(
    name: string,
    tracked: readonly Remote[],
    remoteFiles: (repo: Remote) => Record<string, string> = (repo) =>
      mfeRemote(CONTAINER[repo], ['Button'], true),
  ): Promise<Express> {
    const db = client.db(name);
    const store = await BrainStore.open(db);
    const save = async (repoId: string, files: Record<string, string>, commitSha: string) => {
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha, stack: profile, result });
    };
    await save('host', mfeHost(['Button'], DECLARED), 'main');
    for (const repo of tracked) await save(repo, remoteFiles(repo), 'main');
    await store.rebuildReverseIndex();
    await save(
      'host',
      {
        ...mfeHost(['Button'], DECLARED),
        'src/ui.jsx': 'export function Button({ text }) { return <button>{text}</button>; }\n',
      },
      'pr',
    );
    const getStore = openOnFirstUse(db);
    return createBrainTestApp({
      impact: createImpactService(getStore),
      consumers: createConsumersService(getStore),
    });
  }

  it('day 0, only host: nothing can be checked, and the result says so without calling it a verdict', async () => {
    const app = await world('day0', []);
    const res = await asAdmin(app).get('/api/v1/repos/host/impact');
    expect(res.status).toBe(200);
    const body = impactResponseSchema.parse(res.body);
    if (!body.comparable) throw new Error('expected comparable versions');
    // The verdict is untouched; the warning is separate and cannot be missed.
    expect(body.verdict).toBe('safe');
    expect(body.counts).toEqual({
      'breaks-now': 0,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 0,
    });
    const { fileClasses, scan, ...rest } = body.coverage;
    // Everything the scan was given was read, and nothing is unsupported in this fixture.
    expect(scan).toMatchObject({ notFullyRead: 0, partialRepos: [] });
    expect(scan?.files).toBeGreaterThan(0);
    // Host has no tests, stories or suites; its files are all production code.
    expect(fileClasses).toMatchObject({ test: 0, story: 0, e2e: 0 });
    expect(fileClasses?.production).toBeGreaterThan(0);
    expect(rest).toEqual({
      trackedRepos: ['host'],
      consumerRepos: [],
      unresolvedRemotes: [
        { container: 'account', declaredBy: ['host'] },
        { container: 'cart', declaredBy: ['host'] },
        { container: 'remote', declaredBy: ['host'] },
      ],
    });
    expect(body.warnings.map((w) => w.code)).toEqual([
      'NO_CONSUMERS_TRACKED',
      'UNRESOLVED_REMOTES',
    ]);
    expect(body.warnings[0]?.message).toMatch(/^Only host is tracked/);

    const consumers = consumersResponseSchema.parse(
      (await asAdmin(app).get('/api/v1/consumers').query({ specifier: 'shell/ui', name: 'Button' }))
        .body,
    );
    expect(consumers.consumers).toEqual([]);
    expect(consumers.warnings.map((w) => w.code)).toEqual([
      'NO_CONSUMERS_TRACKED',
      'UNRESOLVED_REMOTES',
    ]);
  });

  it('day 2, cart added: cart is checked, and the remotes still missing are named', async () => {
    const app = await world('day2', ['cart']);
    const body = impactResponseSchema.parse(
      (await asAdmin(app).get('/api/v1/repos/host/impact')).body,
    );
    if (!body.comparable) throw new Error('expected comparable versions');
    expect(body.verdict).toBe('breaks-now');
    const hit = body.changes.flatMap((c) => c.consumers.map((k) => k.repo));
    expect([...new Set(hit)]).toEqual(['cart']);
    expect(body.coverage.trackedRepos).toEqual(['cart', 'host']);
    expect(body.coverage.consumerRepos).toEqual(['cart']);
    expect(body.coverage.unresolvedRemotes.map((r) => r.container)).toEqual(['account', 'remote']);
    // Consumers exist, so only the unresolved-remotes warning remains.
    expect(body.warnings.map((w) => w.code)).toEqual(['UNRESOLVED_REMOTES']);
    expect(body.warnings[0]?.message).toContain('2 remotes');
  });

  it('day 4, catalog and account added together: everything is tracked and nothing is warned about', async () => {
    const app = await world('day4', ['cart', 'catalog', 'account']);
    const body = impactResponseSchema.parse(
      (await asAdmin(app).get('/api/v1/repos/host/impact')).body,
    );
    if (!body.comparable) throw new Error('expected comparable versions');
    const hit = body.changes.flatMap((c) => c.consumers.map((k) => k.repo));
    expect([...new Set(hit)].sort()).toEqual(['account', 'cart', 'catalog']);
    expect(body.coverage.consumerRepos).toEqual(['account', 'cart', 'catalog']);
    expect(body.coverage.unresolvedRemotes).toEqual([]);
    expect(body.warnings).toEqual([]);

    const consumers = consumersResponseSchema.parse(
      (await asAdmin(app).get('/api/v1/consumers').query({ specifier: 'shell/ui', name: 'Button' }))
        .body,
    );
    expect(consumers.consumers.map((c) => c.repo)).toEqual(['account', 'cart', 'catalog']);
    expect(consumers.warnings).toEqual([]);
  });

  it('a repo that uses the host only in a story is still a tracked consumer, and breaks tests', async () => {
    // The use moves from src/App.jsx to a story: code that does not ship, but still a consumer.
    const app = await world('stories-only', ['cart'], (repo) => {
      const { 'src/App.jsx': app, ...rest } = mfeRemote(CONTAINER[repo], ['Button']);
      return { ...rest, 'src/App.stories.jsx': app ?? '' };
    });
    const body = impactResponseSchema.parse(
      (await asAdmin(app).get('/api/v1/repos/host/impact')).body,
    );
    if (!body.comparable) throw new Error('expected comparable versions');
    expect(body.coverage.consumerRepos).toEqual(['cart']);
    // No NO_CONSUMERS_TRACKED: cart is a consumer, even though it only uses the host in a story.
    expect(body.warnings.map((w) => w.code)).not.toContain('NO_CONSUMERS_TRACKED');
    const usages = body.changes.flatMap((c) => c.consumers.flatMap((k) => k.usages));
    expect(usages.length).toBeGreaterThan(0);
    expect(usages.every((u) => u.verdict === 'breaks-tests' && u.scope === 'story')).toBe(true);
    expect(body.verdict).toBe('breaks-tests');
    expect(body.counts['breaks-now']).toBe(0);
    expect(body.counts['breaks-tests']).toBeGreaterThan(0);
    // The story is counted as a story, in the repo that holds it.
    expect(body.coverage.fileClasses?.story).toBe(1);
    expect(body.coverage.fileClasses?.production).toBeGreaterThan(0);
  });

  it('says so when a tracked repo has a file it could not read, so a quiet answer is not read as a full one', async () => {
    const app = await world('partial-scan', ['cart'], (repo) => ({
      ...mfeRemote(CONTAINER[repo], ['Button'], true),
      // A file the parser cannot read: the repo counts as not fully scanned.
      'src/Broken.jsx': 'export const = <div>;\n',
    }));
    const body = impactResponseSchema.parse(
      (await asAdmin(app).get('/api/v1/repos/host/impact')).body,
    );
    if (!body.comparable) throw new Error('expected comparable versions');
    const cart = body.coverage.scan?.partialRepos.find((r) => r.repoId === 'cart');
    expect(cart?.notFullyRead).toBeGreaterThan(0);
    expect(body.coverage.scan?.files).toBeGreaterThan(0);
    expect(body.coverage.scan?.notFullyRead).toBe(cart?.notFullyRead);
    const warning = body.warnings.find((w) => w.code === 'PARTIAL_SCAN');
    expect(warning?.message).toMatch(/could not be fully read/);
    expect(warning?.message).toMatch(/cart/);
    // The verdict is untouched: the warning is separate, as for the other coverage gaps.
    expect(body.verdict).toBe('breaks-now');
    // A repo that was read in full is not listed.
    expect(body.coverage.scan?.partialRepos.map((r) => r.repoId)).not.toContain('host');
  });
});
