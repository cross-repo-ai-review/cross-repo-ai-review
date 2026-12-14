import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { emptyDatabase } from '../helpers/mongo.js';

// Migration 0015: what the OpenID Connect design left behind goes away.
// A test that repeats its work several times gets more time than the 10 seconds every test gets.
const LOOPED_TEST_TIMEOUT = 60_000;

describe('migration to local accounts', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('local-accounts-migration');
    await db.dropDatabase();
  });

  const collections = async () =>
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);

  /** A database as the OpenID Connect version left it. */
  const legacy = async () => {
    await runMigrations(db);
    await db.createCollection('auth_requests');
    await db.createCollection('access_grants');
    await db.collection('access_grants').insertOne({ kind: 'auditor', email: 'dir@acme.com' });
    await db.collection('auth_requests').insertOne({ stateHash: 'x' });
    await db
      .collection('sessions')
      .createIndex({ emailKey: 1, role: 1 }, { name: 'emailKey_1_role_1' }, {});
    await db.collection('sessions').insertMany([
      { tokenHash: 'a'.repeat(64), sub: 'idp-user-1', email: 'alice@acme.com', role: 'admin' },
      { tokenHash: 'b'.repeat(64), sub: 'idp-user-2', role: 'viewer' },
    ]);
    await db.collection('secrets').insertMany([
      { name: 'oidc-client', ciphertext: 'x' },
      { name: 'github-webhook', ciphertext: 'y' },
    ]);
  };

  it('creates the users and attempts collections with their indexes', async () => {
    await runMigrations(db);
    const users = await db.collection('users').indexes();
    expect(users.find((i) => i.key.username === 1)?.unique).toBe(true);
    const attempts = await db.collection('auth_attempts').indexes();
    expect(attempts.find((i) => i.key.kind === 1 && i.key.key === 1)?.unique).toBe(true);
    expect(attempts.find((i) => i.key.expiresAt === 1)?.expireAfterSeconds).toBe(0);
  });

  it('removes the sign-in requests and the auditor grants of the old design', async () => {
    await legacy();
    await runMigrations(db);
    const names = await collections();
    expect(names).not.toContain('auth_requests');
    expect(names).not.toContain('access_grants');
  });

  it('ends the sessions of identities that are not local accounts', async () => {
    await legacy();
    await db.collection('sessions').insertOne({
      tokenHash: 'c'.repeat(64),
      sub: '65f000000000000000000001',
      username: 'alice@acme.com',
      role: 'admin',
    });
    await runMigrations(db);
    const left = await db.collection('sessions').find().toArray();
    expect(left.map((s) => String(s['username']))).toEqual(['alice@acme.com']);
  });

  it('drops the identity provider client secret and nothing else from the secret store', async () => {
    await legacy();
    await runMigrations(db);
    const names = (await db.collection('secrets').find().toArray()).map((s) => String(s['name']));
    expect(names).toEqual(['github-webhook']);
  });

  it('drops the index that found sessions by address, and adds one by person', async () => {
    await legacy();
    await runMigrations(db);
    const indexes = await db.collection('sessions').indexes();
    expect(indexes.some((i) => i.name === 'emailKey_1_role_1')).toBe(false);
    expect(indexes.some((i) => i.key.sub === 1)).toBe(true);
  });

  it('leaves accounts alone when it runs again', async () => {
    await runMigrations(db);
    await db.collection('users').insertOne({ username: 'admin' });
    await runMigrations(db);
    await runMigrations(db);
    expect(await db.collection('users').countDocuments()).toBe(1);
  });

  it(
    'survives the hub and the worker running it at the same moment on an old database',
    async () => {
      // Both processes start together and both see the old index and the old collections.
      for (let round = 0; round < 5; round += 1) {
        await db.dropDatabase();
        await legacy();
        await expect(
          Promise.all([runMigrations(db), runMigrations(db), runMigrations(db)]),
        ).resolves.toBeDefined();
        const names = await collections();
        expect(names).not.toContain('access_grants');
        expect(names).not.toContain('auth_requests');
        const indexes = await db.collection('sessions').indexes();
        expect(indexes.some((i) => i.name === 'emailKey_1_role_1')).toBe(false);
      }
      // Five rounds of a dropped database and three runs at once: slow when the machine is busy.
    },
    LOOPED_TEST_TIMEOUT,
  );

  it('works on an empty database', async () => {
    await emptyDatabase(db);
    await expect(runMigrations(db)).resolves.toBeUndefined();
  });
});
