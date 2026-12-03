import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { Checkout } from '../../src/git/clone.js';
import { GitHubAdapter } from '../../src/hosts/github/adapter.js';
import { GitHosts } from '../../src/hosts/registry.js';
import { createLogger } from '../../src/lib/logger.js';
import { createReviewExecutor } from '../../src/review/executor.js';
import { Findings } from '../../src/review/findings-store.js';
import { createPrDiffService } from '../../src/review/pr-diff.js';
import type { ReviewRunDoc } from '../../src/review/runs.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { saveGitHubApp } from '../../src/secrets/github-app.js';
import { SecretStore } from '../../src/secrets/store.js';
import { startFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { removeTrees, writeTree } from '../helpers/fixture-dir.js';
import { passthroughHosts } from '../helpers/hosts.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';
import { emptyDatabase } from '../helpers/mongo.js';

const APP_ID = 4242;
const HEAD = 'b'.repeat(40);

// The whole chain with only GitHub's API faked: executor, publisher, tokens and the diff-line rule.
describe('review executor on GitHub', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let findings: Findings;
  let fake: FakeGitHub;
  let pair: { privateKey: KeyObject; publicKey: KeyObject };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await removeTrees();
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('executor-gh');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    findings = new Findings(db);
    pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    fake = await startFakeGitHub(() => pair.publicKey);
    for (const [repoId, files] of [
      ['host', mfeHost(['Button', 'Card'])],
      ['cart', mfeRemote('cart', ['Button', 'Card'], true)],
    ] as const) {
      await store.registerRepo({
        repoId,
        host: 'github',
        gitUrl: `https://github.com/acme/${repoId}.git`,
        trackedBranch: 'main',
      });
      const { profile, result } = await scanFiles(repoId, files);
      await store.saveVersion({ repoId, commitSha: '1'.repeat(40), stack: profile, result });
    }
    await store.requestIndexUpdate();
  });
  afterEach(async () => {
    await fake.close();
  });

  const runDoc = (versions = [1, 1]): ReviewRunDoc => ({
    repo: 'host',
    pr: 7,
    headSha: HEAD,
    status: 'running',
    schemaVersion: 1,
    brainVersions: [
      { repoId: 'host', version: versions[0] ?? 1 },
      { repoId: 'cart', version: versions[1] ?? 1 },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const review = async (head: Record<string, string>, versions?: number[]) => {
    const secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    await saveGitHubApp(secrets, {
      appId: APP_ID,
      privateKey: pair.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
    });
    const dir = await writeTree(head);
    return createReviewExecutor({
      store,
      findings,
      logger: createLogger('silent'),
      policy: { allowedGitHosts: ['github.com'] },
      hosts: new GitHosts([
        new GitHubAdapter({ secrets, apiUrl: fake.url, webHost: 'github.com' }),
      ]),
      prDiff: createPrDiffService(() => Promise.resolve(store), {
        policy: { allowedGitHosts: ['github.com'] },
        hosts: passthroughHosts().hosts,
        clone: (options): Promise<Checkout> =>
          Promise.resolve({ dir, sha: HEAD, url: options.url, dispose: () => Promise.resolve() }),
      }),
    })({ run: runDoc(versions), signal: new AbortController().signal });
  };

  /** The PR's files as GitHub would list them: Card (the second line of the old file) is deleted. */
  const removeCardFromDiff = () => {
    const old = (mfeHost(['Button', 'Card'])['src/ui.jsx'] ?? '').trimEnd().split('\n');
    fake.prFiles[7] = [
      {
        filename: 'src/ui.jsx',
        patch: [`@@ -1,${String(old.length)} +1 @@`, ` ${old[0] ?? ''}`, `-${old[1] ?? ''}`].join(
          '\n',
        ),
      },
    ];
  };

  it('posts the summary, the inline comment on the removed line, and the check, and records the comment id', async () => {
    removeCardFromDiff();
    const result = await review(mfeHost(['Button']));

    expect(result).toEqual({
      status: 'succeeded',
      verdict: 'breaks-now',
      repoReview: 'skipped',
      delta: expect.objectContaining({ addedUses: [] }) as unknown,
      conflictsWith: [],
      dependsOn: [],
      rerun: [],
    });
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toContain('Cross-repo review');
    expect(fake.reviewComments).toHaveLength(1);
    expect(fake.reviewComments[0]).toMatchObject({
      path: 'src/ui.jsx',
      side: 'LEFT',
      appId: APP_ID,
    });
    expect(fake.checkRuns.map((c) => [c.name, c.status, c.conclusion])).toEqual([
      ['cross-repo-ai-review', 'completed', 'neutral'],
    ]);
    expect(fake.checkRuns[0]?.output.title).toContain('Breaks now');
    const [stored] = await findings.listForRun({ repo: 'host', pr: 7, headSha: HEAD });
    expect(stored?.githubCommentId).toBe(fake.reviewComments[0]?.id);
  });

  it('keeps a review within its GitHub call budget (the GitHub load check, sizing guide)', async () => {
    removeCardFromDiff();
    const kinds = () => {
      const counts = { tokens: 0, reads: 0, writes: 0 };
      for (const r of fake.requests) {
        if (r.path.endsWith('/access_tokens')) counts.tokens += 1;
        else if (r.method === 'GET') counts.reads += 1;
        else counts.writes += 1;
      }
      return counts;
    };
    await review(mfeHost(['Button']));
    // A first review: the PR's files and its comments read, the summary, the inline comment and the check written.
    const first = kinds();
    expect(first).toEqual({
      tokens: 2,
      reads: expect.any(Number) as number,
      writes: expect.any(Number) as number,
    });
    expect(first.reads + first.writes).toBeLessThanOrEqual(15);
    // Content-creating writes count against GitHub's secondary limits (80 a minute, 500 an hour).
    expect(first.writes).toBeLessThanOrEqual(5);
    // The same review again (a retry): it edits what is there and creates nothing new.
    fake.requests.length = 0;
    await review(mfeHost(['Button']));
    const again = kinds();
    expect(again.writes).toBeLessThanOrEqual(first.writes);
    expect(fake.comments).toHaveLength(1);
    expect(fake.reviewComments).toHaveLength(1);
    // What the sizing guide quotes.
    console.info(
      `github calls per review: first ${JSON.stringify(first)}, again ${JSON.stringify(again)}`,
    );
  });

  it('uses a separate token for comments and for the check, each without Contents', async () => {
    removeCardFromDiff();
    await review(mfeHost(['Button']));

    const asked = fake.permissionsAsked.map((p) => Object.keys(p).sort().join('+'));
    expect(new Set(asked)).toEqual(new Set(['checks+metadata', 'metadata+pull_requests']));
    expect(JSON.stringify(fake.permissionsAsked)).not.toContain('contents');
  });

  it('running it again edits what is there and adds nothing', async () => {
    removeCardFromDiff();
    await review(mfeHost(['Button']));
    await review(mfeHost(['Button']));

    expect(fake.comments).toHaveLength(1);
    expect(fake.reviewComments).toHaveLength(1);
    expect(fake.checkRuns).toHaveLength(1);
    expect(await db.collection('findings').countDocuments()).toBe(1);
  });

  it('edits the inline comment of a break that a later push fixes, instead of leaving it looking current', async () => {
    removeCardFromDiff();
    await review(mfeHost(['Button']));
    expect(fake.reviewComments).toHaveLength(1);
    const before = fake.reviewComments[0]?.body ?? '';
    const id = fake.reviewComments[0]?.id;

    // The author restores Card: nothing is removed any more.
    fake.prFiles[7] = [];
    const result = await review(mfeHost(['Button', 'Card']));

    expect(result.verdict).toBe('safe');
    expect(fake.reviewComments).toHaveLength(1);
    const after = fake.reviewComments[0]?.body ?? '';
    expect(fake.reviewComments[0]?.id).toBe(id);
    expect(after).not.toBe(before);
    expect(after.split('\n')[0]).toBe(before.split('\n')[0]);
    expect(after).toContain('**No longer reported** in the latest review');
    expect(after).toContain('<details><summary>What this comment said</summary>');
    expect(after).toContain(before.split('\n').slice(1).join('\n').trim());

    // And a third run leaves it alone.
    const inlineEdits = () =>
      fake.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/pulls/comments/'))
        .length;
    const writes = inlineEdits();
    await review(mfeHost(['Button', 'Card']));
    expect(inlineEdits()).toBe(writes);
  });

  describe('a function removed from a federation module', () => {
    // The module is declared in vite.config.js, but its exports are listed in src/ui.jsx, and that
    // is the only file the PR changes: the real case of removing `formatPrice` from `host/ui`.
    const withPrice = (): Record<string, string> => {
      const files = mfeHost(['Button', 'Card']);
      return {
        ...files,
        'src/ui.jsx': `${files['src/ui.jsx'] ?? ''}export function formatPrice(n) { return String(n); }\n`,
      };
    };

    beforeEach(async () => {
      const cart = {
        ...mfeRemote('cart', ['Button'], true),
        'src/App.jsx':
          "import { formatPrice } from 'host/ui';\nexport const price = formatPrice(5);\n",
      };
      for (const [repoId, files] of [
        ['host', withPrice()],
        ['cart', cart],
      ] as const) {
        const { profile, result } = await scanFiles(repoId, files);
        await store.saveVersion({ repoId, commitSha: '2'.repeat(40), stack: profile, result });
      }
      await store.requestIndexUpdate();
      const lines = (withPrice()['src/ui.jsx'] ?? '').trimEnd().split('\n');
      fake.prFiles[7] = [
        {
          filename: 'src/ui.jsx',
          patch: [
            `@@ -${String(lines.length - 1)},2 +${String(lines.length - 1)} @@`,
            ` ${lines.at(-2) ?? ''}`,
            `-${lines.at(-1) ?? ''}`,
          ].join('\n'),
        },
      ];
    });

    it('puts the inline comment on the removed line of the entry file, not on the config that is not in the diff', async () => {
      const result = await review(mfeHost(['Button', 'Card']), [2, 2]);

      expect(result).toEqual({
        status: 'succeeded',
        verdict: 'breaks-now',
        repoReview: 'skipped',
        delta: expect.objectContaining({ addedUses: [] }) as unknown,
        conflictsWith: [],
        dependsOn: [],
        rerun: [],
      });
      expect(fake.reviewComments).toHaveLength(1);
      expect(fake.reviewComments[0]).toMatchObject({
        path: 'src/ui.jsx',
        side: 'LEFT',
        appId: APP_ID,
      });
      expect(fake.reviewComments[0]?.body).toContain('formatPrice');
      expect(fake.comments[0]?.body).toContain('src/App.jsx');
    });
  });

  it('keeps a finding outside the diff in the summary and places no inline comment', async () => {
    fake.prFiles[7] = [{ filename: 'README.md', patch: '@@ -1 +1 @@\n-a\n+b' }];
    const result = await review(mfeHost(['Button']));

    expect(result.status).toBe('succeeded');
    expect(fake.reviewComments).toEqual([]);
    expect(fake.comments[0]?.body).toContain('src/App.jsx');
  });
});
