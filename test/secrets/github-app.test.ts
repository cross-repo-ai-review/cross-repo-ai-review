import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTIONS } from '../../src/db/collections.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import {
  describeGitHubApp,
  inspectPrivateKey,
  loadGitHubApp,
  saveGitHubApp,
} from '../../src/secrets/github-app.js';
import { SecretStore } from '../../src/secrets/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const pem = (key: KeyObject, options: object = { type: 'pkcs1', format: 'pem' }): string =>
  key.export(options as never) as string;
const rsa = (bits = 2048) => generateKeyPairSync('rsa', { modulusLength: bits });

describe('GitHub App credentials', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: SecretStore;
  let privateKey: string;
  let publicKey: KeyObject;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
    const pair = rsa();
    privateKey = pem(pair.privateKey);
    publicKey = pair.publicKey;
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('gh-app');
    await emptyDatabase(db);
    store = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
  });

  it('stores the key encrypted, and the app id and fingerprint where they can be shown', async () => {
    const info = await saveGitHubApp(store, { appId: 123456, privateKey }, 'alice');
    const expected = `SHA256:${createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64')}`;
    expect(info).toMatchObject({ appId: 123456, fingerprint: expected, updatedBy: 'alice' });
    expect(await describeGitHubApp(store)).toMatchObject({ appId: 123456, fingerprint: expected });

    const doc = JSON.stringify(await db.collection(COLLECTIONS.secrets).findOne({}));
    expect(doc).not.toContain('PRIVATE KEY');
    expect(doc).not.toContain(privateKey.split('\n')[1] ?? 'unreachable');
    expect(doc).toContain('123456');
  });

  it('gives the credentials back to the code that signs with them', async () => {
    await saveGitHubApp(store, { appId: 7, privateKey });
    expect(await loadGitHubApp(store)).toEqual({ appId: 7, privateKey });
  });

  it('replaces the key, and the fingerprint follows', async () => {
    const first = await saveGitHubApp(store, { appId: 7, privateKey });
    const second = await saveGitHubApp(store, { appId: 7, privateKey: pem(rsa().privateKey) });
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect((await store.info('github-app'))?.version).toBe(2);
  });

  it('reports no App when none is stored', async () => {
    expect(await loadGitHubApp(store)).toBeUndefined();
    expect(await describeGitHubApp(store)).toBeUndefined();
  });

  it('fails, rather than reporting no App, when one is stored and cannot be opened', async () => {
    await saveGitHubApp(store, { appId: 7, privateKey });
    const noKey = await SecretStore.open(db, undefined);
    await expect(loadGitHubApp(noKey)).rejects.toMatchObject({ code: 'SECRETS_KEY_MISSING' });
    const wrongKey = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    await expect(loadGitHubApp(wrongKey)).rejects.toMatchObject({ code: 'SECRET_DECRYPT_FAILED' });
  });

  describe('refuses, saving nothing and never repeating the key, for', () => {
    const encrypted = () =>
      pem(rsa().privateKey, {
        type: 'pkcs8',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase: 'hunter2',
      });
    it.each([
      ['text that is not a key', () => 'definitely not a pem'],
      ['an empty file', () => ''],
      ['a public key', () => pem(rsa().publicKey, { type: 'spki', format: 'pem' })],
      ['a passphrase-protected key', encrypted],
      ['a key that is too small', () => pem(rsa(1024).privateKey)],
      [
        'a key of another kind',
        () =>
          pem(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, {
            type: 'pkcs8',
            format: 'pem',
          }),
      ],
    ])('%s', async (_name, make) => {
      const bad = make();
      let message = '';
      try {
        await saveGitHubApp(store, { appId: 1, privateKey: bad });
      } catch (error) {
        message = (error as Error).message;
        expect(error).toMatchObject({ code: 'VALIDATION_FAILED' });
      }
      expect(message).toContain('privateKey');
      for (const line of bad.split('\n').filter((l) => l.length > 20 && !l.startsWith('-----')))
        expect(message).not.toContain(line);
      expect(await store.list()).toHaveLength(0);
    });

    it.each([0, -1, 1.5, Number.NaN])('an app id of %s', async (appId) => {
      await expect(saveGitHubApp(store, { appId, privateKey })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect(await store.list()).toHaveLength(0);
    });
  });

  it('inspects a key without storing it', () => {
    expect(inspectPrivateKey(privateKey).fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}=$/);
  });
});
