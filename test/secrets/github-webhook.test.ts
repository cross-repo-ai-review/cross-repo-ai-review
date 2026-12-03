import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import {
  describeGitHubWebhookSecret,
  GITHUB_WEBHOOK_SECRET,
  loadGitHubWebhookSecret,
  saveGitHubWebhookSecret,
} from '../../src/secrets/github-webhook.js';
import { SecretStore } from '../../src/secrets/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const SECRET = 'a-webhook-secret-of-at-least-32-characters';

describe('GitHub webhook secret', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: SecretStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('gh-webhook');
    await emptyDatabase(db);
    store = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
  });

  it('is stored encrypted, and only its length can be shown', async () => {
    const info = await saveGitHubWebhookSecret(store, SECRET, 'alice');
    expect(info).toMatchObject({ length: SECRET.length, updatedBy: 'alice' });
    expect(await describeGitHubWebhookSecret(store)).toMatchObject({ length: SECRET.length });
    expect(JSON.stringify(await db.collection(COLLECTIONS.secrets).findOne({}))).not.toContain(
      SECRET.slice(2, 20),
    );
    expect(await loadGitHubWebhookSecret(store)).toBe(SECRET);
  });

  it('drops the newline a file or paste adds, which would make every signature fail', async () => {
    await saveGitHubWebhookSecret(store, `  ${SECRET}\r\n`);
    expect(await loadGitHubWebhookSecret(store)).toBe(SECRET);
  });

  it('refuses a short secret, without repeating it', async () => {
    const short = 'x'.repeat(31);
    const error = await saveGitHubWebhookSecret(store, short).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((error as Error).message).not.toContain(short);
    expect(await store.info(GITHUB_WEBHOOK_SECRET)).toBeUndefined();
    await expect(saveGitHubWebhookSecret(store, 'x'.repeat(32))).resolves.toBeDefined();
    await expect(saveGitHubWebhookSecret(store, 'x'.repeat(513))).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(saveGitHubWebhookSecret(store, 'x'.repeat(512))).resolves.toBeDefined();
  });

  it('is undefined when none was set up, and an error when one cannot be opened', async () => {
    expect(await loadGitHubWebhookSecret(store)).toBeUndefined();
    expect(await describeGitHubWebhookSecret(store)).toBeUndefined();
    await saveGitHubWebhookSecret(store, SECRET);
    const other = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    await expect(loadGitHubWebhookSecret(other)).rejects.toMatchObject({
      code: 'SECRET_DECRYPT_FAILED',
    });
  });

  it('is replaced by a new one', async () => {
    await saveGitHubWebhookSecret(store, SECRET);
    await saveGitHubWebhookSecret(store, `${SECRET}-new`);
    expect(await loadGitHubWebhookSecret(store)).toBe(`${SECRET}-new`);
  });
});
