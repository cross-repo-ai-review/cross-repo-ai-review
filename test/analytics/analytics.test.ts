import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { analyticsReport } from '../../src/analytics/report.js';
import { rollUp, rolledUpTo, type DailyRow } from '../../src/analytics/rollup.js';
import { COLLECTIONS } from '../../src/db/collections.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { agentFindingSchema, type AgentFinding } from '../../src/review/findings.js';
import { Findings } from '../../src/review/findings-store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const at = (iso: string, time = '10:00:00') => new Date(`${iso}T${time}.000Z`);

const finding = (contractId: string, over: Record<string, unknown> = {}): AgentFinding =>
  agentFindingSchema.parse({
    category: 'cross_repo_breaking',
    severity: 'high',
    title: `${contractId} changed`,
    contractId,
    provider: { repo: 'host', path: 'src/ui.jsx', line: 1 },
    consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
    reason: 'Changed.',
    ...over,
  });

describe('the analytics rollup and report', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let findings: Findings;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('analytics');
    await emptyDatabase(db);
    await runMigrations(db);
    findings = new Findings(db);
  });

  /** A finding caught on `when`, on PR `pr` of `repo`, at head `head`. */
  const catchOne = (
    f: AgentFinding,
    when: Date,
    opts: { repo?: string; pr?: number; head?: number; verified?: boolean } = {},
  ) =>
    findings.saveForRun({
      key: { repo: opts.repo ?? 'cart', pr: opts.pr ?? 1, headSha: sha(opts.head ?? 1) },
      brainVersions: [{ repoId: 'host', version: 1 }],
      findings: [f],
      verified: opts.verified ?? true,
      now: when,
    });
  const rows = async (): Promise<Omit<DailyRow, 'updatedAt'>[]> =>
    (
      await db
        .collection<DailyRow>(COLLECTIONS.analyticsDaily)
        .find({ date: { $exists: true } })
        .sort({ date: 1 })
        .toArray()
    ).map((d) => ({
      date: d.date,
      repo: d.repo,
      providerRepo: d.providerRepo,
      category: d.category,
      kind: d.kind,
      confidence: d.confidence,
      stage: d.stage,
      outcome: d.outcome,
      count: d.count,
    }));

  describe('the rollup', () => {
    it('counts what was caught each day by repo, provider, category, kind, confidence, stage and outcome', async () => {
      await catchOne(finding('host:component:Card'), at('2026-11-02'), { pr: 1 });
      await catchOne(
        finding('host:component:Button', { title: 'Button' }),
        at('2026-11-02', '15:00:00'),
        { pr: 2 },
      );
      await catchOne(finding('host:env-var:API_URL'), at('2026-11-03'), { pr: 3 });

      const report = await rollUp(db, at('2026-11-04'));
      expect(report).toMatchObject({ days: 2, rows: 2 });
      expect(await rows()).toEqual([
        {
          date: day('2026-11-02'),
          repo: 'cart',
          providerRepo: 'host',
          category: 'cross_repo_breaking',
          kind: 'component',
          confidence: 'high',
          stage: 'consumer-build',
          outcome: 'open',
          count: 2,
        },
        {
          date: day('2026-11-03'),
          repo: 'cart',
          providerRepo: 'host',
          category: 'cross_repo_breaking',
          kind: 'env-var',
          confidence: 'high',
          stage: 'deploy',
          outcome: 'open',
          count: 1,
        },
      ]);
    });

    it('counts a problem once: a record a newer push carries on is left out', async () => {
      await catchOne(finding('host:component:Card'), at('2026-11-02'), { head: 1 });
      await catchOne(finding('host:component:Card'), at('2026-11-03'), { head: 2 });
      await findings.settleAfter(
        { repo: 'cart', pr: 1, headSha: sha(2) },
        at('2026-11-03', '09:00:00'),
      );

      await rollUp(db, at('2026-11-04'));
      expect((await rows()).map((r) => [r.date, r.outcome, r.count])).toEqual([
        [day('2026-11-03'), 'open', 1],
      ]);
    });

    it('says unrecorded for a finding stored before outcomes existed, and none for no contract', async () => {
      await catchOne(finding('host:component:Card'), at('2026-11-02'));
      await db
        .collection(COLLECTIONS.findings)
        .updateMany(
          {},
          { $unset: { confidence: '', estimatedStage: '', outcome: '', outcomeAt: '' } },
        );
      await rollUp(db, at('2026-11-04'));
      expect(await rows()).toMatchObject([
        { confidence: 'unrecorded', stage: 'none', outcome: 'unrecorded', kind: 'component' },
      ]);
    });

    it('puts a finding about no contract under kind none', async () => {
      await findings.saveForRun({
        key: { repo: 'cart', pr: 1, headSha: sha(1) },
        brainVersions: [],
        findings: [
          agentFindingSchema.parse({
            category: 'static',
            severity: 'low',
            title: 'Odd code',
            provider: { repo: 'cart', path: 'src/a.ts', line: 1 },
            consumers: [],
            reason: 'Odd.',
          }),
        ],
        verified: false,
        now: at('2026-11-02'),
      });
      await rollUp(db, at('2026-11-04'));
      expect(await rows()).toMatchObject([
        { kind: 'none', stage: 'none', category: 'static', confidence: 'possible' },
      ]);
    });

    it('recomputes only the days that changed since the last run', async () => {
      await catchOne(finding('host:component:Card'), at('2026-11-02'), { pr: 1 });
      await catchOne(finding('host:component:Button', { title: 'B' }), at('2026-11-03'), { pr: 2 });
      expect(await rollUp(db, at('2026-11-04'))).toMatchObject({ days: 2 });

      // Nothing changed: nothing is recomputed.
      expect(await rollUp(db, at('2026-11-05'))).toMatchObject({ days: 0, rows: 0 });

      // PR 1 merges with its finding open: only its day changes.
      await findings.settleClosed('cart', 1, true, at('2026-11-06'));
      expect(await rollUp(db, at('2026-11-07'))).toMatchObject({ days: 1, rows: 1 });
      expect((await rows()).map((r) => [r.date, r.outcome])).toEqual([
        [day('2026-11-02'), 'merged_unresolved'],
        [day('2026-11-03'), 'open'],
      ]);
    });

    it('gives the same rows when run again from nothing, and when a day is recomputed', async () => {
      await catchOne(finding('host:component:Card'), at('2026-11-02'));
      await rollUp(db, at('2026-11-04'));
      const first = await rows();
      await db.collection(COLLECTIONS.analyticsDaily).deleteOne({ _id: 'state' as never });
      await rollUp(db, at('2026-11-05'));
      expect(await rows()).toEqual(first);
    });

    it('removes a day’s rows when nothing is left to count on it', async () => {
      await catchOne(finding('host:component:Card'), at('2026-11-02'), { head: 1 });
      await catchOne(finding('host:component:Card'), at('2026-11-03'), { head: 2 });
      await rollUp(db, at('2026-11-04'));
      expect(await rows()).toHaveLength(2);
      await findings.settleAfter(
        { repo: 'cart', pr: 1, headSha: sha(2) },
        at('2026-11-03', '09:00:00'),
      );
      await rollUp(db, at('2026-11-05'));
      expect((await rows()).map((r) => r.date)).toEqual([day('2026-11-03')]);
    });

    it('remembers when it last ran, and runs fine with no findings at all', async () => {
      expect(await rolledUpTo(db)).toBeUndefined();
      expect(await rollUp(db, at('2026-11-04'))).toMatchObject({ days: 0, rows: 0 });
      expect(await rolledUpTo(db)).toEqual(at('2026-11-04'));
    });
  });

  describe('the report', () => {
    /**
     * Three PRs in cart and one in shop, all about host contracts, over two weeks: PR 1 overridden,
     * PR 2 fixed by a later push, the other two open.
     */
    async function world() {
      await catchOne(finding('host:component:Card'), at('2026-11-02'), { pr: 1 }); // Monday
      await catchOne(finding('host:component:Button', { title: 'B' }), at('2026-11-04'), { pr: 2 });
      await catchOne(finding('host:env-var:API_URL'), at('2026-11-10'), { pr: 3 }); // next Monday
      await catchOne(finding('host:http-endpoint:GET /a', { title: 'E' }), at('2026-11-11'), {
        repo: 'shop',
        pr: 1,
        verified: false,
      });
      await findings.setOverridden(
        { repo: 'cart', pr: 1, headSha: sha(1) },
        true,
        at('2026-11-05'),
      );
      await findings.settleAfter({ repo: 'cart', pr: 2, headSha: sha(9) }, at('2026-11-20'));
      await rollUp(db, at('2026-11-20'));
    }

    it('counts what was caught, by confidence and outcome, and says when the numbers are from', async () => {
      await world();
      const report = await analyticsReport(db, {});
      expect(report).toMatchObject({
        caught: 4,
        byConfidence: { high: 3, possible: 1 },
        byOutcome: { overridden: 1, fixed: 1, open: 2 },
        dataAsOf: at('2026-11-20'),
      });
    });

    it('splits by estimated stage with the confidence in each', async () => {
      await world();
      const { byStage } = await analyticsReport(db, {});
      const stages = Object.fromEntries(byStage.map((s) => [s.stage, [s.total, s.byConfidence]]));
      expect(stages).toEqual({
        'consumer-build': [2, { high: 2 }],
        deploy: [1, { high: 1 }],
        runtime: [1, { possible: 1 }],
      });
    });

    it('gives a trend per week from Monday, oldest first', async () => {
      await world();
      const { trend } = await analyticsReport(db, {});
      expect(trend.map((t) => [t.weekStart, t.total])).toEqual([
        [day('2026-11-02'), 2],
        [day('2026-11-09'), 2],
      ]);
    });

    it('says per repo how much was caught in it and how much it caused as a provider', async () => {
      await world();
      const { byRepo } = await analyticsReport(db, {});
      expect(byRepo).toEqual([
        { repo: 'host', caughtIn: 0, causedAsProvider: 4 },
        { repo: 'cart', caughtIn: 3, causedAsProvider: 0 },
        { repo: 'shop', caughtIn: 1, causedAsProvider: 0 },
      ]);
    });

    it('gives the agent’s quality as overridden or dismissed over posted', async () => {
      await world();
      const { agentQuality } = await analyticsReport(db, {});
      expect(agentQuality.byRepo.find((r) => r.repo === 'cart')).toEqual({
        repo: 'cart',
        posted: 3,
        handled: 1,
        rate: 1 / 3,
      });
      expect(agentQuality.byCategory).toEqual([
        { category: 'cross_repo_breaking', posted: 4, handled: 1, rate: 0.25 },
      ]);
    });

    it('filters by date range, repo, kind, confidence, stage and outcome', async () => {
      await world();
      const caught = async (filters: Parameters<typeof analyticsReport>[1]) =>
        (await analyticsReport(db, filters)).caught;
      expect(await caught({ from: day('2026-11-09') })).toBe(2);
      expect(await caught({ to: day('2026-11-04') })).toBe(2);
      expect(await caught({ from: day('2026-11-04'), to: day('2026-11-10') })).toBe(2);
      expect(await caught({ repo: 'shop' })).toBe(1);
      expect(await caught({ kind: 'component' })).toBe(2);
      expect(await caught({ confidence: 'possible' })).toBe(1);
      expect(await caught({ stage: 'deploy' })).toBe(1);
      expect(await caught({ outcome: 'overridden' })).toBe(1);
      expect(await caught({ repo: 'cart', outcome: 'open' })).toBe(1);
      expect(await caught({ outcome: 'fixed' })).toBe(1);
    });

    it('leaves out a repo that is deleted, as provider or as where it was caught', async () => {
      await world();
      expect((await analyticsReport(db, { excludeRepos: ['shop'] })).caught).toBe(3);
      expect((await analyticsReport(db, { excludeRepos: ['host'] })).caught).toBe(0);
    });

    it('answers zeros and empty lists when nothing was caught, and null before the rollup has run', async () => {
      expect(await analyticsReport(db, {})).toEqual({
        dataAsOf: null,
        caught: 0,
        byConfidence: {},
        byOutcome: {},
        byStage: [],
        trend: [],
        byRepo: [],
        agentQuality: { byRepo: [], byCategory: [] },
      });
    });

    it('never counts the state record as a row', async () => {
      await world();
      const { caught } = await analyticsReport(db, {});
      expect(caught).toBe(4);
    });
  });
});
