import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter, RepoPermission } from '../../src/hosts/types.js';
import { createLogger } from '../../src/lib/logger.js';
import { agentFindingSchema } from '../../src/review/findings.js';
import { Findings } from '../../src/review/findings-store.js';
import type { GateSettings } from '../../src/review/gate.js';
import { createOverrideProcessor } from '../../src/review/override.js';
import type { OverrideJob } from '../../src/review/override-queue.js';
import { ReviewRuns, type ReviewKey } from '../../src/review/runs.js';
import { emptyDatabase } from '../helpers/mongo.js';

const HEAD = 'a'.repeat(40);
const KEY: ReviewKey = { repo: 'host', pr: 7, headSha: HEAD };
const AT = new Date('2026-11-19T10:00:00.000Z');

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
const job = (over: Partial<OverrideJob> = {}): OverrideJob => ({
  ...KEY,
  action: 'labeled',
  label: 'cross-repo-ack',
  login: 'maria',
  senderType: 'User',
  delivery: 'delivery-1',
  ...over,
});
const LAST = { made: 4, max: 5 };
const FIRST = { made: 0, max: 5 };

describe('applying the override label', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let brain: BrainStore;
  let runs: ReviewRuns;
  let audit: AuditLog;
  let permissionOf: ReturnType<typeof vi.fn>;
  let requeued: ReviewKey[];
  let theGate: GateSettings;
  let withLookup: boolean;

  const process = () =>
    createOverrideProcessor({
      runs,
      store: () => Promise.resolve(brain),
      hosts: new GitHosts([
        {
          id: 'github',
          assertRepoUrl: () => undefined,
          cloneAccess: () => Promise.reject(new Error('unused')),
          headOf: () => Promise.resolve(HEAD),
          ...(withLookup && {
            permissionOf: permissionOf as unknown as NonNullable<GitHostAdapter['permissionOf']>,
          }),
        } satisfies GitHostAdapter,
      ]),
      gateOf: () => Promise.resolve(theGate),
      audit,
      findings: new Findings(db),
      requeue: (key) => {
        requeued.push(key);
        return Promise.resolve(true);
      },
      logger: createLogger('silent'),
      now: () => AT,
    });
  const entries = async () => (await audit.list({}, { limit: 20, sort: 'at', order: 'asc' })).items;
  /** A review that finished and was blocked, as the executor leaves it. */
  const blockedRun = async () => {
    await runs.claim(KEY);
    await runs.advance(KEY, 'running');
    await runs.advance(KEY, 'succeeded', { blockedBy: ['breaks_now'], wouldBlock: true });
  };
  const answers = (permission: RepoPermission) => permissionOf.mockResolvedValue(permission);

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('override');
    await emptyDatabase(db);
    brain = await BrainStore.open(db);
    runs = new ReviewRuns(db);
    audit = new AuditLog(db);
    permissionOf = vi.fn();
    requeued = [];
    theGate = gate();
    withLookup = true;
    await brain.registerRepo({
      repoId: 'host',
      host: 'github',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
    });
  });

  describe('who may override', () => {
    it.each(['admin', 'write'] as const)(
      'lets a person with %s access, and records who, how and when',
      async (level) => {
        await blockedRun();
        answers(level);
        expect(await process()(job(), FIRST)).toEqual({ kind: 'allowed' });
        expect((await runs.get(KEY))?.override).toEqual({
          by: 'maria',
          at: AT,
          label: 'cross-repo-ack',
          allowed: true,
          permission: level,
        });
        expect(permissionOf).toHaveBeenCalledWith(
          { repoId: 'host', gitUrl: 'https://github.com/acme/host.git', trackedBranch: 'main' },
          'maria',
        );
      },
    );

    it.each([
      ['read', 'they have read access only'],
      ['none', 'they have no access to the repo'],
    ] as const)('refuses a person with %s access, and says why', async (level, reason) => {
      await blockedRun();
      answers(level);
      expect(await process()(job({ login: 'visitor' }), FIRST)).toEqual({
        kind: 'refused',
        reason,
      });
      expect((await runs.get(KEY))?.override).toMatchObject({
        by: 'visitor',
        allowed: false,
        permission: level,
        reason,
      });
    });

    it.each([
      ['a bot by what GitHub says', { senderType: 'Bot', login: 'some-app' }],
      ['a bot by its name', { senderType: 'User', login: 'some-app[bot]' }],
    ])('refuses %s without asking the host', async (_name, over) => {
      await blockedRun();
      expect(await process()(job(over), FIRST)).toEqual({
        kind: 'refused',
        reason: 'a bot cannot override',
      });
      expect(permissionOf).not.toHaveBeenCalled();
    });

    it('refuses a delivery that does not say who added the label', async () => {
      await blockedRun();
      const anonymous: OverrideJob = { ...job(), login: undefined, senderType: undefined };
      delete anonymous.login;
      delete anonymous.senderType;
      expect(await process()(anonymous, FIRST)).toEqual({
        kind: 'refused',
        reason: 'GitHub did not say who added the label',
      });
      expect((await runs.get(KEY))?.override).toMatchObject({ by: 'unknown', allowed: false });
    });

    it('refuses when the host cannot say who may override', async () => {
      await blockedRun();
      withLookup = false;
      expect(await process()(job(), FIRST)).toMatchObject({
        kind: 'refused',
        reason: 'this git host cannot say who may override',
      });
    });

    it('takes the last person to add the label', async () => {
      await blockedRun();
      answers('write');
      await process()(job({ login: 'maria', delivery: 'd-1' }), FIRST);
      answers('read');
      await process()(job({ login: 'visitor', delivery: 'd-2' }), FIRST);
      expect((await runs.get(KEY))?.override).toMatchObject({ by: 'visitor', allowed: false });
    });
  });

  describe('when the host cannot answer', () => {
    it('lets the queue ask again, storing and auditing nothing, until the last try', async () => {
      await blockedRun();
      permissionOf.mockRejectedValue(new Error('GitHub is down'));
      await expect(process()(job(), FIRST)).rejects.toThrow('GitHub is down');
      await expect(process()(job(), { made: 3, max: 5 })).rejects.toThrow('GitHub is down');
      expect((await runs.get(KEY))?.override).toBeUndefined();
      expect(await entries()).toEqual([]);
      expect(requeued).toEqual([]);
    });

    it('refuses the label on the last try and says it could not be checked, so a blocked check never waits on it', async () => {
      await blockedRun();
      permissionOf.mockRejectedValue(new Error('GitHub is down'));
      expect(await process()(job(), LAST)).toEqual({
        kind: 'refused',
        reason: 'their access to the repo could not be checked',
      });
      expect((await runs.get(KEY))?.override).toMatchObject({ allowed: false });
      expect((await entries())[0]).toMatchObject({
        outcome: 'failed',
        error: { code: 'OVERRIDE_PERMISSION_UNCHECKED' },
      });
    });

    it('recovers when a later try gets an answer', async () => {
      await blockedRun();
      permissionOf.mockRejectedValueOnce(new Error('GitHub is down')).mockResolvedValue('write');
      await expect(process()(job(), FIRST)).rejects.toThrow();
      expect(await process()(job(), { made: 1, max: 5 })).toEqual({ kind: 'allowed' });
    });
  });

  describe('the audit log', () => {
    it('records an allowed override with who, what the check would have been, and the head', async () => {
      await blockedRun();
      answers('write');
      await process()(job(), FIRST);
      const [entry, ...rest] = await entries();
      expect(rest).toEqual([]);
      expect(entry).toMatchObject({
        actor: 'github:maria',
        action: 'review.override',
        outcome: 'succeeded',
        target: { type: 'review', id: 'host#7' },
        details: {
          label: 'cross-repo-ack',
          head: 'a'.repeat(12),
          allowed: true,
          permission: 'write',
          wouldHaveBeen: ['breaks_now'],
        },
      });
    });

    it('records a refused attempt too, as failed, with the reason', async () => {
      await blockedRun();
      answers('read');
      await process()(job({ login: 'visitor' }), FIRST);
      expect((await entries())[0]).toMatchObject({
        actor: 'github:visitor',
        outcome: 'failed',
        error: { code: 'OVERRIDE_REFUSED' },
        details: { allowed: false, permission: 'read', reason: 'they have read access only' },
      });
    });

    it('records an attempt at a head that was never reviewed, and stores nothing', async () => {
      expect(await process()(job(), FIRST)).toEqual({
        kind: 'ignored',
        reason: 'no review of this head',
      });
      expect((await entries())[0]).toMatchObject({
        outcome: 'failed',
        error: { code: 'OVERRIDE_NO_REVIEW' },
      });
      expect(await runs.get(KEY)).toBeUndefined();
    });

    it('keeps the delivery as the request, and a login in the actor that cannot be mistaken for a person of the hub', async () => {
      await blockedRun();
      answers('write');
      await process()(job({ delivery: 'abc-123' }), FIRST);
      const [entry] = await entries();
      expect(entry?.actor.startsWith('github:')).toBe(true);
      expect(entry?.requestId).toBe('abc-123');
    });
  });

  describe('what it ignores', () => {
    it('another label, case apart', async () => {
      await blockedRun();
      expect(await process()(job({ label: 'bug' }), FIRST)).toEqual({
        kind: 'ignored',
        reason: 'not the override label',
      });
      answers('write');
      expect((await process()(job({ label: 'Cross-Repo-Ack' }), FIRST)).kind).toBe('allowed');
    });

    it('a repo that is not in blocking mode: nothing stored, nothing audited, nobody asked', async () => {
      await blockedRun();
      theGate = gate({ mode: 'advisory' });
      expect(await process()(job(), FIRST)).toEqual({
        kind: 'ignored',
        reason: 'the repo is not in blocking mode',
      });
      expect((await runs.get(KEY))?.override).toBeUndefined();
      expect(await entries()).toEqual([]);
      expect(permissionOf).not.toHaveBeenCalled();
    });

    it('a repo nobody registered', async () => {
      expect(await process()(job({ repo: 'nobody' }), FIRST)).toEqual({
        kind: 'ignored',
        reason: 'the repo is not registered',
      });
      expect(await entries()).toEqual([]);
    });

    it('the label of the label that is set for this repo, not the platform’s', async () => {
      await blockedRun();
      theGate = gate({ overrideLabel: 'ship-it' });
      answers('write');
      expect((await process()(job(), FIRST)).kind).toBe('ignored');
      expect((await process()(job({ label: 'ship-it' }), FIRST)).kind).toBe('allowed');
    });
  });

  describe('catching the review up', () => {
    it('runs a finished, blocked review again, so its check and comment say what the label did', async () => {
      await blockedRun();
      answers('write');
      await process()(job(), FIRST);
      expect(requeued).toEqual([KEY]);
    });

    it('does it for a refused label too, so the comment says it did not count', async () => {
      await blockedRun();
      answers('read');
      await process()(job(), FIRST);
      expect(requeued).toEqual([KEY]);
    });

    it('does not when the review is still running, which reads the label when it posts', async () => {
      await runs.claim(KEY);
      await runs.advance(KEY, 'running');
      answers('write');
      await process()(job(), FIRST);
      expect(requeued).toEqual([]);
      expect((await runs.get(KEY))?.override).toMatchObject({ allowed: true });
    });

    it('does not when the review was not blocked, so there is nothing to change', async () => {
      await runs.claim(KEY);
      await runs.advance(KEY, 'running');
      await runs.advance(KEY, 'succeeded');
      answers('write');
      await process()(job(), FIRST);
      expect(requeued).toEqual([]);
    });
  });

  describe('taking the label away', () => {
    it('removes the override, audits who took it away, and runs the review again', async () => {
      await blockedRun();
      answers('write');
      await process()(job(), FIRST);
      requeued = [];
      expect(
        await process()(
          job({ action: 'unlabeled', login: 'someone-else', delivery: 'd-9' }),
          FIRST,
        ),
      ).toEqual({
        kind: 'removed',
      });
      expect((await runs.get(KEY))?.override).toBeUndefined();
      expect(requeued).toEqual([KEY]);
      const all = await entries();
      expect(all.at(-1)).toMatchObject({
        actor: 'github:someone-else',
        action: 'review.override-removed',
        outcome: 'succeeded',
        details: { wasBy: 'maria' },
      });
    });

    it('does nothing when there was no override', async () => {
      await blockedRun();
      expect(await process()(job({ action: 'unlabeled' }), FIRST)).toEqual({
        kind: 'ignored',
        reason: 'no override to remove',
      });
      expect(await entries()).toEqual([]);
      expect(requeued).toEqual([]);
    });
  });

  describe('the outcome of the findings', () => {
    const outcomeOfFinding = async () => (await new Findings(db).listForRun(KEY))[0]?.outcome;
    const seedFinding = () =>
      new Findings(db).saveForRun({
        key: KEY,
        brainVersions: [{ repoId: 'host', version: 1 }],
        findings: [
          agentFindingSchema.parse({
            category: 'cross_repo_breaking',
            severity: 'high',
            title: 'Card removed',
            contractId: 'host:component:Card',
            provider: { repo: 'host', path: 'src/ui.jsx', line: 1 },
            consumers: [{ repo: 'cart', path: 'src/App.jsx', line: 3, verdict: 'breaks-now' }],
            reason: 'Removed.',
          }),
        ],
        verified: true,
      });

    it('is overridden when a blocked review is let through, and open again when the label goes', async () => {
      await blockedRun();
      await seedFinding();
      answers('write');
      await process()(job(), FIRST);
      expect(await outcomeOfFinding()).toBe('overridden');
      await process()(job({ action: 'unlabeled' }), FIRST);
      expect(await outcomeOfFinding()).toBe('open');
    });

    it('stays open when the person may not override', async () => {
      await blockedRun();
      await seedFinding();
      answers('read');
      await process()(job(), FIRST);
      expect(await outcomeOfFinding()).toBe('open');
    });

    it('stays open when nothing was blocking, so the label let nothing through', async () => {
      await runs.claim(KEY);
      await runs.advance(KEY, 'running');
      await runs.advance(KEY, 'succeeded');
      await seedFinding();
      answers('write');
      await process()(job(), FIRST);
      expect(await outcomeOfFinding()).toBe('open');
    });
  });
});
