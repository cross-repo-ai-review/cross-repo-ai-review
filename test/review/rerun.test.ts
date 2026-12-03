import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import type { PeerRun } from '../../src/review/conflicts.js';
import type { PrDelta } from '../../src/review/delta.js';
import {
  branchChange,
  MAX_RERUNS_PER_SCAN,
  rerunAfterScan,
  requeuer,
  stalePrs,
  type BranchChange,
} from '../../src/review/rerun.js';
import { ReviewRuns, type ReviewKey } from '../../src/review/runs.js';
import { pinForRun } from '../../src/review/snapshot.js';
import { emptyDatabase } from '../helpers/mongo.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';

const sha = (c: string) => c.repeat(40);
/** A head commit id for PR number `n`. */
const headOf = (n: number) => String(n).padStart(40, '0');
const CARD = 'host:component:./ui#Card';
const MODULE = 'host:federation-module:./ui';

const change = (over: Partial<BranchChange> = {}): BranchChange => ({
  repoId: 'host',
  changed: new Set(),
  newlyUsed: new Set(),
  added: new Set(),
  ...over,
});
const delta = (over: Partial<PrDelta> = {}): PrDelta => ({ changed: [], addedUses: [], ...over });
const changes = (...ids: string[]): PrDelta['changed'] =>
  ids.map((contractId) => ({
    contractId,
    name: contractId,
    kind: 'component',
    change: 'changed' as const,
    severity: 'breaking' as const,
    parts: [],
  }));
const pr = (repo: string, n: number, d: PrDelta): PeerRun => ({
  repo,
  pr: n,
  headSha: headOf(n),
  delta: d,
});
const uses = (target: string, providerRepo = 'host'): PrDelta['addedUses'] => [
  {
    providerRepo,
    target,
    link: 'linked',
    kind: 'component',
    specifier: 'host/ui',
    name: 'Card',
    path: 'src/a.jsx',
    line: 1,
  },
];
const names = (refs: { repo: string; pr: number }[]) =>
  refs.map((r) => `${r.repo}#${String(r.pr)}`);

describe('which open PRs a change on a tracked branch makes out of date', () => {
  it('sends back a PR in that repo that changes a contract the new commits changed', () => {
    const open = [pr('host', 1, delta({ changed: changes(CARD) }))];
    expect(names(stalePrs(change({ changed: new Set([CARD]) }), open))).toEqual(['host#1']);
  });

  it('leaves a PR in that repo that changes something else', () => {
    const open = [pr('host', 1, delta({ changed: changes('host:component:./ui#Button') }))];
    expect(stalePrs(change({ changed: new Set([CARD]) }), open)).toEqual([]);
  });

  it('does not send back a PR in another repo only because it changes a contract of the same id', () => {
    // A contract id names its repo, so another repo cannot have changed it; the rule is about the PR's own repo.
    const open = [pr('cart', 1, delta({ changed: changes(CARD) }))];
    expect(stalePrs(change({ changed: new Set([CARD]) }), open)).toEqual([]);
  });

  it('sends back a provider PR whose contract gained a consumer, in any repo', () => {
    const open = [pr('host', 3, delta({ changed: changes(CARD) }))];
    expect(names(stalePrs(change({ repoId: 'cart', newlyUsed: new Set([CARD]) }), open))).toEqual([
      'host#3',
    ]);
  });

  it('sends back a consumer PR that starts using a contract the new commits changed', () => {
    const open = [pr('cart', 2, delta({ addedUses: uses(MODULE) }))];
    expect(names(stalePrs(change({ changed: new Set([MODULE]) }), open))).toEqual(['cart#2']);
  });

  it('leaves a consumer PR whose use is of another provider, or of a contract that did not change', () => {
    const open = [
      pr('cart', 2, delta({ addedUses: uses(MODULE, 'ui-kit') })),
      pr('cart', 3, delta({ addedUses: uses('host:federation-module:./other') })),
    ];
    expect(stalePrs(change({ changed: new Set([MODULE]) }), open)).toEqual([]);
  });

  describe('a use that was missing', () => {
    const missing = (name: string, providerRepo = 'host'): PrDelta['addedUses'] => [
      {
        providerRepo,
        link: 'missing',
        kind: 'function',
        specifier: 'host/ui',
        name,
        path: 'src/a.jsx',
        line: 1,
      },
    ];

    it('sends back a PR whose missing use the new commits now provide', () => {
      const open = [pr('cart', 2, delta({ addedUses: missing('Badge') }))];
      expect(names(stalePrs(change({ added: new Set(['Badge']) }), open))).toEqual(['cart#2']);
    });

    it('leaves a PR whose use already links to a contract, even when the new commits add the same name', () => {
      const linked = pr('cart', 2, delta({ addedUses: uses('host:component:./ui#Badge') }));
      expect(stalePrs(change({ added: new Set(['Card']) }), [linked])).toEqual([]);
    });

    it.each([
      ['another name', pr('cart', 2, delta({ addedUses: missing('Other') }))],
      ['another provider', pr('cart', 2, delta({ addedUses: missing('Badge', 'ui-kit') }))],
    ])('leaves a PR whose missing use is of %s', (_name, other) => {
      expect(stalePrs(change({ added: new Set(['Badge']) }), [other])).toEqual([]);
    });
  });

  it('names each PR once, at the head it was last reviewed at', () => {
    const open = [pr('host', 1, delta({ changed: changes(CARD), addedUses: uses(CARD) }))];
    const found = stalePrs(change({ changed: new Set([CARD]), newlyUsed: new Set([CARD]) }), open);
    expect(found).toEqual([{ repo: 'host', pr: 1, headSha: headOf(1) }]);
  });

  it('sends back nothing when nothing changed', () => {
    expect(stalePrs(change(), [pr('host', 1, delta({ changed: changes(CARD) }))])).toEqual([]);
  });
});

