import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { agentFindingSchema, fingerprintOf, type AgentFinding } from '../../src/review/findings.js';
import { Findings } from '../../src/review/findings-store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const key = (head = 1, pr = 7) => ({ repo: 'host', pr, headSha: sha(head) });
const versions = [
  { repoId: 'host', version: 3 },
  { repoId: 'cart', version: 2 },
];
const finding = (over: Record<string, unknown> = {}): AgentFinding =>
  agentFindingSchema.parse({
    category: 'cross_repo_breaking',
    severity: 'medium',
    title: 'Card removed',
    contractId: 'host:./ui#Card',
    provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
    consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
    reason: 'Removed.',
    ...over,
  });

describe('findings store', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: Findings;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('findings');
    await emptyDatabase(db);
    await runMigrations(db);
    store = new Findings(db);
  });

  const save = (findings: AgentFinding[], head = 1, now = new Date()) =>
    store.saveForRun({ key: key(head), brainVersions: versions, findings, verified: true, now });

  it('stores a run’s findings with the fingerprint, snapshot and key, worst first', async () => {
    const low = finding({ severity: 'low', contractId: 'host:./ui#Badge', title: 'Badge changed' });
    const high = finding({ severity: 'high' });
    expect(await save([low, high])).toBe(2);

    const stored = await store.listForRun(key());
    expect(stored.map((f) => f.severity)).toEqual(['high', 'low']);
    expect(stored[0]).toMatchObject({
      ...key(),
      fingerprint: fingerprintOf(high),
      brainVersions: versions,
      verified: true,
      schemaVersion: 1,
    });
  });

  it('is idempotent: a retried job adds nothing, and one problem found twice counts once', async () => {
    expect(await save([finding(), finding({ reason: 'Said again.' })])).toBe(1);
    expect(await save([finding()])).toBe(0);
    expect(await db.collection(COLLECTIONS.findings).countDocuments()).toBe(1);
  });

  it('keeps each run’s findings apart, also for the same problem on the next push', async () => {
    await save([finding()], 1);
    await save([finding()], 2);
    expect(await store.listForRun(key(1))).toHaveLength(1);
    expect(await store.listForRun(key(2))).toHaveLength(1);
    expect(await store.listForRun(key(3))).toEqual([]);
    expect(await store.listForRun(key(1, 8))).toEqual([]);
  });

  it('finds the comment an earlier push made for the same fingerprint, newest first', async () => {
    const fp = fingerprintOf(finding());
    await save([finding()], 1, new Date('2026-11-01T10:00:00Z'));
    await save([finding()], 2, new Date('2026-11-01T11:00:00Z'));
    expect(await store.setCommentId(key(1), fp, 111)).toBe(true);
    expect(await store.setCommentId(key(2), fp, 222)).toBe(true);

    expect(await store.priorComments('host', 7, [fp, 'sha256:other'])).toEqual(
      new Map([[fp, 222]]),
    );
    // Another PR never sees them.
    expect((await store.priorComments('host', 8, [fp])).size).toBe(0);
    expect((await store.priorComments('host', 7, [])).size).toBe(0);
  });

  it('replaces the consumers of a stored finding, leaving the rest and the comment id as they were', async () => {
    const f = finding();
    await save([f]);
    const fp = fingerprintOf(f);
    await store.setCommentId(key(), fp, 77);

    const noted = f.consumers.map((c) => ({
      ...c,
      ai: { assessment: 'safe' as const, reason: 'fine' },
    }));
    expect(await store.setConsumers(key(), fp, noted)).toBe(true);

    const [after] = await store.listForRun(key());
    expect(after?.consumers).toEqual(noted);
    expect(after).toMatchObject({
      title: f.title,
      severity: f.severity,
      githubCommentId: 77,
      fingerprint: fp,
    });
    expect(await store.setConsumers(key(), 'sha256:none', noted)).toBe(false);
    expect(await store.setConsumers(key(2), fp, noted)).toBe(false);
  });

  it('replaces the suggested fixes of a stored finding, leaving the rest as it was', async () => {
    const f = finding();
    await save([f]);
    const fp = fingerprintOf(f);
    await store.setCommentId(key(), fp, 77);
    const fixes = [{ repo: 'cart', kind: 'consumer-update' as const, snippet: '<Panel />' }];

    expect(await store.setFixes(key(), fp, fixes)).toBe(true);

    const [after] = await store.listForRun(key());
    expect(after?.fixes).toEqual(fixes);
    expect(after).toMatchObject({ title: f.title, consumers: f.consumers, githubCommentId: 77 });
    expect(await store.setFixes(key(), 'sha256:none', fixes)).toBe(false);
    expect(await store.setFixes(key(2), fp, fixes)).toBe(false);
  });

  it('records a comment id once only', async () => {
    const fp = fingerprintOf(finding());
    await save([finding()]);
    expect(await store.setCommentId(key(), fp, 1)).toBe(true);
    expect(await store.setCommentId(key(), fp, 2)).toBe(false);
    expect((await store.priorComments('host', 7, [fp])).get(fp)).toBe(1);
    expect(await store.setCommentId(key(), 'sha256:none', 3)).toBe(false);
  });

  it('ignores earlier findings that were never posted', async () => {
    await save([finding()], 1);
    expect((await store.priorComments('host', 7, [fingerprintOf(finding())])).size).toBe(0);
  });

  describe('what became of a finding (analytics)', () => {
    const card = (over: Record<string, unknown> = {}) =>
      finding({ contractId: 'host:component:Card', ...over });
    const button = () => finding({ contractId: 'host:component:Button', title: 'Button changed' });
    const outcomes = async (head: number): Promise<Record<string, string | undefined>> =>
      Object.fromEntries(
        (await store.listForRun(key(head))).map((f): [string, string | undefined] => [
          f.contractId ?? '',
          f.outcome,
        ]),
      );

    it('stores a new finding open, with its confidence and estimated stage', async () => {
      await save([card(), finding({ contractId: 'host:env-var:API_URL', title: 'Env' })]);
      const stored = await store.listForRun(key());
      expect(stored.map((f) => [f.contractId, f.outcome, f.confidence, f.estimatedStage])).toEqual(
        expect.arrayContaining([
          ['host:component:Card', 'open', 'high', 'consumer-build'],
          ['host:env-var:API_URL', 'open', 'high', 'deploy'],
        ]),
      );
      expect(stored[0]?.outcomeAt).toBeInstanceOf(Date);
    });

    it('is possible, with no stage, for a finding no one verified and about no contract', async () => {
      await store.saveForRun({
        key: key(),
        brainVersions: versions,
        findings: [
          agentFindingSchema.parse({
            category: 'static',
            severity: 'low',
            title: 'Odd code',
            provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
            consumers: [],
            reason: 'Odd.',
          }),
        ],
        verified: false,
      });
      const [stored] = await store.listForRun(key());
      expect(stored).toMatchObject({ confidence: 'possible', outcome: 'open' });
      expect(stored).not.toHaveProperty('estimatedStage');
    });

    it('settles an earlier push: gone is fixed, still there is carried on by the newer record', async () => {
      const t1 = new Date('2026-11-01T10:00:00Z');
      const t2 = new Date('2026-11-01T11:00:00Z');
      await save([card(), button()], 1, t1);
      await save([card()], 2, t2);
      expect(await store.settleAfter(key(2), t2)).toEqual({ fixed: 1, carried: 1 });
      expect(await outcomes(1)).toEqual({
        'host:component:Card': 'superseded',
        'host:component:Button': 'fixed',
      });
      expect(await outcomes(2)).toEqual({ 'host:component:Card': 'open' });
    });

    it('fixes everything when the next push has no findings at all', async () => {
      const t1 = new Date('2026-11-01T10:00:00Z');
      await save([card()], 1, t1);
      expect(await store.settleAfter(key(2), new Date('2026-11-01T11:00:00Z'))).toEqual({
        fixed: 1,
        carried: 0,
      });
      expect(await outcomes(1)).toEqual({ 'host:component:Card': 'fixed' });
    });

    it('does not let a late review of an old head settle a newer one', async () => {
      const claimedOld = new Date('2026-11-01T10:00:00Z');
      await save([card()], 2, new Date('2026-11-01T11:00:00Z'));
      // The review of head 1 was claimed before head 2's findings were saved.
      expect(await store.settleAfter(key(1), claimedOld)).toEqual({ fixed: 0, carried: 0 });
      expect(await outcomes(2)).toEqual({ 'host:component:Card': 'open' });
    });

    it('leaves another PR alone, and settles twice the same as once', async () => {
      const t1 = new Date('2026-11-01T10:00:00Z');
      const t2 = new Date('2026-11-01T11:00:00Z');
      await store.saveForRun({
        key: key(1, 8),
        brainVersions: versions,
        findings: [card()],
        verified: true,
        now: t1,
      });
      await save([card()], 1, t1);
      await save([], 2, t2);
      await store.settleAfter(key(2), t2);
      expect(await store.settleAfter(key(2), t2)).toEqual({ fixed: 0, carried: 0 });
      expect((await store.listForRun(key(1, 8)))[0]?.outcome).toBe('open');
      expect(await outcomes(1)).toEqual({ 'host:component:Card': 'fixed' });
    });

    it('marks the open findings of a head overridden, and open again when the label is removed', async () => {
      await save([card(), button()]);
      expect(await store.setOverridden(key(), true)).toBe(2);
      expect(await outcomes(1)).toEqual({
        'host:component:Card': 'overridden',
        'host:component:Button': 'overridden',
      });
      expect(await store.setOverridden(key(), true)).toBe(0);
      expect(await store.setOverridden(key(), false)).toBe(2);
      expect(await outcomes(1)).toEqual({
        'host:component:Card': 'open',
        'host:component:Button': 'open',
      });
    });

    it('does not override a finding that was already fixed', async () => {
      await save([card()], 1, new Date('2026-11-01T10:00:00Z'));
      await store.settleAfter(key(2), new Date('2026-11-01T11:00:00Z'));
      expect(await store.setOverridden(key(1), true)).toBe(0);
      expect(await outcomes(1)).toEqual({ 'host:component:Card': 'fixed' });
    });

    it('settles what is still open when the PR closes: merged unresolved, or closed unmerged', async () => {
      await save([card()]);
      await store.saveForRun({
        key: key(1, 9),
        brainVersions: versions,
        findings: [card()],
        verified: true,
      });
      expect(await store.settleClosed('host', 7, true)).toBe(1);
      expect(await store.settleClosed('host', 9, false)).toBe(1);
      expect(await outcomes(1)).toEqual({ 'host:component:Card': 'merged_unresolved' });
      expect((await store.listForRun(key(1, 9)))[0]?.outcome).toBe('closed_unmerged');
    });

    it('keeps an overridden or fixed outcome when the PR is merged, and counts a close twice once', async () => {
      await save([card(), button()]);
      await store.setOverridden(key(), true);
      expect(await store.settleClosed('host', 7, true)).toBe(0);
      expect(await outcomes(1)).toEqual({
        'host:component:Card': 'overridden',
        'host:component:Button': 'overridden',
      });
    });

    describe('the lifecycle across the reviews of a PR', () => {
      const saveIn = (findings: AgentFinding[], head: number, review: number, at: string) =>
        store.saveForRun({
          key: key(head),
          brainVersions: versions,
          findings,
          verified: true,
          review,
          now: new Date(at),
        });
      const lifecycle = async (head: number) =>
        Object.fromEntries(
          (await store.listForRun(key(head))).map((f) => [
            f.contractId ?? '',
            { review: f.review, firstReview: f.firstReview, reopened: f.reopened },
          ]),
        );

      it('gives a new problem the review it was found in', async () => {
        await saveIn([card()], 1, 1, '2026-11-01T10:00:00Z');
        expect(await lifecycle(1)).toEqual({
          'host:component:Card': { review: 1, firstReview: 1, reopened: undefined },
        });
      });

      it('carries the first review forward, and gives a problem new to a later review that review', async () => {
        await saveIn([card()], 1, 1, '2026-11-01T10:00:00Z');
        await saveIn([card(), button()], 2, 2, '2026-11-01T11:00:00Z');
        expect(await lifecycle(2)).toEqual({
          'host:component:Card': { review: 2, firstReview: 1, reopened: undefined },
          'host:component:Button': { review: 2, firstReview: 2, reopened: undefined },
        });
      });

      it('says which head and review saw a problem gone, and keeps what it said', async () => {
        const t1 = new Date('2026-11-01T10:00:00Z');
        const t2 = new Date('2026-11-01T11:00:00Z');
        await saveIn([card(), button()], 1, 1, t1.toISOString());
        await saveIn([card()], 2, 2, t2.toISOString());
        await store.settleAfter(key(2), t2, undefined, 2);
        const gone = (await store.listForRun(key(1))).find(
          (f) => f.contractId === 'host:component:Button',
        );
        expect(gone).toMatchObject({
          outcome: 'fixed',
          fixedInSha: sha(2),
          fixedInReview: 2,
          review: 1,
        });
        const carried = (await store.listForRun(key(1))).find(
          (f) => f.contractId === 'host:component:Card',
        );
        expect(carried?.fixedInSha).toBeUndefined();
      });

      it('marks a problem reopened when an earlier review had it fixed and a later one finds it again', async () => {
        const t = (n: number) => new Date(`2026-11-01T1${String(n)}:00:00Z`);
        await saveIn([card()], 1, 1, t(0).toISOString());
        await saveIn([], 2, 2, t(1).toISOString());
        await store.settleAfter(key(2), t(1), undefined, 2);
        await saveIn([card()], 3, 3, t(2).toISOString());
        expect(await lifecycle(3)).toEqual({
          'host:component:Card': { review: 3, firstReview: 1, reopened: true },
        });
      });

      it('does not call a problem reopened while the earlier review still has it open', async () => {
        await saveIn([card()], 1, 1, '2026-11-01T10:00:00Z');
        await saveIn([card()], 2, 2, '2026-11-01T11:00:00Z');
        expect((await lifecycle(2))['host:component:Card']?.reopened).toBeUndefined();
      });

      it('counts a finding stored before the lifecycle as found in review 1', async () => {
        await save([card()], 1, new Date('2026-11-01T10:00:00Z'));
        await saveIn([card()], 2, 2, '2026-11-01T11:00:00Z');
        expect((await lifecycle(2))['host:component:Card']?.firstReview).toBe(1);
      });

      it('keeps nothing when the run has no review number, as before', async () => {
        await save([card()], 1);
        const [only] = await store.listForRun(key(1));
        expect(only?.review).toBeUndefined();
        expect(only?.firstReview).toBeUndefined();
      });

      it('leaves another PR alone', async () => {
        await store.saveForRun({
          key: key(1, 8),
          brainVersions: versions,
          findings: [card()],
          verified: true,
          review: 1,
          now: new Date('2026-11-01T10:00:00Z'),
        });
        await saveIn([card()], 2, 2, '2026-11-01T11:00:00Z');
        expect((await lifecycle(2))['host:component:Card']?.firstReview).toBe(2);
      });
    });

    describe('the issue list', () => {
      const saveIn = (findings: AgentFinding[], head: number, review: number, at: string) =>
        store.saveForRun({
          key: key(head),
          brainVersions: versions,
          findings,
          verified: true,
          review,
          now: new Date(at),
        });
      const ledger = (head: number, review: number, shown: AgentFinding[], repoReviewRan = true) =>
        store.ledgerFor({ key: key(head), review, shown, repoReviewRan });
      const titles = (issues: readonly { title: string }[]) => issues.map((i) => i.title).sort();
      const at = (n: number) => `2026-11-01T1${String(n)}:00:00Z`;

      it('lists what the review shows as open, with the review that first found each', async () => {
        await saveIn([card()], 1, 1, at(0));
        await saveIn([card(), button()], 2, 2, at(1));
        const out = await ledger(2, 2, [card(), button()]);
        expect(out.open.map((i) => [i.title, i.foundIn])).toEqual([
          ['Card removed', 1],
          ['Button changed', 2],
        ]);
        expect(out.fixed).toEqual([]);
      });

      it('lists what an earlier head had and this one does not as fixed, before it is settled', async () => {
        await saveIn([card(), button()], 1, 1, at(0));
        await saveIn([card()], 2, 2, at(1));
        const out = await ledger(2, 2, [card()]);
        expect(out.fixed).toEqual([
          expect.objectContaining({
            title: 'Button changed',
            foundIn: 1,
            fixedInSha: sha(2),
            fixedInReview: 2,
          }),
        ]);
      });

      it('keeps a fixed issue listed with the review that saw it gone, in the reviews after', async () => {
        const t2 = new Date(at(1));
        await saveIn([card(), button()], 1, 1, at(0));
        await saveIn([card()], 2, 2, t2.toISOString());
        await store.settleAfter(key(2), t2, undefined, 2);
        await saveIn([card()], 3, 3, at(2));
        const out = await ledger(3, 3, [card()]);
        expect(out.fixed).toEqual([
          expect.objectContaining({
            title: 'Button changed',
            fixedInSha: sha(2),
            fixedInReview: 2,
          }),
        ]);
      });

      it('shows an issue that came back as open and reopened, not as fixed', async () => {
        const t2 = new Date(at(1));
        await saveIn([card()], 1, 1, at(0));
        await saveIn([], 2, 2, t2.toISOString());
        await store.settleAfter(key(2), t2, undefined, 2);
        await saveIn([card()], 3, 3, at(2));
        const out = await ledger(3, 3, [card()]);
        expect(out.open).toEqual([expect.objectContaining({ foundIn: 1, reopened: true })]);
        expect(out.fixed).toEqual([]);
      });

      it('does not call a repo review note fixed in a review where the repo review did not run', async () => {
        const note = agentFindingSchema.parse({
          category: 'static',
          severity: 'low',
          title: 'Unused prop',
          provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
          consumers: [],
          reason: 'Not used.',
        });
        await store.saveForRun({
          key: key(1),
          brainVersions: versions,
          findings: [note],
          verified: false,
          review: 1,
          now: new Date(at(0)),
        });
        await saveIn([], 2, 2, at(1));
        expect(titles((await ledger(2, 2, [], false)).fixed)).toEqual([]);
        expect(titles((await ledger(2, 2, [], true)).fixed)).toEqual(['Unused prop']);
      });

      it('does not settle a repo review note as fixed in a review where the repo review did not run', async () => {
        const note = agentFindingSchema.parse({
          category: 'static',
          severity: 'low',
          title: 'Unused prop',
          provider: { repo: 'host', path: 'src/ui.jsx', line: 12 },
          consumers: [],
          reason: 'Not used.',
        });
        await store.saveForRun({
          key: key(1),
          brainVersions: versions,
          findings: [note, card()],
          verified: false,
          review: 1,
          now: new Date(at(0)),
        });
        await saveIn([], 2, 2, at(1));
        // The repo review did not run: the deterministic finding is fixed, the note is left open.
        const t2 = new Date(at(1));
        await store.settleAfter(key(2), t2, undefined, 2, { repoReviewRan: false });
        const outcomes = Object.fromEntries(
          (await store.listForRun(key(1))).map((f) => [f.title, f.outcome]),
        );
        expect(outcomes['Unused prop']).toBe('open');
        // Run again in a review where it ran: now it is fixed, by that review.
        await saveIn([], 3, 3, at(2));
        await store.settleAfter(key(3), new Date(at(2)), undefined, 3, { repoReviewRan: true });
        const after = (await store.listForRun(key(1))).find((f) => f.title === 'Unused prop');
        expect(after).toMatchObject({ outcome: 'fixed', fixedInReview: 3, fixedInSha: sha(3) });
      });

      it('lists at most the limit of fixed issues, the newest first, and counts the rest', async () => {
        const many = Array.from({ length: 33 }, (_, i) =>
          finding({ contractId: `host:component:C${String(i)}`, title: `Issue ${String(i)}` }),
        );
        await saveIn(many, 1, 1, at(0));
        await saveIn([], 2, 2, at(1));
        const out = await ledger(2, 2, []);
        expect(out.fixed).toHaveLength(30);
        expect(out.moreFixed).toBe(3);
      });

      it('leaves another PR out', async () => {
        await store.saveForRun({
          key: key(1, 8),
          brainVersions: versions,
          findings: [card()],
          verified: true,
          review: 1,
          now: new Date(at(0)),
        });
        await saveIn([], 2, 2, at(1));
        expect((await ledger(2, 2, [])).fixed).toEqual([]);
      });
    });

    it('still reads a finding stored before these fields existed', async () => {
      await save([card()]);
      await db
        .collection(COLLECTIONS.findings)
        .updateMany(
          {},
          { $unset: { confidence: '', estimatedStage: '', outcome: '', outcomeAt: '' } },
        );
      const [old] = await store.listForRun(key());
      expect(old).toBeDefined();
      expect(old?.outcome).toBeUndefined();
      expect(await store.settleClosed('host', 7, true)).toBe(0);
    });
  });
});
