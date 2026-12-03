import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/brain/store.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { OverrideJob } from '../../src/review/override-queue.js';
import { ReviewRuns } from '../../src/review/runs.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { saveGitHubWebhookSecret } from '../../src/secrets/github-webhook.js';
import { SecretStore } from '../../src/secrets/store.js';
import { createGitHubWebhookService } from '../../src/webhooks/github.js';
import { emptyDatabase } from '../helpers/mongo.js';

// The override label arrives as a `pull_request` `labeled` or `unlabeled` delivery.
// The fixture is written from GitHub's documented payload, not captured from a live delivery.
const SECRET = 'a-webhook-secret-of-at-least-32-characters';
const HEAD = '3f1c2a9d4b7e8a60c5d1f2e3a4b5c6d7e8f90a1b';

type Body = Record<string, unknown> & {
  action: string;
  label?: { name: string };
  sender?: { login: string; type: string };
};
const labeled = (): Body =>
  JSON.parse(
    readFileSync(
      new URL('../fixtures/github-webhooks/pull-request-labeled.json', import.meta.url),
      'utf8',
    ),
  ) as Body;
const signed = (body: unknown, delivery = 'd-1') => {
  const raw = Buffer.from(JSON.stringify(body));
  return {
    event: 'pull_request',
    delivery,
    body: raw,
    signature: `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`,
  };
};

describe('the override label in a webhook delivery', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: BrainStore;
  let secrets: SecretStore;
  let jobs: OverrideJob[];
  let reviews: unknown[];
  let watching: Record<string, string | undefined>;
  let asked: string[];

  const service = (withQueue = true) =>
    createGitHubWebhookService({
      secrets,
      store: () => Promise.resolve(store),
      queue: { enqueue: () => Promise.resolve({ accepted: true, job: {} as never }) },
      reviewRuns: new ReviewRuns(db),
      reviewQueue: {
        enqueue: (key) => {
          reviews.push(key);
          return Promise.resolve();
        },
      },
      ...(withQueue && {
        overrideQueue: {
          enqueue: (job: OverrideJob) => {
            jobs.push(job);
            return Promise.resolve();
          },
        },
        overrideLabelOf: (repoId: string) => {
          asked.push(repoId);
          return Promise.resolve(watching[repoId]);
        },
      }),
    });

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('webhook-override');
    await emptyDatabase(db);
    store = await BrainStore.open(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    await saveGitHubWebhookSecret(secrets, SECRET);
    jobs = [];
    reviews = [];
    asked = [];
    watching = { host: 'cross-repo-ack' };
    await store.registerRepo({
      repoId: 'host',
      gitUrl: 'https://github.com/acme/host.git',
      trackedBranch: 'main',
      host: 'github',
    });
  });

  it('queues who added the label, at which head, from the signed delivery, and answers at once', async () => {
    const result = await service().handle(signed(labeled(), 'delivery-9'));
    expect(result).toEqual({ status: 'override', repos: ['host'] });
    expect(jobs).toEqual([
      {
        repo: 'host',
        pr: 7,
        headSha: HEAD,
        action: 'labeled',
        label: 'cross-repo-ack',
        login: 'dev-one',
        senderType: 'User',
        delivery: 'delivery-9',
      },
    ]);
    // Reviewing is not touched: the label only decides what an existing review does.
    expect(reviews).toEqual([]);
  });

  it('queues the removal of the label too', async () => {
    await service().handle(signed({ ...labeled(), action: 'unlabeled' }));
    expect(jobs).toMatchObject([
      { action: 'unlabeled', label: 'cross-repo-ack', login: 'dev-one' },
    ]);
  });

  it('matches the label whatever its case, as GitHub does', async () => {
    watching.host = 'Cross-Repo-Ack';
    expect((await service().handle(signed(labeled()))).status).toBe('override');
  });

  it.each([
    ['another label', () => ({ ...labeled(), label: { name: 'bug' } })],
    ['a repo that is not in blocking mode', () => labeled()],
  ])('queues nothing for %s', async (name, body) => {
    if (name.startsWith('a repo')) watching.host = undefined;
    const result = await service().handle(signed(body()));
    expect(result).toEqual({
      status: 'ignored',
      reason: 'not the override label of a blocking repo',
    });
    expect(jobs).toEqual([]);
  });

  it('queues nothing for a repo nobody registered, and does not ask what it watches for', async () => {
    const result = await service().handle(
      signed({ ...labeled(), repository: { full_name: 'acme/unknown' } }),
    );
    expect(result.status).toBe('ignored');
    expect(jobs).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('passes on a delivery that does not say who did it, for the worker to refuse', async () => {
    const body = labeled();
    delete body.sender;
    await service().handle(signed(body));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).not.toHaveProperty('login');
  });

  it('passes on a bot as a bot, and trusts nothing about what it may do', async () => {
    const body = labeled();
    body.sender = { login: 'some-app[bot]', type: 'Bot' };
    await service().handle(signed(body));
    expect(jobs[0]).toMatchObject({ login: 'some-app[bot]', senderType: 'Bot' });
  });

  it('refuses a delivery that is not signed by the secret, and queues nothing', async () => {
    const delivery = signed(labeled());
    await expect(
      service().handle({ ...delivery, signature: `sha256=${'0'.repeat(64)}` }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/SIGNATURE/i) as string });
    expect(jobs).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('keeps ignoring a label when no override queue is set up, as before', async () => {
    expect(await service(false).handle(signed(labeled()))).toEqual({
      status: 'ignored',
      reason: 'pull_request labeled is not used',
    });
  });

  it('refuses a label that is too long to be one, without queueing it', async () => {
    const body = labeled();
    body.label = { name: 'x'.repeat(101) };
    await expect(service().handle(signed(body))).rejects.toMatchObject({
      code: 'WEBHOOK_PAYLOAD_INVALID',
    });
    expect(jobs).toEqual([]);
  });
});
