import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { generateKey, keyRingFrom, type KeyRing } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const ringOf = (current: string, ...previous: string[]): KeyRing => {
  const ring = keyRingFrom({ encryptionKey: current, previousKeys: previous });
  if (ring === undefined) throw new Error('no ring');
  return ring;
};
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nTOP-SECRET-MATERIAL\n-----END RSA PRIVATE KEY-----\n';

describe('secret store', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let keyA: string;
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
    db = client.db('secrets');
    await emptyDatabase(db);
    keyA = generateKey();
    store = await SecretStore.open(db, ringOf(keyA));
  });

  const raw = (name: string) => db.collection(COLLECTIONS.secrets).findOne({ name });
  const count = () => db.collection(COLLECTIONS.secrets).countDocuments();

  it('creates its unique key on the name', async () => {
    const indexes = await db.collection(COLLECTIONS.secrets).indexes();
    expect(indexes.filter((i) => i.unique === true).map((i) => i.key)).toContainEqual({ name: 1 });
  });

  it('keeps a secret and gives it back', async () => {
    const info = await store.put('github-app', PEM, {
      metadata: { appId: 42, fingerprint: 'SHA256:abc' },
      actor: 'alice',
    });
    expect(info).toMatchObject({
      name: 'github-app',
      version: 1,
      metadata: { appId: 42, fingerprint: 'SHA256:abc' },
      updatedBy: 'alice',
      encryptedWithCurrentKey: true,
    });
    expect(await store.get('github-app')).toBe(PEM);
  });

  it('stores nothing readable: the value is not in the database, in any field', async () => {
    await store.put('github-app', PEM, { metadata: { appId: 42 } });
    const doc = await raw('github-app');
    const everything = JSON.stringify(doc);
    expect(everything).not.toContain('TOP-SECRET-MATERIAL');
    expect(everything).not.toContain('PRIVATE KEY');
    expect(everything).not.toContain(keyA);
    expect(Object.keys(doc ?? {}).sort()).toEqual(
      [
        '_id',
        'schemaVersion',
        'name',
        'version',
        'keyId',
        'nonce',
        'ciphertext',
        'tag',
        'metadata',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
  });

  it('replaces a secret, counting versions and keeping when it was created', async () => {
    let tick = 0;
    const clock = await SecretStore.open(db, ringOf(keyA), {
      now: () => new Date(Date.UTC(2026, 9, 31, 10, tick++)),
    });
    const first = await clock.put('github-app', 'one', { metadata: { appId: 1 } });
    const second = await clock.put('github-app', 'two', { metadata: { appId: 2 } });
    expect(second).toMatchObject({ version: 2, metadata: { appId: 2 } });
    expect(second.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
    expect(await clock.get('github-app')).toBe('two');
    expect((await raw('github-app'))?.createdAt).toEqual(first.updatedAt);
    expect(await count()).toBe(1);
  });

  it('keeps one secret however many first writes race', async () => {
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => store.put('github-app', `value-${String(i)}`)),
    );
    expect(await count()).toBe(1);
    expect((await store.info('github-app'))?.version).toBe(6);
    expect(await store.get('github-app')).toMatch(/^value-\d$/);
  });

  describe('without an encryption key', () => {
    it('shows what is stored but cannot save or read a value', async () => {
      await store.put('github-app', PEM, { metadata: { appId: 7 } });
      const blind = await SecretStore.open(db, undefined);
      expect(await blind.info('github-app')).toMatchObject({
        metadata: { appId: 7 },
        encryptedWithCurrentKey: false,
      });
      expect(await blind.list()).toHaveLength(1);
      await expect(blind.get('github-app')).rejects.toMatchObject({ code: 'SECRETS_KEY_MISSING' });
      await expect(blind.put('x', 'y')).rejects.toMatchObject({ code: 'SECRETS_KEY_MISSING' });
      await expect(blind.rotate()).rejects.toMatchObject({ code: 'SECRETS_KEY_MISSING' });
    });
  });

  it('says so when a secret is not stored', async () => {
    await expect(store.get('github-app')).rejects.toMatchObject({
      code: 'SECRET_NOT_FOUND',
      status: 404,
    });
    expect(await store.info('github-app')).toBeUndefined();
    expect(await store.remove('github-app')).toBe(false);
  });

  it.each(['', 'Bad Name', '../etc', 'a/b', '1abc', 'x'.repeat(65)])(
    'refuses the secret name %j',
    async (name) => {
      await expect(store.put(name, 'v')).rejects.toThrow();
      expect(await count()).toBe(0);
    },
  );

  describe('refuses to open', () => {
    it('with a different key', async () => {
      await store.put('github-app', PEM);
      const other = await SecretStore.open(db, ringOf(generateKey()));
      await expect(other.get('github-app')).rejects.toMatchObject({
        code: 'SECRET_DECRYPT_FAILED',
      });
    });

    it('one that was altered in the database', async () => {
      await store.put('github-app', PEM);
      const doc = await raw('github-app');
      const bytes = Buffer.from(String(doc?.ciphertext), 'base64');
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      await db
        .collection(COLLECTIONS.secrets)
        .updateOne({ name: 'github-app' }, { $set: { ciphertext: bytes.toString('base64') } });
      await expect(store.get('github-app')).rejects.toMatchObject({
        code: 'SECRET_DECRYPT_FAILED',
      });
    });

    it('one that was copied over another secret', async () => {
      await store.put('github-app', PEM);
      await store.put('model-key', 'other');
      const a = await raw('github-app');
      await db.collection(COLLECTIONS.secrets).updateOne(
        { name: 'model-key' },
        {
          $set: { nonce: a?.nonce, ciphertext: a?.ciphertext, tag: a?.tag, keyId: a?.keyId },
        },
      );
      await expect(store.get('model-key')).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });
      expect(await store.get('github-app')).toBe(PEM);
    });
  });

  it('lists secrets by name, without values', async () => {
    await store.put('model-key', 'v1');
    await store.put('github-app', PEM, { metadata: { appId: 1 } });
    const list = await store.list();
    expect(list.map((s) => s.name)).toEqual(['github-app', 'model-key']);
    expect(JSON.stringify(list)).not.toContain('TOP-SECRET');
  });

  it('removes a secret', async () => {
    await store.put('github-app', PEM);
    expect(await store.remove('github-app')).toBe(true);
    expect(await store.info('github-app')).toBeUndefined();
  });

  describe('rotating the key', () => {
    it('keeps old secrets readable while the old key is configured, then moves them to the new one', async () => {
      await store.put('github-app', PEM, { metadata: { appId: 9 } });
      await store.put('model-key', 'sk-123');
      const keyB = generateKey();
      const rotating = await SecretStore.open(db, ringOf(keyB, keyA));

      expect(await rotating.get('github-app')).toBe(PEM);
      expect((await rotating.info('github-app'))?.encryptedWithCurrentKey).toBe(false);

      const before = await raw('github-app');
      expect(await rotating.rotate()).toEqual({ rotated: 2, failed: [] });
      const after = await raw('github-app');
      expect(after?.keyId).not.toBe(before?.keyId);
      expect(after?.version).toBe(before?.version);
      expect(after?.updatedAt).toEqual(before?.updatedAt);
      expect((await rotating.info('github-app'))?.encryptedWithCurrentKey).toBe(true);

      // The old key can now be dropped.
      const dropped = await SecretStore.open(db, ringOf(keyB));
      expect(await dropped.get('github-app')).toBe(PEM);
      expect(await dropped.get('model-key')).toBe('sk-123');
      // And nothing is left to do.
      expect(await dropped.rotate()).toEqual({ rotated: 0, failed: [] });
    });

    it('names the secrets that no configured key opens', async () => {
      await store.put('github-app', PEM);
      const lost = await SecretStore.open(db, ringOf(generateKey()));
      expect(await lost.rotate()).toEqual({ rotated: 0, failed: ['github-app'] });
    });

    it('does not undo a secret that was replaced while it ran', async () => {
      await store.put('github-app', 'old value');
      const keyB = generateKey();
      let replaced = false;
      const rotating = await SecretStore.open(db, ringOf(keyB, keyA), {
        beforeRotateWrite: async () => {
          if (replaced) return;
          replaced = true;
          // An admin saves a new value (under the old key) between the read and the write.
          await store.put('github-app', 'new value');
        },
      });

      expect((await rotating.rotate()).rotated).toBe(0);
      expect(await rotating.get('github-app')).toBe('new value');
      // A second pass then moves the new value over.
      expect((await rotating.rotate()).rotated).toBe(1);
      expect(await rotating.get('github-app')).toBe('new value');
    });
  });
});
