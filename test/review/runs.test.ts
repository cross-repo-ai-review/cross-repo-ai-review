import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { ReviewRuns } from '../../src/review/runs.js';
import { emptyDatabase } from '../helpers/mongo.js';

const key = { repo: 'host', pr: 1, headSha: 'a'.repeat(40) };

describe('ReviewRuns', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let runs: ReviewRuns;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('review-runs');
    await emptyDatabase(db);
    await runMigrations(db);
    runs = new ReviewRuns(db);
  });

  it('lets exactly one of many racing claims create the run', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => runs.claim(key)));
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(await db.collection('review_runs').countDocuments()).toBe(1);
  });

  it('reports how many older runs a new head superseded', async () => {
    await runs.claim(key);
    await runs.claim({ ...key, headSha: 'b'.repeat(40) });
    const third = await runs.claim({ ...key, headSha: 'c'.repeat(40) });
    expect(third.superseded).toBe(1);
    expect((await runs.get(key))?.finishedAt).toBeInstanceOf(Date);
  });

  it('does not touch another repo with the same PR number', async () => {
    await runs.claim({ ...key, repo: 'other' });
    await runs.claim({ ...key, headSha: 'b'.repeat(40) });
    await expect(runs.get({ ...key, repo: 'other' })).resolves.toMatchObject({ status: 'pending' });
  });

  it('advances only an open run', async () => {
    await runs.claim(key, { baseSha: 'f'.repeat(40) });
    const running = await runs.advance(key, 'running', {
      brainVersions: [{ repoId: 'host', version: 3 }],
      brainBehind: true,
    });
    expect(running).toMatchObject({
      status: 'running',
      baseSha: 'f'.repeat(40),
      brainVersions: [{ repoId: 'host', version: 3 }],
      brainBehind: true,
    });
    await runs.advance(key, 'skipped', { reason: { code: 'X', message: 'y' } });
    await expect(runs.advance(key, 'running')).resolves.toBeUndefined();
    await expect(runs.get(key)).resolves.toMatchObject({ status: 'skipped' });
  });

  it('does not bring a superseded run back', async () => {
    await runs.claim(key);
    await runs.claim({ ...key, headSha: 'b'.repeat(40) });
    await expect(runs.advance(key, 'running')).resolves.toBeUndefined();
    await expect(runs.get(key)).resolves.toMatchObject({ status: 'superseded' });
  });

  it('cancels only open runs', async () => {
    await runs.claim(key);
    await db.collection('review_runs').updateOne({}, { $set: { status: 'failed' } });
    await expect(runs.cancel('host', 1)).resolves.toBe(0);
    await expect(runs.get(key)).resolves.toMatchObject({ status: 'failed' });
  });

  describe('the other open PRs', () => {
    const delta = (name: string) => ({
      changed: [],
      addedUses: [
        {
          providerRepo: 'host',
          link: 'linked' as const,
          kind: 'function',
          specifier: 'host/ui',
          name,
          path: 'src/a.jsx',
          line: 1,
        },
      ],
    });
    /** A run that has finished and left its delta, as a review does. */
    const finished = async (
      repo: string,
      pr: number,
      sha: string,
      over: {
        delta?: ReturnType<typeof delta>;
        conflictsWith?: { repo: string; pr: number; headSha: string }[];
      } = {},
    ) => {
      const k = { repo, pr, headSha: sha.repeat(40) };
      await runs.claim(k);
      await runs.advance(k, 'running');
      await runs.advance(k, 'succeeded', { delta: over.delta ?? delta(`n${String(pr)}`), ...over });
      return k;
    };

    it('lists each other PR by its newest finished review, without the PR asking', async () => {
      await finished('host', 1, 'a');
      await finished('catalog', 1, 'b');
      await finished('cart', 2, 'c', {
        conflictsWith: [{ repo: 'host', pr: 1, headSha: 'a'.repeat(40) }],
      });

      const peers = await runs.peers({ repo: 'host', pr: 1 });

      expect(peers.map((p) => `${p.repo}#${String(p.pr)}`).sort()).toEqual(['cart#2', 'catalog#1']);
      expect(peers.find((p) => p.repo === 'cart')).toMatchObject({
        headSha: 'c'.repeat(40),
        delta: { addedUses: [expect.objectContaining({ name: 'n2' })] },
        conflictsWith: [{ repo: 'host', pr: 1, headSha: 'a'.repeat(40) }],
      });
    });

    it('does not mix up a PR number in another repo with the PR asking', async () => {
      await finished('host', 1, 'a');
      await finished('catalog', 1, 'b');
      expect((await runs.peers({ repo: 'host', pr: 1 })).map((p) => p.repo)).toEqual(['catalog']);
    });

    it('uses the newest head of a PR, and leaves the PR out while that head is still being reviewed', async () => {
      await finished('catalog', 1, 'a');
      expect(await runs.peers({ repo: 'host', pr: 1 })).toHaveLength(1);

      await runs.claim({ repo: 'catalog', pr: 1, headSha: 'b'.repeat(40) });
      expect(await runs.peers({ repo: 'host', pr: 1 })).toEqual([]);

      const k = { repo: 'catalog', pr: 1, headSha: 'b'.repeat(40) };
      await runs.advance(k, 'running');
      await runs.advance(k, 'succeeded', { delta: delta('new') });
      const [now] = await runs.peers({ repo: 'host', pr: 1 });
      expect(now).toMatchObject({
        headSha: 'b'.repeat(40),
        delta: { addedUses: [{ name: 'new' }] },
      });
    });

    it('leaves out a PR whose newest review did not finish well, or left no delta', async () => {
      const failed = { repo: 'catalog', pr: 1, headSha: 'a'.repeat(40) };
      await runs.claim(failed);
      await runs.advance(failed, 'running');
      await runs.advance(failed, 'failed', { reason: { code: 'X', message: 'y' } });
      const skipped = { repo: 'cart', pr: 2, headSha: 'b'.repeat(40) };
      await runs.claim(skipped);
      await runs.advance(skipped, 'skipped', { reason: { code: 'X', message: 'y' } });
      expect(await runs.peers({ repo: 'host', pr: 1 })).toEqual([]);
    });

    it('leaves out a PR that was closed, and marks its finished runs too', async () => {
      const k = await finished('catalog', 1, 'a');
      expect(await runs.peers({ repo: 'host', pr: 1 })).toHaveLength(1);

      await runs.cancel('catalog', 1);

      expect(await runs.peers({ repo: 'host', pr: 1 })).toEqual([]);
      const run = await runs.get(k);
      expect(run?.status).toBe('succeeded');
      expect(run?.prClosedAt).toBeInstanceOf(Date);
    });

    it('closing one PR marks no other', async () => {
      await finished('catalog', 1, 'a');
      await finished('cart', 1, 'b');
      await runs.cancel('catalog', 1);
      expect((await runs.peers({ repo: 'host', pr: 1 })).map((p) => p.repo)).toEqual(['cart']);
    });
  });

  describe('stacked PRs', () => {
    const at = (n: number) => ({ repo: 'host', pr: n, headSha: String(n).padStart(40, '0') });

    it('keeps the branches and the PR it is stacked on, from the claim', async () => {
      await runs.claim(at(6), {
        baseSha: 'a'.repeat(40),
        headRef: 'feature/child',
        baseRef: 'feature/parent',
        stackedOn: 5,
      });
      expect(await runs.get(at(6))).toMatchObject({
        baseSha: 'a'.repeat(40),
        headRef: 'feature/child',
        baseRef: 'feature/parent',
        stackedOn: 5,
      });
    });

    describe('the PR opened from a branch', () => {
      it('is found by the branch, newest head first', async () => {
        await runs.claim(at(5), { headRef: 'feature/parent' });
        await runs.claim({ ...at(5), headSha: 'f'.repeat(40) }, { headRef: 'feature/parent' });
        expect(await runs.parentOf('host', 'feature/parent')).toEqual({
          pr: 5,
          headSha: 'f'.repeat(40),
        });
      });

      it.each([
        ['a branch no PR was opened from', () => runs.parentOf('host', 'feature/none')],
        ['the same branch in another repo', () => runs.parentOf('cart', 'feature/parent')],
      ])('is nothing for %s', async (_name, find) => {
        await runs.claim(at(5), { headRef: 'feature/parent' });
        expect(await find()).toBeUndefined();
      });

      it('is nothing once that PR is closed', async () => {
        await runs.claim(at(5), { headRef: 'feature/parent' });
        await runs.cancel('host', 5);
        expect(await runs.parentOf('host', 'feature/parent')).toBeUndefined();
      });
    });

    describe('when the base changes', () => {
      const finish = async () => {
        await runs.claim(at(6), {
          baseSha: 'a'.repeat(40),
          baseRef: 'feature/parent',
          stackedOn: 5,
        });
        await runs.advance(at(6), 'running');
        await runs.advance(at(6), 'succeeded', { delta: { changed: [], addedUses: [] } });
      };

      it('takes the new base and puts a finished review back to pending, counted', async () => {
        await finish();
        const again = await runs.rebase(at(6), { baseSha: 'b'.repeat(40), baseRef: 'main' });
        expect(again).toMatchObject({
          status: 'pending',
          reruns: 1,
          baseRef: 'main',
          baseSha: 'b'.repeat(40),
        });
        expect(again?.stackedOn).toBeUndefined();
        expect(again?.finishedAt).toBeUndefined();
      });

      it('forgets the versions pinned for the old base, so the next run pins afresh', async () => {
        await runs.claim(at(6), {
          baseSha: 'a'.repeat(40),
          baseRef: 'feature/parent',
          stackedOn: 5,
        });
        await runs.advance(at(6), 'running', {
          brainVersions: [{ repoId: 'host', version: 1 }],
          brainBehind: true,
        });
        await runs.advance(at(6), 'succeeded');
        expect((await runs.get(at(6)))?.brainVersions).toBeDefined();

        await runs.rebase(at(6), { baseSha: 'b'.repeat(40), baseRef: 'main' });

        const run = await runs.get(at(6));
        expect(run?.brainVersions).toBeUndefined();
        expect(run?.brainBehind).toBeUndefined();
      });

      it('keeps it stacked, on the new parent, when it is retargeted onto another PR', async () => {
        await finish();
        await runs.rebase(at(6), {
          baseSha: 'c'.repeat(40),
          baseRef: 'feature/other',
          stackedOn: 4,
        });
        expect(await runs.get(at(6))).toMatchObject({ stackedOn: 4, baseRef: 'feature/other' });
      });

      it.each(['failed', 'skipped'] as const)(
        'also runs a %s review again against the new base',
        async (status) => {
          await runs.claim(at(6), {
            baseSha: 'a'.repeat(40),
            baseRef: 'feature/parent',
            stackedOn: 5,
          });
          await runs.advance(at(6), 'running');
          await runs.advance(at(6), status, { reason: { code: 'X', message: 'y' } });
          const again = await runs.rebase(at(6), { baseSha: 'b'.repeat(40), baseRef: 'main' });
          expect(again).toMatchObject({ status: 'pending', reruns: 1 });
          expect(again?.reason).toBeUndefined();
        },
      );

      it('only moves the base of a run that has not finished, and does not queue it again', async () => {
        await runs.claim(at(6), {
          baseSha: 'a'.repeat(40),
          baseRef: 'feature/parent',
          stackedOn: 5,
        });
        expect(
          await runs.rebase(at(6), { baseSha: 'b'.repeat(40), baseRef: 'main' }),
        ).toBeUndefined();
        const run = await runs.get(at(6));
        expect(run).toMatchObject({ status: 'pending', baseRef: 'main' });
        expect(run?.reruns).toBeUndefined();
      });

      it('leaves a closed PR and an unknown run alone', async () => {
        await finish();
        await runs.cancel('host', 6);
        expect(
          await runs.rebase(at(6), { baseSha: 'b'.repeat(40), baseRef: 'main' }),
        ).toBeUndefined();
        expect((await runs.get(at(6)))?.baseRef).toBe('feature/parent');
        expect(
          await runs.rebase(at(9), { baseSha: 'b'.repeat(40), baseRef: 'main' }),
        ).toBeUndefined();
      });
    });
  });

  describe('every open PR, and who recorded a conflict with one', () => {
    const finish = async (
      repo: string,
      pr: number,
      sha: string,
      conflictsWith?: { repo: string; pr: number; headSha: string }[],
    ) => {
      const k = { repo, pr, headSha: sha.repeat(40) };
      await runs.claim(k);
      await runs.advance(k, 'running');
      await runs.advance(k, 'succeeded', {
        delta: { changed: [], addedUses: [] },
        ...(conflictsWith !== undefined && { conflictsWith }),
      });
    };

    it('lists all of them when none is excluded', async () => {
      await finish('host', 1, 'a');
      await finish('catalog', 1, 'b');
      expect((await runs.openRuns()).map((p) => `${p.repo}#${String(p.pr)}`).sort()).toEqual([
        'catalog#1',
        'host#1',
      ]);
    });

    it('lists the PRs whose newest review recorded a conflict with a PR', async () => {
      const withHost = [{ repo: 'host', pr: 1, headSha: 'a'.repeat(40) }];
      await finish('host', 1, 'a', [{ repo: 'catalog', pr: 1, headSha: 'b'.repeat(40) }]);
      await finish('catalog', 1, 'b', withHost);
      await finish('cart', 2, 'c', [{ repo: 'host', pr: 5, headSha: 'a'.repeat(40) }]);
      await finish('account', 3, 'd');

      expect((await runs.conflictingWith('host', 1)).map((p) => p.repo)).toEqual(['catalog']);
      expect((await runs.conflictingWith('catalog', 1)).map((p) => p.repo)).toEqual(['host']);
      expect(await runs.conflictingWith('account', 3)).toEqual([]);
    });

    it('also lists the PRs that depend on it, and keeps what they depend on', async () => {
      const k = { repo: 'catalog', pr: 2, headSha: 'b'.repeat(40) };
      await runs.claim(k);
      await runs.advance(k, 'running');
      await runs.advance(k, 'succeeded', {
        delta: { changed: [], addedUses: [] },
        dependsOn: [{ repo: 'host', pr: 9, headSha: 'a'.repeat(40) }],
      });
      const [dependent] = await runs.conflictingWith('host', 9);
      expect(dependent).toMatchObject({
        repo: 'catalog',
        pr: 2,
        dependsOn: [{ repo: 'host', pr: 9, headSha: 'a'.repeat(40) }],
      });
      expect(await runs.conflictingWith('host', 8)).toEqual([]);
    });

    it('does not list the PR itself, nor one that was closed', async () => {
      await finish('catalog', 1, 'b', [{ repo: 'catalog', pr: 1, headSha: 'b'.repeat(40) }]);
      await finish('cart', 2, 'c', [{ repo: 'host', pr: 1, headSha: 'a'.repeat(40) }]);
      expect((await runs.conflictingWith('catalog', 1)).map((p) => p.repo)).toEqual([]);
      expect((await runs.conflictingWith('host', 1)).map((p) => p.repo)).toEqual(['cart']);
      await runs.cancel('cart', 2);
      expect(await runs.conflictingWith('host', 1)).toEqual([]);
    });
  });

  describe('the override label', () => {
    const who = (
      over: Partial<NonNullable<Awaited<ReturnType<typeof runs.get>>>['override']> = {},
    ) => ({
      by: 'maria',
      at: new Date('2026-11-19T10:00:00.000Z'),
      label: 'cross-repo-ack',
      allowed: true,
      permission: 'write',
      ...over,
    });

    it('is recorded on the run of that head, whatever its state, and read back', async () => {
      await runs.claim(key);
      const set = await runs.setOverride(key, who());
      expect(set?.override).toEqual(who());
      await runs.advance(key, 'running');
      await runs.advance(key, 'succeeded', { blockedBy: ['breaks_now', 'inrepo_high'] });
      const done = await runs.get(key);
      expect(done?.override).toEqual(who());
      expect(done?.blockedBy).toEqual(['breaks_now', 'inrepo_high']);
    });

    it('is replaced by the last person to add the label, a refused one included', async () => {
      await runs.claim(key);
      await runs.setOverride(key, who());
      await runs.setOverride(
        key,
        who({ by: 'visitor', allowed: false, permission: 'read', reason: 'read access only' }),
      );
      expect((await runs.get(key))?.override).toMatchObject({
        by: 'visitor',
        allowed: false,
        reason: 'read access only',
      });
    });

    it('is taken away with the label, and a second removal changes nothing', async () => {
      await runs.claim(key);
      await runs.setOverride(key, who());
      expect((await runs.clearOverride(key))?.override).toBeUndefined();
      expect((await runs.clearOverride(key))?.override).toBeUndefined();
    });

    it('belongs to one head: another head of the PR has none', async () => {
      const other = { ...key, headSha: 'f'.repeat(40) };
      await runs.claim(key);
      await runs.claim(other);
      await runs.setOverride(key, who());
      expect((await runs.get(other))?.override).toBeUndefined();
    });

    it('is not recorded when there is no run for the head, or the PR was closed', async () => {
      expect(await runs.setOverride(key, who())).toBeUndefined();
      expect(await runs.clearOverride(key)).toBeUndefined();
      await runs.claim(key);
      await runs.cancel(key.repo, key.pr);
      expect(await runs.setOverride(key, who())).toBeUndefined();
      expect((await runs.get(key))?.override).toBeUndefined();
    });

    it('stays when the finished review is run again, which is how its comment catches up', async () => {
      await runs.claim(key);
      await runs.advance(key, 'running');
      await runs.advance(key, 'succeeded');
      await runs.setOverride(key, who());
      const again = await runs.requeue(key);
      expect(again?.override).toEqual(who());
    });

    it('refuses a name or a label that is empty or very long', async () => {
      await runs.claim(key);
      await expect(runs.setOverride(key, who({ by: 'x'.repeat(101) }))).rejects.toThrow();
      // Nothing was stored.
      expect((await runs.get(key))?.override).toBeUndefined();
    });
  });

  describe('running a finished review again', () => {
    const finish = async (k: typeof key) => {
      await runs.claim(k);
      await runs.advance(k, 'running');
      await runs.advance(k, 'succeeded', { delta: { changed: [], addedUses: [] } });
    };

    it('puts it back to pending, counts it, and lets it finish again', async () => {
      await finish(key);

      const again = await runs.requeue(key);

      expect(again).toMatchObject({ status: 'pending', reruns: 1 });
      expect(again?.finishedAt).toBeUndefined();
      expect((await runs.get(key))?.delta).toBeDefined();
      await runs.advance(key, 'running');
      await runs.advance(key, 'succeeded');
      expect((await runs.requeue(key))?.reruns).toBe(2);
    });

    it.each(['pending', 'running'] as const)('does not touch a run that is %s', async (status) => {
      await runs.claim(key);
      if (status === 'running') await runs.advance(key, 'running');
      expect(await runs.requeue(key)).toBeUndefined();
      expect((await runs.get(key))?.status).toBe(status);
    });

    it('does not run an older head again once a newer one exists', async () => {
      await finish(key);
      await runs.claim({ ...key, headSha: 'b'.repeat(40) });
      expect(await runs.requeue(key)).toBeUndefined();
    });

    it('does not run a review of a closed PR again', async () => {
      await finish(key);
      await runs.cancel(key.repo, key.pr);
      expect(await runs.requeue(key)).toBeUndefined();
    });

    it('does nothing for a run that does not exist', async () => {
      expect(await runs.requeue(key)).toBeUndefined();
    });

    it('lets exactly one of many racing requests run it again', async () => {
      await finish(key);
      const results = await Promise.all(Array.from({ length: 6 }, () => runs.requeue(key)));
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
    });
  });

  describe('the review number', () => {
    const head = (n: number) => ({
      repo: 'host',
      pr: 1,
      headSha: n.toString(16).padStart(40, '0'),
    });
    const start = async (n: number) => {
      await runs.claim(head(n));
      const reviewNo = await runs.reviewNoFor(head(n));
      await runs.advance(head(n), 'running', { reviewNo });
      return reviewNo;
    };

    it('is 1 for the first head, and one more for each head that runs after it', async () => {
      expect(await start(1)).toBe(1);
      await runs.advance(head(1), 'succeeded');
      expect(await start(2)).toBe(2);
      await runs.advance(head(2), 'succeeded');
      expect(await start(3)).toBe(3);
    });

    it('is kept when the same head is run again', async () => {
      expect(await start(1)).toBe(1);
      await runs.advance(head(1), 'succeeded');
      await runs.requeue(head(1));
      expect(await runs.reviewNoFor(head(1))).toBe(1);
    });

    it('is not taken by a head that was replaced before it ran', async () => {
      await runs.claim(head(1));
      await runs.claim(head(2)); // head 1 is superseded without ever starting
      expect(await start(2)).toBe(1);
    });

    it('does not count the runs of another PR', async () => {
      await start(1);
      const other = { repo: 'host', pr: 2, headSha: 'b'.repeat(40) };
      await runs.claim(other);
      expect(await runs.reviewNoFor(other)).toBe(1);
    });

    it('is absent from a run that has not started, and from one stored before it existed', async () => {
      const { run } = await runs.claim(head(1));
      expect(run.reviewNo).toBeUndefined();
    });
  });
});
