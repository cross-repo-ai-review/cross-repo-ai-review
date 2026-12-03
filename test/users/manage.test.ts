import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { UserStore } from '../../src/users/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const at = new Date('2026-11-10T10:00:00Z');
const later = new Date('2026-11-13T10:00:00Z');

describe('managing user accounts', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: UserStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('users-manage');
    await emptyDatabase(db);
    await runMigrations(db);
    store = new UserStore(db, { now: () => at });
  });

  const add = (email: string, role: 'admin' | 'auditor' | 'viewer' = 'viewer', name?: string) =>
    store.create({
      username: email,
      ...(name !== undefined && { name }),
      role,
      passwordHash: 'scrypt$1024$8$1$c2FsdA==$a2V5',
      tempPasswordExpiresAt: later,
      createdBy: 'user:admin',
    });

  describe('adding', () => {
    it('creates an enabled account that must choose a password, with the address as username and email', async () => {
      const user = await add('Alice@Acme.com', 'auditor', 'Alice');
      expect(user).toMatchObject({
        username: 'alice@acme.com',
        email: 'alice@acme.com',
        name: 'Alice',
        role: 'auditor',
        enabled: true,
        mustChangePassword: true,
        tempPasswordExpiresAt: later,
        createdBy: 'user:admin',
        createdAt: at,
      });
    });

    it('says no, not an error, when the address already has an account', async () => {
      await add('alice@acme.com');
      expect(await add('ALICE@acme.com')).toBeUndefined();
      expect(await store.count()).toBe(1);
    });

    it('creates one account when two admins add the same address together', async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => add('alice@acme.com')));
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
      expect(await store.count()).toBe(1);
    });
  });

  describe('listing', () => {
    beforeEach(async () => {
      for (const email of ['carol@acme.com', 'alice@acme.com', 'bob@acme.com', 'dave@acme.com'])
        await add(email);
    });

    it('lists by username', async () => {
      expect((await store.list({ limit: 10 })).map((u) => u.username)).toEqual([
        'alice@acme.com',
        'bob@acme.com',
        'carol@acme.com',
        'dave@acme.com',
      ]);
    });

    it('pages by position with no gap and no repeat', async () => {
      const first = await store.list({ limit: 2 });
      const second = await store.list({ limit: 2, offset: 2 });
      expect([...first, ...second].map((u) => u.username)).toEqual([
        'alice@acme.com',
        'bob@acme.com',
        'carol@acme.com',
        'dave@acme.com',
      ]);
      expect(await store.list({ limit: 2, offset: 4 })).toEqual([]);
    });

    it('sorts either way, with ties broken by username', async () => {
      const names = async (options: Parameters<typeof store.list>[0]) =>
        (await store.list(options)).map((u) => u.username.split('@')[0]);
      expect(await names({ limit: 10, order: 'desc' })).toEqual(['dave', 'carol', 'bob', 'alice']);
      // All four were added with the same role, so the order falls back to the username.
      expect(await names({ limit: 10, sort: 'role', order: 'desc' })).toEqual([
        'alice',
        'bob',
        'carol',
        'dave',
      ]);
    });

    it('sorts by whether the account is switched on', async () => {
      const bob = await store.findByUsername('bob@acme.com');
      await store.update(bob?.id ?? '', { enabled: false });
      const order = async (o: 'asc' | 'desc') =>
        (await store.list({ limit: 10, sort: 'status', order: o })).map(
          (u) => u.username.split('@')[0],
        );
      expect(await order('asc')).toEqual(['bob', 'alice', 'carol', 'dave']);
      expect(await order('desc')).toEqual(['alice', 'carol', 'dave', 'bob']);
    });

    it('finds by part of the address or the name, ignoring case', async () => {
      expect((await store.list({ limit: 10, q: 'CAR' })).map((u) => u.username)).toEqual([
        'carol@acme.com',
      ]);
      expect(await store.countMatching('acme')).toBe(4);
      expect(await store.countMatching('nobody')).toBe(0);
    });

    it('treats what was typed as text, never as a pattern', async () => {
      expect(await store.countMatching('.*')).toBe(0);
      expect(await store.countMatching('(')).toBe(0);
      expect(await store.countMatching('a|b')).toBe(0);
    });
  });

  describe('changing a role or switching an account off', () => {
    it('changes the role', async () => {
      const user = await add('alice@acme.com', 'viewer');
      const result = await store.update(user?.id ?? '', { role: 'auditor' });
      expect(result).toMatchObject({ user: { role: 'auditor', enabled: true } });
    });

    it('switches an account off and on', async () => {
      const user = await add('alice@acme.com');
      expect(await store.update(user?.id ?? '', { enabled: false })).toMatchObject({
        user: { enabled: false },
      });
      expect(await store.update(user?.id ?? '', { enabled: true })).toMatchObject({
        user: { enabled: true },
      });
    });

    it('knows nothing of an account that does not exist', async () => {
      expect(await store.update('0'.repeat(24), { role: 'admin' })).toBeUndefined();
    });

    it('changes nothing, and says so, when given nothing to change', async () => {
      const user = await add('alice@acme.com');
      expect(await store.update(user?.id ?? '', {})).toMatchObject({ user: { role: 'viewer' } });
    });

    describe('the last admin', () => {
      it('cannot be demoted', async () => {
        const admin = await add('root@acme.com', 'admin');
        expect(await store.update(admin?.id ?? '', { role: 'viewer' })).toEqual({
          lastAdmin: true,
        });
        expect((await store.findById(admin?.id ?? ''))?.role).toBe('admin');
      });

      it('cannot be switched off', async () => {
        const admin = await add('root@acme.com', 'admin');
        expect(await store.update(admin?.id ?? '', { enabled: false })).toEqual({
          lastAdmin: true,
        });
        expect((await store.findById(admin?.id ?? ''))?.enabled).toBe(true);
      });

      it('counts only enabled admins: the only enabled admin cannot go while a disabled one remains', async () => {
        const root = await add('root@acme.com', 'admin');
        const off = await add('off@acme.com', 'admin');
        await store.update(off?.id ?? '', { enabled: false });
        expect(await store.update(root?.id ?? '', { role: 'viewer' })).toEqual({ lastAdmin: true });
        expect((await store.findById(off?.id ?? ''))?.enabled).toBe(false);
      });

      it('may go when another enabled admin remains', async () => {
        const a = await add('a@acme.com', 'admin');
        await add('b@acme.com', 'admin');
        expect(await store.update(a?.id ?? '', { role: 'viewer' })).toMatchObject({
          user: { role: 'viewer' },
        });
      });

      it('is not stopped from becoming an admin again by the guard', async () => {
        const a = await add('a@acme.com', 'admin');
        await add('b@acme.com', 'admin');
        await store.update(a?.id ?? '', { role: 'viewer' });
        expect(await store.update(a?.id ?? '', { role: 'admin' })).toMatchObject({
          user: { role: 'admin' },
        });
      });

      it('never leaves the hub with no enabled admin when two admins demote each other together', async () => {
        for (let round = 0; round < 15; round += 1) {
          await emptyDatabase(db);
          const a = await add('a@acme.com', 'admin');
          const b = await add('b@acme.com', 'admin');
          await Promise.all([
            store.update(a?.id ?? '', { role: 'viewer' }),
            store.update(b?.id ?? '', { role: 'viewer' }),
          ]);
          expect(
            await db.collection('users').countDocuments({ role: 'admin', enabled: true }),
          ).toBeGreaterThanOrEqual(1);
        }
      });

      it('does not count a demotion of someone who is not an admin as a risk', async () => {
        const root = await add('root@acme.com', 'admin');
        const v = await add('v@acme.com', 'viewer');
        expect(await store.update(v?.id ?? '', { enabled: false })).toMatchObject({
          user: { enabled: false },
        });
        expect((await store.findById(root?.id ?? ''))?.enabled).toBe(true);
      });
    });
  });

  describe('a new temporary password', () => {
    it('is stored with its expiry, and the person must change it', async () => {
      const user = await add('alice@acme.com');
      await store.setChosenPassword(user?.id ?? '', 'scrypt$1024$8$1$c2FsdA==$Y2hvc2Vu');
      expect((await store.findById(user?.id ?? ''))?.mustChangePassword).toBe(false);
      await store.setTemporaryPassword(user?.id ?? '', 'scrypt$1024$8$1$c2FsdA==$dGVtcA==', later);
      expect(await store.findById(user?.id ?? '')).toMatchObject({
        mustChangePassword: true,
        tempPasswordExpiresAt: later,
        passwordHash: 'scrypt$1024$8$1$c2FsdA==$dGVtcA==',
      });
    });
  });
});
