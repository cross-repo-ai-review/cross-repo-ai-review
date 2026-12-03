import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { ScanKey } from '../../src/jobs/scan-jobs.js';
import { ReviewRuns, type ReviewKey } from '../../src/review/runs.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { saveGitHubWebhookSecret } from '../../src/secrets/github-webhook.js';
import { SecretStore } from '../../src/secrets/store.js';
import { createGitHubWebhookService } from '../../src/webhooks/github.js';
import { emptyDatabase } from '../helpers/mongo.js';

// Deliveries as GitHub sends them (test/fixtures/github-webhooks/): every field a real delivery
// carries, not only the ones the service reads, so a schema that is too strict fails here.
// Written from GitHub's documented payloads for `ping`, `push` and `pull_request`, with made-up
// names; they were not captured from a live delivery.
const SECRET = 'a-webhook-secret-of-at-least-32-characters';

const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/github-webhooks/${name}.json`, import.meta.url));
const delivery = (event: string, name: string) => {
  const body = fixture(name);
  return {
    event,
    delivery: `fx-${name}`,
    body,
    signature: `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
  };
};

describe('GitHub webhook deliveries as GitHub sends them', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let secrets: SecretStore;
  let scans: ScanKey[];
  let reviews: ReviewKey[];

  const handle = async (event: string, name: string) => {
    const service = createGitHubWebhookService({
      secrets,
      store: () => Promise.resolve(store),
      queue: {
        enqueue: (key) => {
          scans.push(key);
          return Promise.resolve({ accepted: true, job: {} as never });
        },
      },
      reviewRuns: new ReviewRuns(db),
      reviewQueue: {
        enqueue: (key) => {
          reviews.push(key);
          return Promise.resolve();
        },
      },
    });
    return service.handle(delivery(event, name));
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
    db = client.db('webhook-fixtures');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    await saveGitHubWebhookSecret(secrets, SECRET);
    scans = [];
    reviews = [];
    await store.registerRepo({
      repoId: 'host',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
      host: 'github',
    });
  });

  const HEAD = '3f1c2a9d4b7e8a60c5d1f2e3a4b5c6d7e8f90a1b';

  it('answers a ping', async () => {
    expect(await handle('ping', 'ping')).toEqual({ status: 'pong' });
  });

  it('scans the new head of the tracked branch', async () => {
    const r = await handle('push', 'push-tracked-branch');
    expect(r).toMatchObject({ status: 'queued' });
    expect(scans).toEqual([
      expect.objectContaining({ repoId: 'host', sha: '1d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6' }),
    ]);
  });

  it.each([
    ['push-other-branch', 'not a tracked branch'],
    ['push-branch-deleted', 'the branch was deleted'],
  ])('ignores the push %s', async (name, reason) => {
    expect(await handle('push', name)).toEqual({ status: 'ignored', reason });
    expect(scans).toEqual([]);
  });

  it.each([
    ['pull-request-opened', HEAD],
    ['pull-request-synchronize', '7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f'],
    ['pull-request-ready-for-review', HEAD],
  ])('claims a review of the head for %s', async (name, sha) => {
    expect(await handle('pull_request', name)).toMatchObject({
      status: 'claimed',
      runs: [{ repoId: 'host', pr: 7, headSha: sha, accepted: true }],
    });
    expect(reviews).toEqual([{ repo: 'host', pr: 7, headSha: sha }]);
  });

  it.each([
    ['pull-request-draft-opened', 'a draft PR'],
    ['pull-request-from-bot', 'a bot PR'],
    ['pull-request-edited-title', 'pull_request edited is not used'],
    ['pull-request-labeled', 'pull_request labeled is not used'],
    ['pull-request-edited-base', 'not a tracked branch'],
  ])('reviews nothing for %s', async (name, reason) => {
    expect(await handle('pull_request', name)).toEqual({ status: 'ignored', reason });
    expect(reviews).toEqual([]);
  });

  it.each(['pull-request-closed-merged', 'pull-request-closed-unmerged'])(
    'cancels the open review when the PR is closed (%s)',
    async (name) => {
      await handle('pull_request', 'pull-request-opened');
      expect(await handle('pull_request', name)).toMatchObject({ status: 'cancelled', runs: 1 });
    },
  );
});