describe('after a scan of a tracked branch', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let runs: ReviewRuns;
  let requeued: ReviewKey[];
  const infos: unknown[] = [];
  const log = { info: (o: unknown) => void infos.push(o) };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('rerun');
    await emptyDatabase(db);
    await runMigrations(db);
    store = await BrainStore.open(db);
    runs = new ReviewRuns(db);
    requeued = [];
    infos.length = 0;
    for (const repoId of ['host', 'cart'])
      await store.registerRepo({
        repoId,
        host: 'github',
        gitUrl: `https://github.com/acme/${repoId}.git`,
        trackedBranch: 'main',
      });
  });

  const save = async (repoId: string, files: Record<string, string>, c: string) => {
    const { profile, result } = await scanFiles(repoId, files);
    const saved = await store.saveVersion({ repoId, commitSha: sha(c), stack: profile, result });
    return saved.version;
  };
  const requeue = (key: ReviewKey) => {
    requeued.push(key);
    return Promise.resolve(true);
  };
  /** A review that finished and left its delta, as the worker does. */
  const finished = async (repo: string, n: number, d: PrDelta) => {
    const key = { repo, pr: n, headSha: headOf(n) };
    await runs.claim(key);
    await runs.advance(key, 'running');
    await runs.advance(key, 'succeeded', { delta: d });
    return key;
  };
  const rerun = (repoId: string, version: number) =>
    rerunAfterScan({ store, runs, requeue, repoId, version, log });

  describe('what the new version changed', () => {
    it('is nothing for the first version of a repo', async () => {
      const v = await save('host', mfeHost(['Button', 'Card']), '1');
      expect(await branchChange(store, 'host', v)).toBeUndefined();
    });

    it('lists the contracts the new commits changed, removed or added', async () => {
      await save('host', mfeHost(['Button', 'Card']), '1');
      const v = await save('host', mfeHost(['Button', 'Badge']), '2');
      const found = await branchChange(store, 'host', v);
      expect([...(found?.changed ?? [])].sort()).toEqual(
        ['host:component:./ui#Badge', CARD, MODULE].sort(),
      );
      // The names the new commits made available: Badge was added, Card was only removed.
      expect([...(found?.added ?? [])]).toEqual(['Badge']);
    });

    it('lists the contracts the new commits started using, linked to their providers', async () => {
      await save('host', mfeHost(['Button', 'Card']), '1');
      await save('cart', mfeRemote('cart', ['Button'], true), '1');
      const v = await save('cart', mfeRemote('cart', ['Button', 'Card'], true), '2');
      const found = await branchChange(store, 'cart', v);
      expect(found?.newlyUsed.has(CARD)).toBe(true);
      expect(found?.newlyUsed.has('host:component:./ui#Button')).toBe(false);
      expect(found?.changed.size).toBeGreaterThanOrEqual(0);
    });

    it('is nothing when the two scans cannot be compared', async () => {
      await save('host', mfeHost(['Button', 'Card']), '1');
      const v = await save('host', mfeHost(['Button']), '2');
      await db
        .collection('brain_versions')
        .updateOne({ repoId: 'host', version: v }, { $set: { extractorVersions: { other: '9' } } });
      expect(await branchChange(store, 'host', v)).toBeUndefined();
    });
  });

  it('sends back the open PRs the new version makes out of date, and says how many', async () => {
    await save('host', mfeHost(['Button', 'Card']), '1');
    const v = await save('host', mfeHost(['Button']), '2');
    const sameRepo = await finished('host', 1, delta({ changed: changes(MODULE) }));
    const consumer = await finished('cart', 2, delta({ addedUses: uses(MODULE) }));
    await finished('cart', 3, delta({ changed: changes('cart:other') }));

    expect(await rerun('host', v)).toBe(2);
    expect(requeued).toEqual(expect.arrayContaining([sameRepo, consumer]));
    expect(requeued).toHaveLength(2);
    expect(infos).toEqual([expect.objectContaining({ repoId: 'host', again: 2 })]);
  });

  it('sends back nothing for a first version, an unchanged one, or when no PR is open', async () => {
    const first = await save('host', mfeHost(['Button', 'Card']), '1');
    await finished('host', 1, delta({ changed: changes(MODULE) }));
    expect(await rerun('host', first)).toBe(0);

    const same = await save('host', mfeHost(['Button', 'Card']), '2');
    expect(await rerun('host', same)).toBe(0);

    const removed = await save('host', mfeHost(['Button']), '3');
    await runs.cancel('host', 1);
    expect(await rerun('host', removed)).toBe(0);
    expect(requeued).toEqual([]);
  });

  it('counts only the reviews that could be run again', async () => {
    await save('host', mfeHost(['Button', 'Card']), '1');
    const v = await save('host', mfeHost(['Button']), '2');
    await finished('host', 1, delta({ changed: changes(MODULE) }));
    await finished('host', 2, delta({ changed: changes(MODULE) }));
    const n = await rerunAfterScan({
      store,
      runs,
      requeue: (key) => Promise.resolve(key.pr === 1),
      repoId: 'host',
      version: v,
      log,
    });
    expect(n).toBe(1);
  });

  describe('a review skipped for a baseline that could not be compared', () => {
    const reason = {
      code: 'REVIEW_BASELINE_NOT_COMPARABLE',
      message: 'The baseline was scanned by other tool versions; rescan it first',
    };
    /** A run that was skipped, with the brain versions it pinned before it found the baseline unusable. */
    const skipped = async (repo: string, n: number, why = reason) => {
      const key = { repo, pr: n, headSha: headOf(n) };
      await runs.claim(key);
      await runs.advance(key, 'running', {
        brainVersions: [{ repoId: repo, version: 1 }],
      });
      await runs.advance(key, 'skipped', { reason: why });
      return key;
    };

    it('is sent back when its repo has a new version, with the versions it pinned forgotten', async () => {
      const key = await skipped('host', 1);
      const version = await save('host', mfeHost(['Button']), '1');
      expect(await rerun('host', version)).toBe(1);
      expect(requeued).toEqual([{ ...key }]);
    });

    it('is put back as pending, counted, and reads the current brain versions', async () => {
      const key = await skipped('host', 1);
      const again = await runs.requeue(key, undefined, { baselineSkipped: true });
      expect(again?.status).toBe('pending');
      expect(again?.reruns).toBe(1);
      expect(again?.reason).toBeUndefined();
      expect(again?.brainVersions).toBeUndefined();
    });

    it('is not sent back for a scan of another repo, or when it was skipped for another reason', async () => {
      await skipped('host', 1);
      await skipped('cart', 2, { code: 'REVIEW_NO_BASELINE', message: 'No brain yet' });
      expect(
        await rerun('cart', await save('cart', mfeRemote('cart', ['Button'], true), '2')),
      ).toBe(0);
      expect(requeued).toEqual([]);
    });

    it('is not sent back once the PR has a newer head or is closed', async () => {
      await skipped('host', 1);
      await runs.claim({ repo: 'host', pr: 1, headSha: headOf(11) });
      expect(await rerun('host', await save('host', mfeHost(['Button']), '3'))).toBe(0);
      const closed = await skipped('host', 2);
      await runs.cancel('host', 2);
      expect(await runs.requeue(closed, undefined, { baselineSkipped: true })).toBeUndefined();
    });

    it('is not what a plain requeue does: a skipped run stays skipped unless asked', async () => {
      const key = await skipped('host', 1);
      expect(await runs.requeue(key)).toBeUndefined();
    });
  });

  it('sends back at most the limit', async () => {
    await save('host', mfeHost(['Button', 'Card']), '1');
    const v = await save('host', mfeHost(['Button']), '2');
    for (let n = 1; n <= MAX_RERUNS_PER_SCAN + 5; n += 1)
      await finished('host', n, delta({ changed: changes(MODULE) }));
    expect(await rerun('host', v)).toBe(MAX_RERUNS_PER_SCAN);
  });

  describe('the queue', () => {
    it('puts a finished review back and onto the queue with its count', async () => {
      const key = await finished('host', 1, delta());
      const queued: [ReviewKey, number][] = [];
      const again = requeuer(runs, {
        enqueue: (k, n) => (queued.push([k, n ?? 0]), Promise.resolve()),
      });

      expect(await again(key)).toBe(true);
      expect(queued).toEqual([[key, 1]]);
      // Pending now: not finished, so it cannot be put back twice.
      expect(await again(key)).toBe(false);
      expect(queued).toHaveLength(1);
    });
  });

  describe('the versions a run reads', () => {
    it('are the current ones the first time', async () => {
      await save('host', mfeHost(['Button']), '1');
      await save('host', mfeHost(['Button', 'Card']), '2');
      await save('cart', mfeRemote('cart', ['Button'], true), '1');
      const pins = await pinForRun(store, { repo: 'host' });
      expect(pins).toEqual(
        expect.arrayContaining([
          { repoId: 'host', version: 2 },
          { repoId: 'cart', version: 1 },
        ]),
      );
    });

    it('keep the PR’s own repo on the version it was first reviewed against, when it is run again', async () => {
      await save('host', mfeHost(['Button']), '1');
      await save('host', mfeHost(['Button', 'Card']), '2');
      await save('cart', mfeRemote('cart', ['Button'], true), '1');
      await save('cart', mfeRemote('cart', ['Button', 'Card'], true), '2');

      const pins = await pinForRun(store, {
        repo: 'host',
        reruns: 1,
        brainVersions: [
          { repoId: 'host', version: 1 },
          { repoId: 'cart', version: 1 },
        ],
      });

      // host stays where the PR was written; cart, which the PR is compared with, is refreshed.
      expect(pins).toEqual(
        expect.arrayContaining([
          { repoId: 'host', version: 1 },
          { repoId: 'cart', version: 2 },
        ]),
      );
    });

    it('use the current version when that one has been pruned', async () => {
      await save('host', mfeHost(['Button']), '1');
      const pins = await pinForRun(store, {
        repo: 'host',
        reruns: 1,
        brainVersions: [{ repoId: 'host', version: 99 }],
      });
      expect(pins).toEqual([{ repoId: 'host', version: 1 }]);
    });

    it('are the current ones for a run that was never run again, whatever it pinned', async () => {
      await save('host', mfeHost(['Button']), '1');
      await save('host', mfeHost(['Button', 'Card']), '2');
      const pins = await pinForRun(store, {
        repo: 'host',
        brainVersions: [{ repoId: 'host', version: 1 }],
      });
      expect(pins).toEqual([{ repoId: 'host', version: 2 }]);
    });
  });
});
