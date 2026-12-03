import { createHmac } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { ScanKey } from '../../src/jobs/scan-jobs.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { saveGitHubWebhookSecret } from '../../src/secrets/github-webhook.js';
import { SecretStore } from '../../src/secrets/store.js';
import { ReviewRuns, type ReviewKey } from '../../src/review/runs.js';
import { createGitHubWebhookService, headRefOf } from '../../src/webhooks/github.js';
import { emptyDatabase } from '../helpers/mongo.js';

const SECRET = 'a-webhook-secret-of-at-least-32-characters';
const SHA = 'c'.repeat(40);

const sign = (body: Buffer, secret = SECRET) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function push(over: Record<string, unknown> = {}, repository = 'acme/host') {
  const body = Buffer.from(
    JSON.stringify({
      ref: 'refs/heads/main',
      after: SHA,
      deleted: false,
      repository: { full_name: repository },
      ...over,
    }),
  );
  return { event: 'push', delivery: 'd-1', signature: sign(body), body };
}

const HEAD = 'd'.repeat(40);
const BASE = 'b'.repeat(40);

function pullRequest(
  over: {
    action?: string;
    pr?: Record<string, unknown>;
    number?: number;
    changes?: Record<string, unknown>;
  } = {},
  repository = 'acme/host',
) {
  const body = Buffer.from(
    JSON.stringify({
      action: over.action ?? 'opened',
      number: over.number ?? 7,
      pull_request: {
        draft: false,
        user: { type: 'User' },
        head: { sha: HEAD, ref: 'feature/a' },
        base: { ref: 'main', sha: BASE },
        ...over.pr,
      },
      ...(over.changes !== undefined && { changes: over.changes }),
      repository: { full_name: repository },
    }),
  );
  return { event: 'pull_request', delivery: 'd-2', signature: sign(body), body };
}

