import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { CheckInput, GitHostAdapter, ReviewPublisher } from '../../src/hosts/types.js';
import { createLogger } from '../../src/lib/logger.js';
import type { GateSettings } from '../../src/review/gate.js';
import { ReviewRuns } from '../../src/review/runs.js';
import { endTimedOutChecks } from '../../src/review/timeout.js';
import { emptyDatabase } from '../helpers/mongo.js';

const MIN = 60_000;
const T0 = new Date('2026-11-18T12:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * MIN);
const HEAD = 'a'.repeat(40);

const gate = (over: Partial<GateSettings> = {}): GateSettings => ({
  mode: 'blocking',
  failOn: ['breaks_now'],
  atRisk: 'warn',
  staleBrain: 'use_last_good',
  timeoutMinutes: 15,
  onTimeout: 'open',
  overrideLabel: 'cross-repo-ack',
  ...over,
});

describe('ending the check of a review that got no verdict in time', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let runs: ReviewRuns;
  let brain: BrainStore;
  let posted: { headSha: string; repoId: string; check: CheckInput }[];
  let failPosting: boolean;
  let gates: Record<string, GateSettings | Error>;
  const logger = createLogger('silent');

  const publisher = {
    setCheck: vi.fn((target: { repo: { repoId: string }; headSha: string }, check: CheckInput) => {
      if (failPosting) return Promise.reject(new Error('GitHub is down'));
      posted.push({ headSha: target.headSha, repoId: target.repo.repoId, check });
      return Promise.resolve({ checkId: 1, action: 'created' as const });
    }),
  } as unknown as ReviewPublisher;
  const hosts = new GitHosts([
    {
      id: 'github',
      assertRepoUrl: () => undefined,
      cloneAccess: () => Promise.reject(new Error('unused')),
      headOf: () => Promise.resolve(HEAD),
      publisher,
    } satisfies GitHostAdapter,
    {
      id: 'plain',
      assertRepoUrl: () => undefined,
      cloneAccess: () => Promise.reject(new Error('unused')),
      headOf: () => Promise.resolve(HEAD),
    } satisfies GitHostAdapter,
  ]);

  const sweep = (minutes: number) =>
    endTimedOutChecks({
      runs,
      store: () => Promise.resolve(brain),
      hosts,
      gateOf: (repoId) => {
        const g = gates[repoId] ?? gate();
        return g instanceof Error ? Promise.reject(g) : Promise.resolve(g);
      },
      logger,
      now: () => at(minutes),
    });
  const claim = async (repo: string, pr: number, minutes = 0, headSha = HEAD) => {
    const key = { repo, pr, headSha };
    await runs.claim(key, { now: at(minutes) });
    return key;
  };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('gate-timeout');
    await emptyDatabase(db);
    brain = await BrainStore.open(db);
    runs = new ReviewRuns(db);
    posted = [];
    failPosting = false;
    gates = {};
    for (const [repoId, host] of [
      ['host', 'github'],
      ['cart', 'github'],
      ['loose', 'plain'],
    ] as const)
      await brain.registerRepo({
        repoId,
        host,
        gitUrl: `https://github.com/acme/${repoId}.git`,
        trackedBranch: 'main',
      });
  });

  it('ends the check of a blocking review that waited past its limit, on the head it was for, neutral by default', async () => {
    await claim('host', 7);
    const report = await sweep(16);
    expect(report).toEqual({ ended: 1, looked: 1 });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ headSha: HEAD, repoId: 'host' });
    expect(posted[0]?.check).toMatchObject({
      state: 'completed',
      conclusion: 'neutral',
      title: 'Not reviewed in time',
    });
    expect(posted[0]?.check.summary).toContain('15 minutes');
  });

  it('fails the check instead when the gate says closed', async () => {
    gates.host = gate({ onTimeout: 'closed' });
    await claim('host', 7);
    await sweep(16);
    expect(posted[0]?.check).toMatchObject({ conclusion: 'failure' });
  });

  it('waits the limit of the repo’s own gate', async () => {
    gates.host = gate({ timeoutMinutes: 30 });
    gates.cart = gate({ timeoutMinutes: 2 });
    await claim('host', 7);
    await claim('cart', 8);
    await sweep(16);
    expect(posted.map((p) => p.repoId)).toEqual(['cart']);
    await sweep(31);
    expect(posted.map((p) => p.repoId)).toEqual(['cart', 'host']);
  });

  it('does nothing before the limit, and nothing for a run younger than the shortest wait', async () => {
    await claim('host', 7);
    expect(await sweep(14)).toEqual({ ended: 0, looked: 1 });
    expect(await sweep(0.5)).toEqual({ ended: 0, looked: 0 });
    expect(posted).toEqual([]);
  });

  it('leaves an advisory repo alone: its check cannot hold a merge', async () => {
    gates.host = gate({ mode: 'advisory' });
    await claim('host', 7);
    expect((await sweep(120)).ended).toBe(0);
    expect(posted).toEqual([]);
    expect((await runs.get({ repo: 'host', pr: 7, headSha: HEAD }))?.timedOutAt).toBeUndefined();
  });

  it('ends a run that is still queued or waiting for the brain, which has no check at all yet', async () => {
    const key = await claim('host', 7);
    await runs.advance(key, 'waiting');
    await sweep(16);
    expect(posted).toHaveLength(1);
  });

  it('does it once, and keeps the run open so its own result can replace the check', async () => {
    const key = await claim('host', 7);
    await sweep(16);
    expect(await sweep(40)).toMatchObject({ ended: 0 });
    expect(posted).toHaveLength(1);
    const run = await runs.get(key);
    expect(run?.status).toBe('pending');
    expect(run?.timedOutAt).toEqual(at(16));
  });

  it('does not touch a run that finished, was superseded, or whose PR was closed', async () => {
    const done = await claim('host', 1);
    await runs.advance(done, 'running');
    await runs.advance(done, 'succeeded');
    await claim('host', 2, 0, 'b'.repeat(40));
    await claim('host', 2, 1, 'c'.repeat(40));
    await claim('cart', 3);
    await runs.cancel('cart', 3);
    const report = await sweep(60);
    expect(report.ended).toBe(1);
    expect(posted[0]).toMatchObject({ headSha: 'c'.repeat(40), repoId: 'host' });
  });

  it('counts the wait of a review run again from when it was queued again, not from the first claim', async () => {
    const key = await claim('host', 7);
    await runs.advance(key, 'running');
    await runs.advance(key, 'succeeded');
    await sweep(16);
    expect(posted).toEqual([]);
    const again = await runs.requeue(key, at(100));
    expect(again?.waitingSince).toEqual(at(100));
    expect(await sweep(105)).toMatchObject({ ended: 0 });
    expect(await sweep(116)).toMatchObject({ ended: 1 });
  });

  it('forgets an earlier timeout when the review is run again, so it can be ended again', async () => {
    const key = await claim('host', 7);
    await sweep(16);
    expect((await runs.get(key))?.timedOutAt).toBeDefined();
    await runs.advance(key, 'running');
    await runs.advance(key, 'succeeded');
    await runs.requeue(key, at(100));
    expect((await runs.get(key))?.timedOutAt).toBeUndefined();
    await sweep(116);
    expect(posted).toHaveLength(2);
  });

  it('tries again at the next sweep when the host could not take the check', async () => {
    const key = await claim('host', 7);
    failPosting = true;
    expect((await sweep(16)).ended).toBe(0);
    expect((await runs.get(key))?.timedOutAt).toBeUndefined();
    failPosting = false;
    expect((await sweep(17)).ended).toBe(1);
    expect(posted).toHaveLength(1);
  });

  it('carries on with the other runs when one cannot be handled', async () => {
    gates.host = new Error('the database is slow');
    await claim('host', 7);
    await claim('cart', 8);
    await claim('loose', 9);
    const report = await sweep(16);
    expect(report).toEqual({ ended: 1, looked: 3 });
    expect(posted.map((p) => p.repoId)).toEqual(['cart']);
  });

  it('does not post twice when two sweeps run at once', async () => {
    await claim('host', 7);
    await Promise.all([sweep(16), sweep(16)]);
    expect(posted).toHaveLength(1);
  });
});
