import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashOf, SessionStore } from '../../src/auth/sessions.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { emptyDatabase } from '../helpers/mongo.js';

const MIN = 60_000;
const IDLE = 60 * MIN;
const MAX = 8 * 60 * MIN;
const ALICE = { sub: 'u-1', username: 'alice@acme.com', email: 'alice@acme.com', name: 'Alice' };

describe('sessions', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let clock: number;
  let store: SessionStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('sessions');
    await emptyDatabase(db);
    await runMigrations(db);
    clock = Date.parse('2026-11-01T10:00:00Z');
    store = new SessionStore(db, { idleMs: IDLE, maxMs: MAX, now: () => new Date(clock) });
  });

  const advance = (ms: number) => {
    clock += ms;
  };

  it('starts a session whose id is random and whose token is different each time', async () => {
    const a = await store.create(ALICE, 'admin');
    const b = await store.create(ALICE, 'admin');
    expect(a.sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.session.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.session.csrfToken).not.toBe(b.session.csrfToken);
    expect(a.session.csrfToken).not.toBe(a.sessionId);
    expect(a.session).toMatchObject({ ...ALICE, role: 'admin' });
  });

  it('keeps only a hash of the id, so the database cannot be used to sign in', async () => {
    const { sessionId } = await store.create(ALICE, 'viewer');
    const doc = await db.collection('sessions').findOne({});
    expect(doc?.tokenHash).toBe(hashOf(sessionId));
    expect(JSON.stringify(doc)).not.toContain(sessionId);
  });

  it('finds the session by its id and says who is behind it', async () => {
    const { sessionId, session } = await store.create(ALICE, 'viewer');
    expect(await store.get(sessionId)).toEqual(session);
  });

  it('does not know an id it did not issue, or one that is not shaped like ours', async () => {
    await store.create(ALICE, 'admin');
    for (const id of [
      undefined,
      '',
      'x'.repeat(43),
      'x'.repeat(42),
      'x'.repeat(44),
      `${'x'.repeat(42)}!`,
      '{"$gt":""}',
    ])
      expect(await store.get(id), String(id)).toBeUndefined();
  });

  describe('lasts', () => {
    it('an hour after the last request, and not a moment more', async () => {
      const { sessionId } = await store.create(ALICE, 'admin');
      advance(IDLE - 1);
      expect(await store.get(sessionId)).toBeDefined();
    });

    it('so it has ended an hour after the last request', async () => {
      const { sessionId } = await store.create(ALICE, 'admin');
      advance(IDLE);
      expect(await store.get(sessionId)).toBeUndefined();
    });

    it('longer while the person keeps using it', async () => {
      const { sessionId } = await store.create(ALICE, 'admin');
      for (let i = 0; i < 6; i += 1) {
        advance(50 * MIN);
        expect(await store.get(sessionId), `after ${String(i + 1)} steps`).toBeDefined();
      }
    });

    it('but never past eight hours from sign-in', async () => {
      const { sessionId } = await store.create(ALICE, 'admin');
      for (let i = 0; i < 9; i += 1) {
        advance(50 * MIN);
        await store.get(sessionId);
      }
      advance(50 * MIN); // 8h20m after sign-in
      expect(await store.get(sessionId)).toBeUndefined();
    });

    it('and the sliding end is cut to the maximum, not beyond it', async () => {
      const { sessionId } = await store.create(ALICE, 'admin');
      for (let i = 0; i < 9; i += 1) {
        advance(50 * MIN);
        await store.get(sessionId);
      }
      // 7h30m in and still active: an hour from now would be 8h30m, but the session ends at 8h.
      const near = await store.get(sessionId);
      expect(near?.expiresAt.getTime()).toBe(Date.parse('2026-11-01T10:00:00Z') + MAX);
    });

    it('is not extended by a request within a minute of the last, which writes nothing', async () => {
      const { sessionId } = await store.create(ALICE, 'admin');
      advance(59_000);
      await store.get(sessionId);
      const doc = await db.collection('sessions').findOne({});
      expect(doc?.lastSeenAt).toEqual(new Date('2026-11-01T10:00:00Z'));
      advance(2_000);
      await store.get(sessionId);
      expect((await db.collection('sessions').findOne({}))?.lastSeenAt).toEqual(new Date(clock));
    });
  });

  it('does not reach the database for an id that cannot be one of ours', async () => {
    const stub = {
      collection: () => {
        throw new Error('the database was asked');
      },
    } as unknown as Db;
    const guarded = new SessionStore(stub, { idleMs: IDLE, maxMs: MAX });
    for (const id of ['', 'short', 'x'.repeat(44), '{"$gt":""}', `${'x'.repeat(42)}$`])
      expect(await guarded.get(id), id).toBeUndefined();
    expect(await guarded.destroy('nonsense')).toBe(false);
    // An id of the right shape does reach it, which is what the stub is there to show.
    await expect(guarded.get('x'.repeat(43))).rejects.toThrow('the database was asked');
  });

  describe('limits that are read again at each use', () => {
    const live = (idle: () => number, max: () => number) =>
      new SessionStore(db, { idleMs: idle, maxMs: max, now: () => new Date(clock) });

    it('apply a shorter idle time to the next request, without a restart', async () => {
      let idle = IDLE;
      const store2 = live(
        () => idle,
        () => MAX,
      );
      const { sessionId } = await store2.create(ALICE, 'admin');
      idle = 5 * MIN;
      advance(10 * MIN);
      // The request after the change renews the session for the new, shorter idle time.
      expect(await store2.get(sessionId)).toBeDefined();
      advance(6 * MIN);
      expect(await store2.get(sessionId)).toBeUndefined();
    });

    it('apply a longer idle time to the next request too', async () => {
      let idle = 5 * MIN;
      const store2 = live(
        () => idle,
        () => MAX,
      );
      const { sessionId } = await store2.create(ALICE, 'admin');
      idle = 60 * MIN;
      advance(4 * MIN);
      expect(await store2.get(sessionId)).toBeDefined();
      advance(30 * MIN);
      expect(await store2.get(sessionId)).toBeDefined();
    });

    it('end an older session at once when the longest login is made shorter', async () => {
      let max = MAX;
      const store2 = live(
        () => IDLE,
        () => max,
      );
      const { sessionId } = await store2.create(ALICE, 'admin');
      advance(30 * MIN);
      expect(await store2.get(sessionId)).toBeDefined();
      max = 20 * MIN;
      expect(await store2.get(sessionId)).toBeUndefined();
    });

    it('give a session created after a change the new longest login', async () => {
      let max = 40 * MIN;
      const store2 = live(
        () => 24 * 60 * MIN,
        () => max,
      );
      max = 90 * MIN;
      const { sessionId } = await store2.create(ALICE, 'admin');
      advance(60 * MIN);
      expect(await store2.get(sessionId)).toBeDefined();
      advance(40 * MIN);
      expect(await store2.get(sessionId)).toBeUndefined();
    });
  });

  it('applies a shorter maximum to sessions that were started under a longer one', async () => {
    const { sessionId } = await store.create(ALICE, 'admin');
    advance(30 * MIN);
    await store.get(sessionId); // slides the stored end to 11:30
    const stricter = new SessionStore(db, {
      idleMs: IDLE,
      maxMs: 60 * MIN,
      now: () => new Date(clock),
    });
    advance(31 * MIN); // 61 minutes after sign-in; the stored end is still ahead
    expect(await stricter.get(sessionId)).toBeUndefined();
    expect(await store.get(sessionId)).toBeDefined();
  });

  it('ends a session on request, once', async () => {
    const { sessionId } = await store.create(ALICE, 'admin');
    expect(await store.destroy(sessionId)).toBe(true);
    expect(await store.get(sessionId)).toBeUndefined();
    expect(await store.destroy(sessionId)).toBe(false);
    expect(await store.destroy('nonsense')).toBe(false);
  });

  it('leaves other sessions alone when one ends', async () => {
    const a = await store.create(ALICE, 'admin');
    const b = await store.create({ sub: 'u-2', username: 'bob@acme.com' }, 'viewer');
    await store.destroy(a.sessionId);
    expect((await store.get(b.sessionId))?.sub).toBe('u-2');
  });

  it("ends every session of one person, or all but one, and no one else's", async () => {
    const first = await store.create(ALICE, 'admin');
    const second = await store.create(ALICE, 'admin');
    const third = await store.create(ALICE, 'admin');
    const other = await store.create({ sub: 'u-2', username: 'bob@acme.com' }, 'viewer');
    expect(await store.destroyForUser('u-1', second.sessionId)).toBe(2);
    expect(await store.get(first.sessionId)).toBeUndefined();
    expect(await store.get(third.sessionId)).toBeUndefined();
    expect(await store.get(second.sessionId)).toBeDefined();
    expect(await store.destroyForUser('u-1')).toBe(1);
    expect(await store.get(second.sessionId)).toBeUndefined();
    expect(await store.get(other.sessionId)).toBeDefined();
    expect(await store.destroyForUser('nobody')).toBe(0);
  });

  it("keeps all of a person's sessions when the one to spare is not a valid id", async () => {
    const only = await store.create(ALICE, 'admin');
    expect(await store.destroyForUser('u-1', 'nonsense')).toBe(1);
    expect(await store.get(only.sessionId)).toBeUndefined();
  });

  it('has the indexes that find sessions by hash and expire them', async () => {
    const indexes = await db.collection('sessions').indexes();
    expect(indexes.find((i) => i.key.tokenHash === 1)?.unique).toBe(true);
    expect(indexes.find((i) => i.key.expiresAt === 1)?.expireAfterSeconds).toBe(0);
    expect(indexes.find((i) => i.key.sub === 1)).toBeDefined();
  });
});
