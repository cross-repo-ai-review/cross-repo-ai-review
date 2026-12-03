import { ObjectId, type Db, type MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, type AuditSort, type AuditStart } from '../../src/audit/audit-log.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { emptyDatabase } from '../helpers/mongo.js';

const T0 = new Date('2026-11-01T10:00:00.000Z');
const entry = (over: Partial<AuditStart> = {}): AuditStart => ({
  actor: 'admin-token',
  action: 'repo.register',
  target: { type: 'repo', id: 'host' },
  requestId: 'req-1',
  ip: '10.0.0.1',
  ...over,
});

describe('audit log', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let clock: Date;
  let log: AuditLog;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('audit');
    await emptyDatabase(db);
    await runMigrations(db);
    clock = T0;
    log = new AuditLog(db, { now: () => clock });
  });

  const tick = (ms = 1_000) => {
    clock = new Date(clock.getTime() + ms);
  };

  it('writes an entry before the action, as started, with who, what, where and when', async () => {
    const id = await log.start(
      entry({ reason: 'onboarding', details: { after: { trackedBranch: 'main' } } }),
    );
    expect(ObjectId.isValid(id)).toBe(true);
    const { items } = await log.list({}, { limit: 10 });
    expect(items).toEqual([
      {
        id,
        schemaVersion: 1,
        actor: 'admin-token',
        action: 'repo.register',
        target: { type: 'repo', id: 'host' },
        reason: 'onboarding',
        outcome: 'started',
        requestId: 'req-1',
        ip: '10.0.0.1',
        details: { after: { trackedBranch: 'main' } },
        at: T0,
      },
    ]);
  });

  it('settles an entry once, to succeeded or failed', async () => {
    const ok = await log.start(entry());
    const bad = await log.start(entry({ action: 'scan.enqueue', requestId: 'req-2' }));
    tick();
    expect(await log.finish(ok, 'succeeded')).toBe(true);
    expect(await log.finish(bad, 'failed', 'GIT_URL_REJECTED')).toBe(true);
    const byId = Object.fromEntries(
      (await log.list({}, { limit: 10 })).items.map((e) => [e.id, e]),
    );
    expect(byId[ok]).toMatchObject({ outcome: 'succeeded', finishedAt: clock });
    expect(byId[ok]?.error).toBeUndefined();
    expect(byId[bad]).toMatchObject({
      outcome: 'failed',
      error: { code: 'GIT_URL_REJECTED' },
      finishedAt: clock,
    });

    // A settled entry never changes again.
    tick();
    expect(await log.finish(ok, 'failed', 'LATE')).toBe(false);
    expect(await log.finish(bad, 'succeeded')).toBe(false);
    const again = Object.fromEntries(
      (await log.list({}, { limit: 10 })).items.map((e) => [e.id, e]),
    );
    expect(again[ok]?.outcome).toBe('succeeded');
    expect(again[bad]?.outcome).toBe('failed');
  });

  it('refuses to settle an entry that does not exist or an id that is not one', async () => {
    expect(await log.finish(new ObjectId().toHexString(), 'succeeded')).toBe(false);
    expect(await log.finish('nonsense', 'succeeded')).toBe(false);
  });

  it('keeps only the code of an error, cut to a sane length', async () => {
    const id = await log.start(entry());
    await log.finish(id, 'failed', 'X'.repeat(500));
    expect((await log.list({}, { limit: 1 })).items[0]?.error?.code).toHaveLength(100);
  });

  it('refuses an entry that is malformed, before anything is written', async () => {
    const bad: Partial<AuditStart>[] = [
      { actor: '' },
      { action: 'Register Repo' },
      { action: 'register' },
      { action: 'repo.register'.padEnd(80, 'x') },
      { target: { type: '', id: 'x' } },
      { target: { type: 'repo', id: '' } },
      { requestId: '' },
      { reason: 'r'.repeat(1_001) },
    ];
    for (const over of bad) await expect(log.start(entry(over))).rejects.toThrow();
    expect((await log.list({}, { limit: 10 })).items).toEqual([]);
  });

  it('refuses details that are too large to be a summary', async () => {
    await expect(log.start(entry({ details: { blob: 'x'.repeat(20_000) } }))).rejects.toThrow(
      RangeError,
    );
    await expect(log.start(entry({ details: { blob: 'x'.repeat(15_000) } }))).resolves.toBeTruthy();
  });

  describe('listing', () => {
    async function fill() {
      const ids: string[] = [];
      const rows: [string, string, string][] = [
        ['admin-token', 'repo.register', 'host'],
        ['admin-token', 'scan.enqueue', 'host'],
        ['alice', 'repo.update', 'cart'],
        ['admin-token', 'repo.register', 'cart'],
        ['alice', 'scan.enqueue', 'cart'],
      ];
      for (const [actor, action, id] of rows) {
        tick();
        ids.push(
          await log.start(entry({ actor, action, target: { type: 'repo', id }, requestId: id })),
        );
      }
      return ids;
    }

    it('lists newest first', async () => {
      const ids = await fill();
      expect((await log.list({}, { limit: 10 })).items.map((e) => e.id)).toEqual(
        [...ids].reverse(),
      );
    });

    it('narrows by actor, action and target, alone or together', async () => {
      const ids = await fill();
      const find = async (filter: Parameters<AuditLog['list']>[0]) =>
        (await log.list(filter, { limit: 10 })).items.map((e) => e.id);
      expect(await find({ actor: 'alice' })).toEqual([ids[4], ids[2]]);
      expect(await find({ action: 'repo.register' })).toEqual([ids[3], ids[0]]);
      expect(await find({ targetId: 'host' })).toEqual([ids[1], ids[0]]);
      expect(await find({ actor: 'alice', targetId: 'cart', action: 'scan.enqueue' })).toEqual([
        ids[4],
      ]);
      expect(await find({ actor: 'nobody' })).toEqual([]);
    });

    it('pages without gaps or repeats, even for entries written in the same millisecond', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 7; i += 1)
        ids.push(await log.start(entry({ requestId: `same-${String(i)}` }))); // clock never moves
      const seen: string[] = [];
      for (let offset = 0; offset < 7; offset += 3)
        seen.push(...(await log.list({}, { limit: 3, offset })).items.map((e) => e.id));
      expect(seen).toEqual([...ids].reverse());
    });

    it('says how many match in all, whatever the page', async () => {
      await fill();
      expect((await log.list({}, { limit: 2 })).total).toBe(5);
      expect((await log.list({ actor: 'alice' }, { limit: 1, offset: 1 })).total).toBe(2);
      expect((await log.list({ actor: 'nobody' }, { limit: 1 })).total).toBe(0);
    });

    it('finds text in the person, the action or the target, ignoring case and patterns', async () => {
      const ids = await fill();
      const find = async (q: string) =>
        (await log.list({ q }, { limit: 10 })).items.map((e) => e.id);
      expect(await find('ALICE')).toEqual([ids[4], ids[2]]);
      expect(await find('register')).toEqual([ids[3], ids[0]]);
      expect(await find('cart')).toEqual([ids[4], ids[3], ids[2]]);
      expect(await find('.*')).toEqual([]);
    });

    it('sorts by time, person, action or outcome, in either direction, with a stable tie-break', async () => {
      const ids = await fill();
      const sorted = async (sort: AuditSort, order: 'asc' | 'desc') =>
        (await log.list({}, { limit: 10, sort, order })).items.map((e) => e.id);
      expect(await sorted('at', 'asc')).toEqual(ids);
      expect(await sorted('actor', 'asc')).toEqual([ids[0], ids[1], ids[3], ids[2], ids[4]]);
      expect(await sorted('actor', 'desc')).toEqual([ids[4], ids[2], ids[3], ids[1], ids[0]]);
      expect(await sorted('action', 'asc')).toEqual([ids[0], ids[3], ids[2], ids[1], ids[4]]);
      await log.finish(ids[1] ?? '', 'failed', 'X');
      expect((await sorted('outcome', 'asc'))[0]).toBe(ids[1]);
    });

    it('keeps the filter along the pages', async () => {
      const ids = await fill();
      const first = await log.list({ actor: 'alice' }, { limit: 1 });
      expect(first.items.map((e) => e.id)).toEqual([ids[4]]);
      const second = await log.list({ actor: 'alice' }, { limit: 1, offset: 1 });
      expect(second.items.map((e) => e.id)).toEqual([ids[2]]);
    });
  });

  it('has the indexes its reads use', async () => {
    const keys = (await db.collection('audit_log').indexes()).map((i) => JSON.stringify(i.key));
    expect(keys).toEqual(
      expect.arrayContaining([
        JSON.stringify({ at: -1, _id: -1 }),
        JSON.stringify({ action: 1, at: -1, _id: -1 }),
        JSON.stringify({ 'target.id': 1, at: -1, _id: -1 }),
      ]),
    );
    await runMigrations(db); // idempotent
  });
});
