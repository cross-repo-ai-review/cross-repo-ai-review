import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHubAdapter } from '../../src/hosts/github/adapter.js';
import { SUMMARY_MARKER } from '../../src/review/comments.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { saveGitHubApp } from '../../src/secrets/github-app.js';
import { SecretStore } from '../../src/secrets/store.js';
import { startFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { emptyDatabase } from '../helpers/mongo.js';

const APP_ID = 4242;
const target = (pr = 7) => ({
  repo: { repoId: 'host', gitUrl: 'https://github.com/acme/host.git', trackedBranch: 'main' },
  pr,
});
const everything = (error: unknown): string =>
  JSON.stringify(error, Object.getOwnPropertyNames(error)) + String((error as Error).stack);

describe('GitHub publisher', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: SecretStore;
  let fake: FakeGitHub;
  let pair: { privateKey: KeyObject; publicKey: KeyObject };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('gh-publisher');
    await emptyDatabase(db);
    store = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    fake = await startFakeGitHub(() => pair.publicKey);
    await saveGitHubApp(store, {
      appId: APP_ID,
      privateKey: pair.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
    });
  });
  afterEach(async () => {
    await fake.close();
  });

  const publisher = (options: { requestTimeoutMs?: number } = {}) => {
    const adapter = new GitHubAdapter({
      secrets: store,
      apiUrl: fake.url,
      webHost: 'github.com',
      ...options,
    });
    return adapter.publisher;
  };
  const summary = (text = 'first') => `${SUMMARY_MARKER}\n\n${text}`;

  it('posts the summary as a new comment on the pull request', async () => {
    const result = await publisher().upsertSummary(target(), SUMMARY_MARKER, summary());

    expect(result.action).toBe('created');
    expect(fake.comments).toEqual([
      { id: result.commentId, issue: 7, body: summary(), appId: APP_ID },
    ]);
  });

  it('asks GitHub for a token that can comment and nothing else, for this repo only', async () => {
    await publisher().upsertSummary(target(), SUMMARY_MARKER, summary());

    expect(fake.permissionsAsked).toEqual([{ pull_requests: 'write', metadata: 'read' }]);
    const tokenRequest = fake.requests.find((r) => r.path.includes('/access_tokens'));
    expect(tokenRequest?.body).toMatchObject({ repositories: ['host'] });
    expect(JSON.stringify(fake.permissionsAsked)).not.toContain('contents');
  });

  it('edits its own summary in place on the next push, and does not post a second', async () => {
    const first = await publisher().upsertSummary(target(), SUMMARY_MARKER, summary('first'));
    const second = await publisher().upsertSummary(target(), SUMMARY_MARKER, summary('second'));

    expect(second).toEqual({ commentId: first.commentId, action: 'updated' });
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toBe(summary('second'));
  });

  it('writes nothing when the summary has not changed', async () => {
    await publisher().upsertSummary(target(), SUMMARY_MARKER, summary());
    const writes = () =>
      fake.requests.filter((r) => r.method !== 'GET' && r.path.includes('comments'));
    const before = writes().length;

    expect((await publisher().upsertSummary(target(), SUMMARY_MARKER, summary())).action).toBe(
      'unchanged',
    );
    expect(writes()).toHaveLength(before);
  });

  it('never edits a comment it did not make, even one that starts with the marker', async () => {
    fake.comments.push({ id: 5, issue: 7, body: `${SUMMARY_MARKER}\nplanted`, appId: null });
    fake.comments.push({ id: 6, issue: 7, body: `${SUMMARY_MARKER}\nother app`, appId: 1 });

    const result = await publisher().upsertSummary(target(), SUMMARY_MARKER, summary());

    expect(result.action).toBe('created');
    expect(fake.comments.find((c) => c.id === 5)?.body).toBe(`${SUMMARY_MARKER}\nplanted`);
    expect(fake.comments.find((c) => c.id === 6)?.body).toBe(`${SUMMARY_MARKER}\nother app`);
  });

  it('keeps pull requests apart', async () => {
    await publisher().upsertSummary(target(7), SUMMARY_MARKER, summary('seven'));
    await publisher().upsertSummary(target(8), SUMMARY_MARKER, summary('eight'));
    expect(fake.comments.map((c) => [c.issue, c.body.slice(-5)])).toEqual([
      [7, 'seven'],
      [8, 'eight'],
    ]);
  });

  it('finds its comment on a later page of a long conversation', async () => {
    for (let i = 0; i < 130; i += 1)
      fake.comments.push({ id: 10 + i, issue: 7, body: `chat ${String(i)}`, appId: null });
    fake.comments.push({ id: 500, issue: 7, body: summary('old'), appId: APP_ID });

    const result = await publisher().upsertSummary(target(), SUMMARY_MARKER, summary('new'));
    expect(result).toEqual({ commentId: 500, action: 'updated' });
  });

  describe('inline comments', () => {
    const PATCH = [
      '@@ -10,4 +10,5 @@',
      ' context a',
      '-removed b',
      '+added b1',
      '+added b2',
      ' context c',
      ' context d',
    ].join('\n');
    const HEAD = 'd'.repeat(40);
    const input = (key: string, line: number, over: Record<string, unknown> = {}) => ({
      key,
      marker: `<!-- finding:${key} -->`,
      path: 'src/ui.jsx',
      line,
      side: 'head' as const,
      body: `<!-- finding:${key} -->\nbody ${key}`,
      ...over,
    });
    const inlineWrites = () =>
      fake.requests.filter((r) => r.method !== 'GET' && r.path.includes('/pulls/'));
    beforeEach(() => {
      fake.prFiles[7] = [{ filename: 'src/ui.jsx', patch: PATCH }, { filename: 'logo.png' }];
    });

    it('places comments on lines of the diff in one review, at the head commit', async () => {
      const results = await publisher().publishInline(target(), HEAD, [
        input('a', 11),
        input('b', 13),
      ]);

      expect(results.map((r) => [r.key, r.action])).toEqual([
        ['a', 'created'],
        ['b', 'created'],
      ]);
      expect(results.every((r) => typeof r.commentId === 'number')).toBe(true);
      const reviews = fake.requests.filter((r) => r.path.endsWith('/reviews'));
      expect(reviews).toHaveLength(1);
      expect(reviews[0]?.body).toMatchObject({
        commit_id: HEAD,
        event: 'COMMENT',
        comments: [
          { path: 'src/ui.jsx', line: 11, side: 'RIGHT' },
          { path: 'src/ui.jsx', line: 13, side: 'RIGHT' },
        ],
      });
      expect(fake.reviewComments.map((c) => c.line)).toEqual([11, 13]);
    });

    it('with create off, edits the comments that exist and creates none, and posts no review at all', async () => {
      await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      const before = fake.reviewComments.length;
      const results = await publisher().publishInline(
        target(),
        HEAD,
        [input('a', 11, { body: '<!-- finding:a -->\nbody a, now changed' }), input('b', 13)],
        { create: false },
      );
      expect(results.map((r) => [r.key, r.action])).toEqual([
        ['a', 'updated'],
        ['b', 'not-created'],
      ]);
      // The new one was not posted and the review endpoint was called once only, for the first.
      expect(fake.reviewComments).toHaveLength(before);
      expect(fake.requests.filter((r) => r.path.endsWith('/reviews'))).toHaveLength(1);
      expect(results[1]?.commentId).toBeUndefined();
    });

    it('with create on, as before, places a new comment', async () => {
      const results = await publisher().publishInline(target(), HEAD, [input('b', 13)], {
        create: true,
      });
      expect(results[0]?.action).toBe('created');
    });

    it('puts a comment about a removed line on the old side of the diff', async () => {
      const [result] = await publisher().publishInline(target(), HEAD, [
        input('gone', 11, { side: 'base' }),
      ]);
      expect(result?.action).toBe('created');
      expect(fake.reviewComments[0]).toMatchObject({ line: 11, side: 'LEFT' });
    });

    it('does not place a comment on a line outside the diff, in an unchanged file or on a binary one', async () => {
      const results = await publisher().publishInline(target(), HEAD, [
        input('far', 30),
        // Line 14 exists in the new file only.
        input('wrong-side', 14, { side: 'base' }),
        input('other', 11, { path: 'src/untouched.js' }),
        input('binary', 1, { path: 'logo.png' }),
        input('ok', 12),
      ]);
      expect(results.map((r) => [r.key, r.action])).toEqual([
        ['far', 'not-in-diff'],
        ['wrong-side', 'not-in-diff'],
        ['other', 'not-in-diff'],
        ['binary', 'not-in-diff'],
        ['ok', 'created'],
      ]);
      expect(fake.reviewComments).toHaveLength(1);
    });

    describe('when the declaration is not in the diff', () => {
      const ENTRY_PATCH = ['@@ -20,3 +20,2 @@', ' export {', '-  formatPrice,', ' };'].join('\n');
      beforeEach(() => {
        fake.prFiles[7] = [{ filename: 'src/ui/index.js', patch: ENTRY_PATCH }];
      });

      it('comments on the first changed line of the fallback file, on the side it changed', async () => {
        const [result] = await publisher().publishInline(target(), HEAD, [
          input('mod', 12, { path: 'vite.config.js', fallbackPaths: ['src/ui/index.js'] }),
        ]);

        expect(result?.action).toBe('created');
        // The removed line is line 21 of the old file.
        expect(fake.reviewComments[0]).toMatchObject({
          path: 'src/ui/index.js',
          line: 21,
          side: 'LEFT',
        });
      });

      it('uses the first fallback file the PR changed, and none when it changed none', async () => {
        const [placed] = await publisher().publishInline(target(), HEAD, [
          input('a', 12, {
            path: 'vite.config.js',
            fallbackPaths: ['src/other.js', 'src/ui/index.js'],
          }),
        ]);
        expect(placed?.action).toBe('created');
        expect(fake.reviewComments[0]?.path).toBe('src/ui/index.js');

        const [missed] = await publisher().publishInline(target(), HEAD, [
          input('b', 12, { path: 'vite.config.js', fallbackPaths: ['src/other.js'] }),
        ]);
        expect(missed?.action).toBe('not-in-diff');
      });

      it('prefers the declaration itself when that is in the diff', async () => {
        fake.prFiles[7] = [
          { filename: 'vite.config.js', patch: '@@ -10,2 +10,3 @@\n a\n+b\n c' },
          { filename: 'src/ui/index.js', patch: ENTRY_PATCH },
        ];
        await publisher().publishInline(target(), HEAD, [
          input('c', 11, { path: 'vite.config.js', fallbackPaths: ['src/ui/index.js'] }),
        ]);
        expect(fake.reviewComments[0]).toMatchObject({
          path: 'vite.config.js',
          line: 11,
          side: 'RIGHT',
        });
      });

      it('still finds its comment again on the next push and edits it in place', async () => {
        const comment = input('mod', 12, {
          path: 'vite.config.js',
          fallbackPaths: ['src/ui/index.js'],
        });
        await publisher().publishInline(target(), HEAD, [comment]);
        const [again] = await publisher().publishInline(target(), HEAD, [
          { ...comment, body: `${comment.marker}\nnew text` },
        ]);
        expect(again?.action).toBe('updated');
        expect(fake.reviewComments).toHaveLength(1);
      });
    });

    it('makes no review at all when nothing is in the diff, and no call for an empty list', async () => {
      await publisher().publishInline(target(), HEAD, [input('far', 30)]);
      expect(fake.requests.filter((r) => r.path.endsWith('/reviews'))).toHaveLength(0);
      fake.requests.length = 0;
      expect(await publisher().publishInline(target(), HEAD, [])).toEqual([]);
      expect(fake.requests).toHaveLength(0);
    });

    it('edits its comment in place on the next push, and leaves an unchanged one alone', async () => {
      const [first] = await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      const again = await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      expect(again).toEqual([{ key: 'a', commentId: first?.commentId, action: 'unchanged' }]);
      expect(inlineWrites()).toHaveLength(1);

      const edited = await publisher().publishInline(target(), 'e'.repeat(40), [
        input('a', 11, { body: '<!-- finding:a -->\nnew text' }),
      ]);
      expect(edited).toEqual([{ key: 'a', commentId: first?.commentId, action: 'updated' }]);
      expect(fake.reviewComments).toHaveLength(1);
      expect(fake.reviewComments[0]?.body).toBe('<!-- finding:a -->\nnew text');
    });

    describe('retiring comments', () => {
      const retireA = (body: string) =>
        body.startsWith('<!-- finding:a -->') ? `${body}\nRETIRED` : undefined;

      it('edits the comments the caller names, only its own, and says how many', async () => {
        await publisher().publishInline(target(), HEAD, [input('a', 11), input('b', 13)]);
        fake.reviewComments.push({
          id: 1,
          pr: 7,
          reviewId: 1,
          body: '<!-- finding:a -->\nsomeone else’s',
          path: 'src/ui.jsx',
          line: 11,
          side: 'RIGHT',
          appId: null,
        });

        const edited = await publisher().retireInline(target(), retireA);

        expect(edited).toBe(1);
        const ours = fake.reviewComments.filter((c) => c.id !== 1);
        expect(ours.map((c) => c.body)).toEqual([
          '<!-- finding:a -->\nbody a\nRETIRED',
          '<!-- finding:b -->\nbody b',
        ]);
        expect(fake.reviewComments.find((c) => c.id === 1)?.body).toBe(
          '<!-- finding:a -->\nsomeone else’s',
        );
      });

      it('writes nothing when no comment is to be retired, and asks the caller once per comment', async () => {
        await publisher().publishInline(target(), HEAD, [input('a', 11), input('b', 13)]);
        const writes = inlineWrites().length;
        const asked: string[] = [];
        expect(
          await publisher().retireInline(target(), (body) => {
            asked.push(body);
            return undefined;
          }),
        ).toBe(0);
        expect(asked).toHaveLength(2);
        expect(inlineWrites()).toHaveLength(writes);
      });

      it('leaves a comment alone when the new body is the same', async () => {
        await publisher().publishInline(target(), HEAD, [input('a', 11)]);
        const writes = inlineWrites().length;
        expect(await publisher().retireInline(target(), (body) => body)).toBe(0);
        expect(inlineWrites()).toHaveLength(writes);
      });

      it('does nothing on a PR with no comments of ours', async () => {
        expect(await publisher().retireInline(target(), () => 'x')).toBe(0);
      });
    });

    it('edits some comments and adds others in the same call', async () => {
      await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      const results = await publisher().publishInline(target(), HEAD, [
        input('a', 11, { body: '<!-- finding:a -->\nchanged' }),
        input('b', 13),
      ]);
      expect(results.map((r) => [r.key, r.action])).toEqual([
        ['a', 'updated'],
        ['b', 'created'],
      ]);
    });

    it('never edits a review comment it did not make, even with the same marker', async () => {
      fake.reviewComments.push({
        id: 1,
        pr: 7,
        reviewId: 1,
        body: '<!-- finding:a -->\nplanted',
        path: 'src/ui.jsx',
        line: 11,
        side: 'RIGHT',
        appId: null,
      });
      const [result] = await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      expect(result?.action).toBe('created');
      expect(fake.reviewComments.find((c) => c.id === 1)?.body).toBe('<!-- finding:a -->\nplanted');
    });

    it('recognises its own review comments by their author, since GitHub sets no app on them', async () => {
      const [first] = await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      // As on GitHub: the stored comment says who wrote it, and nothing about an app.
      expect(fake.reviewComments).toHaveLength(1);
      const again = await publisher().publishInline(target(), 'e'.repeat(40), [input('a', 11)]);

      expect(again).toEqual([{ key: 'a', commentId: first?.commentId, action: 'unchanged' }]);
      expect(fake.reviewComments).toHaveLength(1);
      expect(fake.requests.filter((r) => r.path.endsWith('/reviews'))).toHaveLength(1);
    });

    it('never edits a review comment written by another app’s bot, with the same marker', async () => {
      fake.reviewComments.push({
        id: 2,
        pr: 7,
        reviewId: 2,
        body: '<!-- finding:a -->\nother app',
        path: 'src/ui.jsx',
        line: 11,
        side: 'RIGHT',
        appId: 99,
      });
      const [result] = await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      expect(result?.action).toBe('created');
      expect(fake.reviewComments.find((c) => c.id === 2)?.body).toBe(
        '<!-- finding:a -->\nother app',
      );
    });

    it('looks up its bot account once and reuses it', async () => {
      const posting = publisher();
      await posting.publishInline(target(), HEAD, [input('a', 11)]);
      await posting.publishInline(target(), HEAD, [input('b', 13)]);
      expect(fake.requests.filter((r) => r.path === '/app')).toHaveLength(1);
    });

    it('fails clearly when GitHub will not say who the App is', async () => {
      const posting = publisher();
      fake.appSlug = '';
      await expect(posting.publishInline(target(), HEAD, [input('a', 11)])).rejects.toMatchObject({
        code: 'GITHUB_API_UNAVAILABLE',
      });
    });

    it('reports a comment given twice once', async () => {
      const results = await publisher().publishInline(target(), HEAD, [
        input('a', 11),
        input('a', 11),
      ]);
      expect(results).toHaveLength(1);
      expect(fake.reviewComments).toHaveLength(1);
    });

    it('finds files and comments on later pages of a large pull request', async () => {
      fake.prFiles[7] = [
        ...Array.from({ length: 130 }, (_, i) => ({ filename: `f${String(i)}.js`, patch: PATCH })),
        { filename: 'src/ui.jsx', patch: PATCH },
      ];
      const results = await publisher().publishInline(target(), HEAD, [input('a', 11)]);
      expect(results[0]?.action).toBe('created');
    });

    it('turns a refusal from GitHub into our error, with no comment text in it', async () => {
      fake.override.comments = { status: 422, body: { message: 'nope' } };
      const error = await publisher()
        .publishInline(target(), HEAD, [input('a', 11, { body: 'secret review text' })])
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'GITHUB_APP_AUTH_FAILED' });
      expect(everything(error)).not.toContain('secret review text');
    });
  });

  describe('the files of a pull request', () => {
    it('lists them with their patches, without one for a binary file, using the comments token', async () => {
      fake.prFiles[7] = [
        { filename: 'src/a.ts', patch: '@@ -1 +1 @@\n+x' },
        { filename: 'logo.png' },
      ];
      const files = await publisher().changedFiles(target());

      expect(files).toEqual([{ path: 'src/a.ts', patch: '@@ -1 +1 @@\n+x' }, { path: 'logo.png' }]);
      expect(fake.requests.filter((r) => r.method !== 'GET' && r.path.includes('/pulls/'))).toEqual(
        [],
      );
    });

    it('reads every page', async () => {
      fake.prFiles[7] = Array.from({ length: 250 }, (_, i) => ({
        filename: `f${String(i)}.ts`,
        patch: '@@ -1 +1 @@\n+x',
      }));
      expect(await publisher().changedFiles(target())).toHaveLength(250);
    });

    it('is empty for a PR with no files', async () => {
      expect(await publisher().changedFiles(target())).toEqual([]);
    });
  });

  describe('check run', () => {
    const SHA = 'f'.repeat(40);
    const commit = { repo: target().repo, headSha: SHA };
    const running = {
      name: 'cross-repo-ai-review',
      state: 'running' as const,
      title: 'Review in progress',
      summary: 'Working.',
    };
    const done = {
      name: 'cross-repo-ai-review',
      state: 'completed' as const,
      conclusion: 'neutral' as const,
      title: '🔴 Breaks now: 2 call sites affected',
      summary: 'Details are in the comment.',
    };

    it('creates the check on the commit, in progress', async () => {
      const result = await publisher().setCheck(commit, running);

      expect(result.action).toBe('created');
      expect(fake.checkRuns).toEqual([
        {
          id: result.checkId,
          headSha: SHA,
          name: 'cross-repo-ai-review',
          status: 'in_progress',
          output: { title: 'Review in progress', summary: 'Working.' },
          appId: APP_ID,
        },
      ]);
    });

    it('maps the states: pending is queued, completed carries its conclusion', async () => {
      await publisher().setCheck(commit, { ...running, state: 'pending' });
      expect(fake.checkRuns[0]?.status).toBe('queued');
      await publisher().setCheck(commit, done);
      expect(fake.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    });

    it('updates the same check as the review moves on, and makes only one', async () => {
      const first = await publisher().setCheck(commit, running);
      const second = await publisher().setCheck(commit, done);

      expect(second).toEqual({ checkId: first.checkId, action: 'updated' });
      expect(fake.checkRuns).toHaveLength(1);
      expect(fake.checkRuns[0]).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    });

    it('writes nothing when a retried job reports the same result', async () => {
      await publisher().setCheck(commit, done);
      const writes = () =>
        fake.requests.filter((r) => r.method !== 'GET' && r.path.includes('check-runs'));
      const before = writes().length;
      expect((await publisher().setCheck(commit, done)).action).toBe('unchanged');
      expect(writes()).toHaveLength(before);
    });

    it('keeps commits apart, so a new push gets a check of its own', async () => {
      await publisher().setCheck(commit, done);
      await publisher().setCheck({ ...commit, headSha: 'a'.repeat(40) }, running);
      expect(fake.checkRuns.map((c) => c.headSha)).toEqual([SHA, 'a'.repeat(40)]);
    });

    it('never updates a check another app or person made under the same name', async () => {
      fake.checkRuns.push({
        id: 1,
        headSha: SHA,
        name: 'cross-repo-ai-review',
        status: 'completed',
        conclusion: 'success',
        output: { title: 'planted', summary: 'planted' },
        appId: 99,
      });
      const result = await publisher().setCheck(commit, done);
      expect(result.action).toBe('created');
      expect(fake.checkRuns.find((c) => c.id === 1)?.output.title).toBe('planted');
    });

    it('uses a token with Checks write only, separate from the comment token', async () => {
      await publisher().upsertSummary(target(), SUMMARY_MARKER, summary());
      await publisher().setCheck(commit, done);

      expect(fake.permissionsAsked).toEqual([
        { pull_requests: 'write', metadata: 'read' },
        { checks: 'write', metadata: 'read' },
      ]);
    });

    it('cuts a title and summary that are too long', async () => {
      await publisher().setCheck(commit, {
        ...done,
        title: 't'.repeat(500),
        summary: 's'.repeat(70_000),
      });
      expect(fake.checkRuns[0]?.output.title).toHaveLength(200);
      expect(fake.checkRuns[0]?.output.summary.length).toBeLessThanOrEqual(60_000);
    });

    it('names Checks: write when the owner has not accepted it, and a missing commit apart', async () => {
      fake.override.token = { status: 422, body: { message: 'permissions not granted' } };
      await expect(publisher().setCheck(commit, done)).rejects.toMatchObject({
        code: 'GITHUB_APP_AUTH_FAILED',
        message: expect.stringContaining('Checks: write') as string,
      });
      fake.override.token = undefined;
      fake.override.comments = { status: 404, body: { message: 'nope' } };
      await expect(publisher().setCheck(commit, done)).rejects.toMatchObject({
        code: 'GITHUB_COMMIT_NOT_FOUND',
      });
      fake.override.comments = { status: 403, body: { message: 'nope' } };
      await expect(publisher().setCheck(commit, done)).rejects.toMatchObject({
        message: expect.stringContaining('Checks: write') as string,
      });
    });
  });

  describe('failures', () => {
    it('needs the App: posting cannot be anonymous', async () => {
      await db.dropDatabase();
      store = await SecretStore.open(
        db,
        keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
      );
      await expect(publisher().upsertSummary(target(), SUMMARY_MARKER, 'x')).rejects.toMatchObject({
        code: 'GITHUB_APP_REQUIRED',
      });
      expect(fake.requests).toHaveLength(0);
    });

    it('says what to do when the App was not granted the new permission', async () => {
      fake.override.token = { status: 422, body: { message: 'permissions not granted' } };
      await expect(publisher().upsertSummary(target(), SUMMARY_MARKER, 'x')).rejects.toMatchObject({
        code: 'GITHUB_APP_AUTH_FAILED',
        message: expect.stringContaining('Pull requests: write') as string,
      });
    });

    it.each([
      [404, 'GITHUB_PR_NOT_FOUND'],
      [401, 'GITHUB_APP_AUTH_FAILED'],
      [403, 'GITHUB_APP_AUTH_FAILED'],
      [422, 'GITHUB_APP_AUTH_FAILED'],
      [500, 'GITHUB_API_UNAVAILABLE'],
    ])('maps a %i from the comments API to %s', async (status, code) => {
      fake.override.comments = { status, body: { message: 'nope' } };
      const error = await publisher()
        .upsertSummary(target(), SUMMARY_MARKER, 'x')
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ code });
    });

    it('treats rate limiting as retryable, not as a refusal', async () => {
      fake.override.comments = {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
        body: { message: 'rate limit' },
      };
      await expect(publisher().upsertSummary(target(), SUMMARY_MARKER, 'x')).rejects.toMatchObject({
        code: 'GITHUB_API_UNAVAILABLE',
      });
    });

    it('gives up on a GitHub that does not answer', async () => {
      const slow = publisher({ requestTimeoutMs: 200 });
      await slow.upsertSummary(target(), SUMMARY_MARKER, 'warm up');
      fake.hang = true;
      await expect(slow.upsertSummary(target(), SUMMARY_MARKER, 'x')).rejects.toMatchObject({
        code: 'GITHUB_API_UNAVAILABLE',
      });
    });

    it('carries no token, key or comment text in any error', async () => {
      fake.override.comments = { status: 500, body: { message: 'boom' } };
      const error = await publisher()
        .upsertSummary(target(), SUMMARY_MARKER, 'secret review text')
        .catch((e: unknown) => e);
      const text = everything(error);
      expect(text).not.toContain('ghs_');
      expect(text).not.toContain('BEGIN');
      expect(text).not.toContain('secret review text');
    });
  });

  describe('reading a file', () => {
    const SHA = 'c'.repeat(40);
    const repo = target().repo;
    beforeEach(() => {
      fake.files[`acme/host@${SHA}:src/Page.jsx`] = { content: 'line one\nline two\n' };
    });
    const reader = () =>
      new GitHubAdapter({ secrets: store, apiUrl: fake.url, webHost: 'github.com' });

    it('gives the text of a file at a commit, with a token that can only read contents', async () => {
      expect(await reader().readFile(repo, 'src/Page.jsx', SHA)).toBe('line one\nline two\n');
      expect(fake.permissionsAsked).toEqual([{ contents: 'read', metadata: 'read' }]);
      const request = fake.requests.find((r) => r.path.includes('/contents/'));
      expect(request?.path).toContain(`ref=${SHA}`);
      expect(request?.method).toBe('GET');
    });

    it('reads a public repo with no token when no App is stored', async () => {
      await db.collection('secrets').deleteMany({});
      expect(await reader().readFile(repo, 'src/Page.jsx', SHA)).toBe('line one\nline two\n');
      expect(fake.requests.at(-1)?.headers.authorization).toBeUndefined();
    });

    it('gives nothing for a file that is not there', async () => {
      expect(await reader().readFile(repo, 'src/Missing.jsx', SHA)).toBeUndefined();
    });

    it.each([
      '../etc/passwd',
      '/etc/passwd',
      'src/../../x',
      'a//b',
      './x',
      '',
      'src/\u0000x',
      'x'.repeat(1_001),
    ])('never asks GitHub for the path %j, which comes from scanned code', async (path) => {
      expect(await reader().readFile(repo, path, SHA)).toBeUndefined();
      expect(fake.requests.filter((r) => r.path.includes('/contents/'))).toEqual([]);
    });

    it.each(['main', 'abc', `${SHA}; rm`, ''])(
      'never asks for the ref %j: it must be a commit',
      async (ref) => {
        expect(await reader().readFile(repo, 'src/Page.jsx', ref)).toBeUndefined();
        expect(fake.requests.filter((r) => r.path.includes('/contents/'))).toEqual([]);
      },
    );

    it('gives nothing for a directory, a file too large to show, or a binary', async () => {
      fake.files[`acme/host@${SHA}:dir`] = { content: '', type: 'dir' };
      fake.files[`acme/host@${SHA}:big.js`] = { content: 'x', size: 2_000_000 };
      fake.files[`acme/host@${SHA}:logo.png`] = {
        content: Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00]),
      };
      for (const path of ['dir', 'big.js', 'logo.png'])
        expect(await reader().readFile(repo, path, SHA), path).toBeUndefined();
    });

    it('is still an error when GitHub is down or limiting, so the caller can tell', async () => {
      fake.override.comments = { status: 500, body: { message: 'boom' } };
      await expect(reader().readFile(repo, 'src/Page.jsx', SHA)).rejects.toMatchObject({
        code: 'GITHUB_API_UNAVAILABLE',
      });
    });
  });
});