describe('GitHub webhook service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let secrets: SecretStore;
  let queued: ScanKey[];
  let enqueued: ReviewKey[];
  let reruns: number[];
  let accepted: boolean;
  let clock: number;

  const service = (
    secretTtlMs = 30_000,
    extra: Partial<Parameters<typeof createGitHubWebhookService>[0]> = {},
  ) =>
    createGitHubWebhookService({
      secrets,
      store: () => Promise.resolve(store),
      queue: {
        enqueue: (key) => {
          queued.push(key);
          return Promise.resolve({ accepted, job: {} as never });
        },
      },
      reviewRuns: new ReviewRuns(db),
      reviewQueue: {
        enqueue: (key, rerun) => {
          enqueued.push(key);
          reruns.push(rerun ?? 0);
          return Promise.resolve();
        },
      },
      secretTtlMs,
      now: () => clock,
      ...extra,
    });

  const register = (repoId: string, gitUrl: string, trackedBranch = 'main', host = 'github') =>
    store.registerRepo({ repoId, gitUrl, trackedBranch, host });

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('webhook');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    await saveGitHubWebhookSecret(secrets, SECRET);
    queued = [];
    enqueued = [];
    reruns = [];
    accepted = true;
    clock = 1_000_000;
    await register('host', 'https://github.com/acme/host.git');
  });

  describe('signature', () => {
    it('queues nothing for a wrong signature, and says nothing about why', async () => {
      const delivery = { ...push(), signature: sign(push().body, 'x'.repeat(40)) };
      await expect(service().handle(delivery)).rejects.toMatchObject({
        code: 'WEBHOOK_SIGNATURE_INVALID',
        status: 401,
      });
      expect(queued).toEqual([]);
    });

    it('refuses a body changed after it was signed', async () => {
      const signed = push();
      const tampered = Buffer.from(signed.body.toString().replace('main', 'dev'));
      await expect(service().handle({ ...signed, body: tampered })).rejects.toMatchObject({
        code: 'WEBHOOK_SIGNATURE_INVALID',
      });
    });

    it('refuses a missing or malformed signature without reading the secret', async () => {
      let reads = 0;
      const counting = createGitHubWebhookService({
        secrets: new Proxy(secrets, {
          get(target, prop, receiver) {
            if (prop === 'info') reads += 1;
            return Reflect.get(target, prop, receiver) as unknown;
          },
        }),
        store: () => Promise.resolve(store),
        queue: { enqueue: () => Promise.reject(new Error('must not queue')) },
        reviewRuns: new ReviewRuns(db),
        reviewQueue: { enqueue: () => Promise.reject(new Error('must not queue')) },
      });
      for (const signature of [undefined, '', 'sha256=zz', 'sha1=abc'])
        await expect(counting.handle({ ...push(), signature })).rejects.toMatchObject({
          code: 'WEBHOOK_SIGNATURE_INVALID',
        });
      expect(reads).toBe(0);
    });

    it('refuses everything while no secret is stored, even a delivery signed with an empty secret', async () => {
      await db.collection('secrets').deleteMany({});
      const body = Buffer.from('{}');
      for (const secret of ['', 'anything'])
        await expect(
          service().handle({ event: 'ping', delivery: 'x', signature: sign(body, secret), body }),
        ).rejects.toMatchObject({ code: 'WEBHOOK_NOT_CONFIGURED', status: 503 });
    });

    it('fails, rather than accepting, when the stored secret cannot be opened', async () => {
      const other = await SecretStore.open(
        db,
        keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
      );
      const svc = createGitHubWebhookService({
        secrets: other,
        store: () => Promise.resolve(store),
        queue: { enqueue: () => Promise.reject(new Error('must not queue')) },
        reviewRuns: new ReviewRuns(db),
        reviewQueue: { enqueue: () => Promise.reject(new Error('must not queue')) },
      });
      await expect(svc.handle(push())).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });
    });

    it('picks up a new secret within the cache time, and not before', async () => {
      const svc = service(30_000);
      await svc.handle(push());
      await saveGitHubWebhookSecret(secrets, 'b'.repeat(40));
      clock += 29_999;
      await expect(svc.handle(push())).resolves.toBeDefined();
      clock += 1;
      await expect(svc.handle(push())).rejects.toMatchObject({
        code: 'WEBHOOK_SIGNATURE_INVALID',
      });
      const body = push().body;
      await expect(
        svc.handle({ event: 'ping', delivery: 'x', signature: sign(body, 'b'.repeat(40)), body }),
      ).resolves.toEqual({ status: 'pong' });
    });

    it('remembers that no secret is set up for the same time', async () => {
      await db.collection('secrets').deleteMany({});
      const svc = service(30_000);
      await expect(svc.handle(push())).rejects.toMatchObject({ code: 'WEBHOOK_NOT_CONFIGURED' });
      await saveGitHubWebhookSecret(secrets, SECRET);
      await expect(svc.handle(push())).rejects.toMatchObject({ code: 'WEBHOOK_NOT_CONFIGURED' });
      clock += 30_000;
      await expect(svc.handle(push())).resolves.toMatchObject({ status: 'queued' });
    });
  });

  describe('events', () => {
    it('answers a ping', async () => {
      const body = Buffer.from('{"zen":"x"}');
      await expect(
        service().handle({ event: 'ping', delivery: 'p', signature: sign(body), body }),
      ).resolves.toEqual({ status: 'pong' });
      expect(queued).toEqual([]);
    });

    it('accepts and ignores events it does not use', async () => {
      const body = Buffer.from('{}');
      for (const event of ['issues', 'pull_request_review', undefined])
        await expect(
          service().handle({ event, delivery: 'x', signature: sign(body), body }),
        ).resolves.toMatchObject({ status: 'ignored' });
      expect(queued).toEqual([]);
    });
  });

  describe('push', () => {
    it('queues an incremental scan of the new head of the tracked branch', async () => {
      await expect(service().handle(push())).resolves.toEqual({
        status: 'queued',
        scans: [{ repoId: 'host', sha: SHA, accepted: true }],
      });
      expect(queued).toEqual([{ repoId: 'host', sha: SHA, type: 'incremental' }]);
    });

    it('reports a scan that was already queued, which is how a duplicate delivery ends', async () => {
      accepted = false;
      await expect(service().handle(push())).resolves.toMatchObject({
        scans: [{ repoId: 'host', accepted: false }],
      });
    });

    it('ignores a branch that is not tracked', async () => {
      await expect(service().handle(push({ ref: 'refs/heads/feature' }))).resolves.toMatchObject({
        status: 'ignored',
      });
      await expect(service().handle(push({ ref: 'refs/heads/mai' }))).resolves.toMatchObject({
        status: 'ignored',
      });
      await expect(service().handle(push({ ref: 'refs/heads/Main' }))).resolves.toMatchObject({
        status: 'ignored',
      });
      expect(queued).toEqual([]);
    });

    it('matches a tracked branch that has slashes', async () => {
      await register('release', 'https://github.com/acme/rel.git', 'release/2.x');
      await service().handle(push({ ref: 'refs/heads/release/2.x' }, 'acme/rel'));
      expect(queued).toEqual([{ repoId: 'release', sha: SHA, type: 'incremental' }]);
    });

    it('ignores tags and other refs', async () => {
      // Some of these would read as the tracked branch if the prefix were cut by length alone.
      for (const ref of [
        'refs/tags/main',
        'refs/tags/xmain',
        'refs/notes/main',
        'main',
        'refs/remotes/main',
        'refs/pull/1/head',
      ])
        await expect(service().handle(push({ ref }))).resolves.toMatchObject({
          status: 'ignored',
        });
      expect(queued).toEqual([]);
    });

    it('ignores a deleted branch, however GitHub says so', async () => {
      await expect(service().handle(push({ deleted: true }))).resolves.toMatchObject({
        status: 'ignored',
      });
      await expect(service().handle(push({ after: '0'.repeat(40) }))).resolves.toMatchObject({
        status: 'ignored',
      });
      expect(queued).toEqual([]);
    });

    it('ignores a repository that is not registered', async () => {
      await expect(service().handle(push({}, 'acme/other'))).resolves.toMatchObject({
        status: 'ignored',
      });
      await expect(service().handle(push({}, 'other/host'))).resolves.toMatchObject({
        status: 'ignored',
      });
      expect(queued).toEqual([]);
    });

    it('finds the repo whatever the case of its name or the form of its registered URL', async () => {
      await register('ssh', 'git@github.com:Acme/Ssh-Repo.git');
      await register('plain', 'https://github.com/acme/plain');
      await service().handle(push({}, 'ACME/ssh-repo'));
      await service().handle(push({}, 'acme/Plain'));
      expect(queued.map((q) => q.repoId)).toEqual(['ssh', 'plain']);
    });

    it('queues each registered repo that tracks the branch', async () => {
      await register('host-copy', 'https://github.com/acme/host.git');
      await register('other-branch', 'https://github.com/acme/host.git', 'dev');
      const result = await service().handle(push());
      expect(result).toMatchObject({ status: 'queued' });
      expect(queued.map((q) => q.repoId)).toEqual(['host', 'host-copy']);
    });

    it('queues the repos in the order of their ids', async () => {
      await register('zeta', 'https://github.com/acme/host.git');
      await register('alpha', 'https://github.com/acme/host.git');
      await service().handle(push());
      expect(queued.map((q) => q.repoId)).toEqual(['alpha', 'host', 'zeta']);
    });

    it('never matches a repo of another git host or a local one', async () => {
      await db.collection('repos').deleteMany({});
      await register('local', '/srv/acme/host', 'main', 'local');
      await register('gitlab', 'https://github.com/acme/host.git', 'main', 'gitlab');
      await expect(service().handle(push())).resolves.toMatchObject({ status: 'ignored' });
      expect(queued).toEqual([]);
    });

    it('does not let one unreadable registered URL hide the others', async () => {
      await register('weird', 'not a url');
      await service().handle(push());
      expect(queued.map((q) => q.repoId)).toEqual(['host']);
    });

    it('refuses a signed push whose payload is not what GitHub sends', async () => {
      const bad = [
        Buffer.from('not json'),
        Buffer.from('null'),
        Buffer.from(JSON.stringify({ ref: 'refs/heads/main', after: SHA })),
        Buffer.from(JSON.stringify({ ref: 1, after: SHA, repository: { full_name: 'acme/host' } })),
        push({ after: 'not-a-sha' }).body,
        push({ after: SHA.toUpperCase() }).body,
        push({ after: 'c'.repeat(39) }).body,
      ];
      for (const body of bad)
        await expect(
          service().handle({ event: 'push', delivery: 'x', signature: sign(body), body }),
        ).rejects.toMatchObject({ code: 'WEBHOOK_PAYLOAD_INVALID', status: 400 });
      expect(queued).toEqual([]);
    });

    it('ignores the extra fields a real payload carries', async () => {
      await service().handle(
        push({
          pusher: { name: 'x' },
          commits: [{ id: SHA }],
          repository: { full_name: 'acme/host', id: 1 },
        }),
      );
      expect(queued).toHaveLength(1);
    });
  });
  describe('pull_request', () => {
    const key = { repo: 'host', pr: 7, headSha: HEAD };

    it('claims a run for the head of a PR onto the tracked branch', async () => {
      const outcome = await service().handle(pullRequest());
      expect(outcome).toEqual({
        status: 'claimed',
        runs: [{ repoId: 'host', pr: 7, headSha: HEAD, accepted: true }],
      });
      await expect(new ReviewRuns(db).get(key)).resolves.toMatchObject({ status: 'pending' });
      expect(queued).toEqual([]);
      expect(enqueued).toEqual([key]);
      await expect(new ReviewRuns(db).get(key)).resolves.toMatchObject({ baseSha: BASE });
    });

    it('claims nothing new for a repeated delivery', async () => {
      await service().handle(pullRequest());
      const again = await service().handle(pullRequest());
      expect(again).toMatchObject({ runs: [{ accepted: false }] });
      expect(await db.collection('review_runs').countDocuments()).toBe(1);
      // The repeat queues the run again (a no-op on the real queue), in case the queue lost it.
      expect(enqueued).toEqual([key, key]);
    });

    it('does not queue a run that already started', async () => {
      await service().handle(pullRequest());
      await db.collection('review_runs').updateOne({}, { $set: { status: 'running' } });
      await service().handle(pullRequest());
      expect(enqueued).toHaveLength(1);
    });

    it.each(['synchronize', 'reopened', 'ready_for_review'])('reviews on %s', async (action) => {
      await expect(service().handle(pullRequest({ action }))).resolves.toMatchObject({
        status: 'claimed',
      });
    });

    it('supersedes the older open run of the same PR, and only that PR', async () => {
      const runs = new ReviewRuns(db);
      await service().handle(pullRequest({ number: 8 }));
      await service().handle(pullRequest());
      const newer = 'e'.repeat(40);
      await service().handle(pullRequest({ pr: { head: { sha: newer, ref: 'feature/a' } } }));
      await expect(runs.get(key)).resolves.toMatchObject({ status: 'superseded' });
      await expect(runs.get({ ...key, headSha: newer })).resolves.toMatchObject({
        status: 'pending',
      });
      await expect(runs.get({ ...key, pr: 8 })).resolves.toMatchObject({ status: 'pending' });
    });

    it('leaves a finished run alone when a newer head arrives', async () => {
      await service().handle(pullRequest());
      await db.collection('review_runs').updateOne({}, { $set: { status: 'succeeded' } });
      await service().handle(
        pullRequest({ pr: { head: { sha: 'e'.repeat(40), ref: 'feature/a' } } }),
      );
      await expect(new ReviewRuns(db).get(key)).resolves.toMatchObject({ status: 'succeeded' });
    });

    it('cancels the open runs when the PR is closed', async () => {
      await service().handle(pullRequest());
      await expect(service().handle(pullRequest({ action: 'closed' }))).resolves.toEqual({
        status: 'cancelled',
        runs: 1,
        rerun: 0,
      });
      await expect(new ReviewRuns(db).get(key)).resolves.toMatchObject({ status: 'cancelled' });
    });

    describe('telling analytics how a PR ended', () => {
      const closedCalls: [string, number, boolean][] = [];
      const withHook = () =>
        service(30_000, {
          onPrClosed: (repoId, pr, merged) => {
            closedCalls.push([repoId, pr, merged]);
            return Promise.resolve();
          },
        });
      beforeEach(() => {
        closedCalls.length = 0;
      });

      it('says merged when the PR was merged', async () => {
        await withHook().handle(pullRequest({ action: 'closed', pr: { merged: true } }));
        expect(closedCalls).toEqual([['host', 7, true]]);
      });

      it('says not merged when it was only closed', async () => {
        await withHook().handle(pullRequest({ action: 'closed', pr: { merged: false } }));
        await withHook().handle(pullRequest({ action: 'closed', number: 9 }));
        expect(closedCalls).toEqual([
          ['host', 7, false],
          ['host', 9, false],
        ]);
      });

      it('says nothing for a PR that is opened or pushed to, or of a repo nobody registered', async () => {
        await withHook().handle(pullRequest());
        await withHook().handle(pullRequest({ action: 'synchronize' }));
        await withHook().handle(pullRequest({ action: 'closed' }, 'acme/unknown'));
        expect(closedCalls).toEqual([]);
      });
    });

    describe('stacked PRs', () => {
      const PARENT_HEAD = 'a'.repeat(40);
      const CHILD_HEAD = 'c'.repeat(40);
      /** PR 5 is open from `feature/parent`, onto main. */
      const parentOpen = () =>
        service().handle(
          pullRequest({
            number: 5,
            pr: { head: { sha: PARENT_HEAD, ref: 'feature/parent' } },
          }),
        );
      /** PR 6 is opened from `feature/child` onto `feature/parent`. */
      const child = (over: Parameters<typeof pullRequest>[0] = {}) =>
        pullRequest({
          number: 6,
          ...over,
          pr: {
            head: { sha: CHILD_HEAD, ref: 'feature/child' },
            base: { ref: 'feature/parent', sha: PARENT_HEAD },
            ...over.pr,
          },
        });

      it('claims the run of a PR onto the branch of another open PR, and records what it is stacked on', async () => {
        await parentOpen();
        enqueued = [];

        const outcome = await service().handle(child());

        expect(outcome).toMatchObject({
          status: 'claimed',
          runs: [{ repoId: 'host', pr: 6, accepted: true }],
        });
        const run = await new ReviewRuns(db).get({ repo: 'host', pr: 6, headSha: CHILD_HEAD });
        expect(run).toMatchObject({
          status: 'pending',
          baseSha: PARENT_HEAD,
          baseRef: 'feature/parent',
          headRef: 'feature/child',
          stackedOn: 5,
        });
        expect(enqueued).toHaveLength(1);
      });

      it('records the head of a fork PR as owner:branch, so a PR onto a same-named branch here is not stacked on it', async () => {
        await service().handle(
          pullRequest({
            number: 5,
            pr: {
              head: {
                sha: PARENT_HEAD,
                ref: 'feature/parent',
                label: 'someone:feature/parent',
                repo: { full_name: 'someone/host' },
              },
            },
          }),
        );
        const fork = await new ReviewRuns(db).get({ repo: 'host', pr: 5, headSha: PARENT_HEAD });
        expect(fork).toMatchObject({ headRef: 'someone:feature/parent' });
        enqueued = [];

        // PR 6 is onto this repo's own feature/parent branch, which is not PR 5's: not reviewed.
        const outcome = await service().handle(child());
        expect(outcome).toMatchObject({ status: 'ignored' });
        expect(enqueued).toEqual([]);
      });

      it('treats a head in the same repo, in any case, as no fork, and a deleted fork as one', () => {
        const head = { ref: 'b', label: 'acme:b' };
        expect(headRefOf({ ...head, repo: { full_name: 'Acme/Host' } }, 'acme/host')).toBe('b');
        expect(headRefOf(head, 'acme/host')).toBe('b');
        expect(headRefOf({ ...head, repo: null }, 'acme/host')).toBe('acme:b');
        expect(headRefOf({ ref: 'b', repo: null }, 'acme/host')).toBe('fork:b');
      });

      it('records the branches of an ordinary PR too, so a later PR can be stacked on it, and no stack', async () => {
        await parentOpen();
        const run = await new ReviewRuns(db).get({ repo: 'host', pr: 5, headSha: PARENT_HEAD });
        expect(run).toMatchObject({ baseRef: 'main', headRef: 'feature/parent' });
        expect(run?.stackedOn).toBeUndefined();
      });

      it.each([
        ['no PR is open from that branch', () => Promise.resolve()],
        [
          'the PR it would be stacked on was closed',
          async () => {
            await parentOpen();
            await service().handle(
              pullRequest({
                number: 5,
                action: 'closed',
                pr: { head: { sha: PARENT_HEAD, ref: 'feature/parent' } },
              }),
            );
          },
        ],
      ])('ignores a PR onto a branch when %s', async (_name, setup) => {
        await setup();
        enqueued = [];
        await expect(service().handle(child())).resolves.toEqual({
          status: 'ignored',
          reason: 'not a tracked branch',
        });
        expect(enqueued).toEqual([]);
        expect(
          await new ReviewRuns(db).get({ repo: 'host', pr: 6, headSha: CHILD_HEAD }),
        ).toBeUndefined();
      });

      it('does not mix up a branch of another repo', async () => {
        await register('cart', 'https://github.com/acme/cart.git');
        await service().handle(
          pullRequest(
            { number: 5, pr: { head: { sha: PARENT_HEAD, ref: 'feature/parent' } } },
            'acme/cart',
          ),
        );
        await expect(service().handle(child())).resolves.toMatchObject({ status: 'ignored' });
      });

      describe('when the base changes', () => {
        const retarget = (to: string, sha = BASE) =>
          child({
            action: 'edited',
            changes: { base: { ref: { from: 'feature/parent' } } },
            pr: { base: { ref: to, sha } },
          });

        it('runs a finished review again against the new base, as an ordinary PR once it is the tracked branch', async () => {
          await parentOpen();
          await service().handle(child());
          const runs = new ReviewRuns(db);
          const key = { repo: 'host', pr: 6, headSha: CHILD_HEAD };
          await runs.advance(key, 'running');
          await runs.advance(key, 'succeeded', { delta: { changed: [], addedUses: [] } });
          enqueued = [];
          reruns = [];

          const outcome = await service().handle(retarget('main'));

          expect(outcome).toMatchObject({ status: 'claimed', runs: [{ pr: 6, accepted: false }] });
          const run = await runs.get(key);
          expect(run).toMatchObject({
            status: 'pending',
            baseRef: 'main',
            baseSha: BASE,
            reruns: 1,
          });
          expect(run?.stackedOn).toBeUndefined();
          expect(enqueued).toEqual([key]);
          expect(reruns).toEqual([1]);
        });

        it('keeps it stacked when it is retargeted onto another open PR’s branch', async () => {
          await parentOpen();
          await service().handle(
            pullRequest({ number: 4, pr: { head: { sha: 'd'.repeat(40), ref: 'feature/other' } } }),
          );
          await service().handle(child());
          const runs = new ReviewRuns(db);
          const key = { repo: 'host', pr: 6, headSha: CHILD_HEAD };
          await runs.advance(key, 'running');
          await runs.advance(key, 'succeeded');

          await service().handle(retarget('feature/other', 'd'.repeat(40)));

          await expect(runs.get(key)).resolves.toMatchObject({
            stackedOn: 4,
            baseRef: 'feature/other',
          });
        });

        it('ignores an edit that does not change the base, such as a new title', async () => {
          await expect(
            service().handle(child({ action: 'edited', changes: { title: { from: 'old' } } })),
          ).resolves.toEqual({ status: 'ignored', reason: 'pull_request edited is not used' });
        });

        it('takes the new base for a run that has not started, without a second job', async () => {
          await parentOpen();
          await service().handle(child());
          enqueued = [];
          await service().handle(retarget('main'));
          const run = await new ReviewRuns(db).get({ repo: 'host', pr: 6, headSha: CHILD_HEAD });
          expect(run).toMatchObject({ status: 'pending', baseRef: 'main' });
          expect(run?.stackedOn).toBeUndefined();
          expect(run?.reruns).toBeUndefined();
        });
      });
    });

    describe('a PR that recorded a conflict with the one that is closed', () => {
      const peerKey = { repo: 'catalog', pr: 1, headSha: 'c'.repeat(40) };
      const delta = { changed: [], addedUses: [] };
      /** catalog#1's review finished, and found host#7 in conflict (or whatever `conflictsWith` says). */
      const peerFinished = async (
        conflictsWith: { repo: string; pr: number; headSha: string }[],
      ) => {
        const runs = new ReviewRuns(db);
        await runs.claim(peerKey);
        await runs.advance(peerKey, 'running');
        await runs.advance(peerKey, 'succeeded', { delta, conflictsWith });
      };

      it('has its review run again, so the comment about the conflict retires', async () => {
        await service().handle(pullRequest());
        await peerFinished([{ repo: 'host', pr: 7, headSha: HEAD }]);
        enqueued = [];

        const outcome = await service().handle(pullRequest({ action: 'closed' }));

        expect(outcome).toEqual({ status: 'cancelled', runs: 1, rerun: 1 });
        expect(enqueued).toEqual([peerKey]);
        // A job of its own, not the first one's id again.
        expect(reruns.at(-1)).toBe(1);
        await expect(new ReviewRuns(db).get(peerKey)).resolves.toMatchObject({
          status: 'pending',
          reruns: 1,
        });
      });

      it('also when the closed PR’s own review had finished', async () => {
        await service().handle(pullRequest());
        await db
          .collection('review_runs')
          .updateOne({ repo: 'host' }, { $set: { status: 'succeeded' } });
        await peerFinished([{ repo: 'host', pr: 7, headSha: HEAD }]);

        await expect(service().handle(pullRequest({ action: 'closed' }))).resolves.toEqual({
          status: 'cancelled',
          runs: 0,
          rerun: 1,
        });
      });

      it.each([
        ['recorded a conflict with another PR', [{ repo: 'host', pr: 9, headSha: HEAD }]],
        ['recorded no conflict', []],
      ])('leaves a PR that %s alone', async (_name, conflictsWith) => {
        await service().handle(pullRequest());
        await peerFinished(conflictsWith);
        enqueued = [];

        const outcome = await service().handle(pullRequest({ action: 'closed' }));

        expect(outcome).toMatchObject({ rerun: 0 });
        expect(enqueued).toEqual([]);
        await expect(new ReviewRuns(db).get(peerKey)).resolves.toMatchObject({
          status: 'succeeded',
        });
      });

      it('also runs again a PR that depends on the one that is closed, since what it needed will not come', async () => {
        await service().handle(pullRequest());
        const runs = new ReviewRuns(db);
        await runs.claim(peerKey);
        await runs.advance(peerKey, 'running');
        await runs.advance(peerKey, 'succeeded', {
          delta,
          dependsOn: [{ repo: 'host', pr: 7, headSha: HEAD }],
        });
        enqueued = [];

        await expect(service().handle(pullRequest({ action: 'closed' }))).resolves.toMatchObject({
          rerun: 1,
        });
        expect(enqueued).toEqual([peerKey]);
      });

      it('leaves them alone when the PR was merged, because the conflict has come true, not gone', async () => {
        await service().handle(pullRequest());
        await peerFinished([{ repo: 'host', pr: 7, headSha: HEAD }]);
        enqueued = [];

        const outcome = await service().handle(
          pullRequest({ action: 'closed', pr: { merged: true } }),
        );

        expect(outcome).toEqual({ status: 'cancelled', runs: 1, rerun: 0 });
        expect(enqueued).toEqual([]);
        await expect(new ReviewRuns(db).get(peerKey)).resolves.toMatchObject({
          status: 'succeeded',
        });
        // The closed PR itself is closed all the same.
        await expect(new ReviewRuns(db).get(key)).resolves.toMatchObject({ status: 'cancelled' });
      });

      it('does not run again a PR that was closed itself', async () => {
        await service().handle(pullRequest());
        await peerFinished([{ repo: 'host', pr: 7, headSha: HEAD }]);
        await new ReviewRuns(db).cancel('catalog', 1);
        enqueued = [];

        await expect(service().handle(pullRequest({ action: 'closed' }))).resolves.toMatchObject({
          rerun: 0,
        });
        expect(enqueued).toEqual([]);
      });
    });

    it.each([
      ['a draft', { draft: true }, 'a draft PR'],
      ['a bot author', { user: { type: 'Bot' } }, 'a bot PR'],
      ['another base branch', { base: { ref: 'dev', sha: BASE } }, 'not a tracked branch'],
    ])('ignores %s', async (_name, pr, reason) => {
      await expect(service().handle(pullRequest({ pr }))).resolves.toEqual({
        status: 'ignored',
        reason,
      });
      expect(await db.collection('review_runs').countDocuments()).toBe(0);
      expect(enqueued).toEqual([]);
    });

    it('ignores actions that change nothing to review, and unregistered repos', async () => {
      await expect(service().handle(pullRequest({ action: 'labeled' }))).resolves.toMatchObject({
        status: 'ignored',
      });
      await expect(service().handle(pullRequest({}, 'acme/other'))).resolves.toMatchObject({
        status: 'ignored',
      });
      expect(await db.collection('review_runs').countDocuments()).toBe(0);
    });

    it('refuses an unsigned or invalid payload before claiming anything', async () => {
      const bad = pullRequest();
      await expect(
        service().handle({ ...bad, signature: sign(bad.body, 'x'.repeat(40)) }),
      ).rejects.toMatchObject({ status: 401 });
      const body = Buffer.from(JSON.stringify({ action: 'opened', number: 7 }));
      await expect(
        service().handle({
          event: 'pull_request',
          delivery: undefined,
          signature: sign(body),
          body,
        }),
      ).rejects.toMatchObject({ code: 'WEBHOOK_PAYLOAD_INVALID' });
      const short = pullRequest({ pr: { head: { sha: 'abc' } } });
      await expect(service().handle(short)).rejects.toMatchObject({
        code: 'WEBHOOK_PAYLOAD_INVALID',
      });
      expect(await db.collection('review_runs').countDocuments()).toBe(0);
    });
  });
});
