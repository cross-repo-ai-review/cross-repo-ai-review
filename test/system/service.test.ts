import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import type { PollReport } from '../../src/maintenance/poller.js';
import { createSystemService, type SystemService } from '../../src/system/service.js';
import type { SystemStatus } from '../../src/system/status.js';
import { emptyDatabase } from '../helpers/mongo.js';

const ctx = { actor: 'user:admin', requestId: 'req-1', ip: '203.0.113.7' };
const report: PollReport = {
  checked: 4,
  upToDate: 2,
  queued: 1,
  inFlight: 1,
  dead: 0,
  corrected: 0,
  failed: [{ repoId: 'old', code: 'GITHUB_API_UNAVAILABLE' }],
};
const status: SystemStatus = {
  checkedAt: '2026-11-11T12:00:00.000Z',
  overall: 'ok',
  components: [],
};

describe('the system service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let service: SystemService;
  let polls: number;
  let release: (() => void) | undefined;
  let failWith: Error | undefined;
  let hold: boolean;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('system-service');
    await emptyDatabase(db);
    polls = 0;
    failWith = undefined;
    hold = false;
    release = undefined;
    service = createSystemService({
      audit: new AuditLog(db),
      logger: createLogger('silent'),
      status: () => Promise.resolve(status),
      poll: async () => {
        polls += 1;
        if (hold) await new Promise<void>((resolve) => (release = resolve));
        if (failWith !== undefined) throw failWith;
        return report;
      },
    });
  });

  const audit = async () => await db.collection('audit_log').find().sort({ at: 1 }).toArray();

  it('gives the status as the checks made it', async () => {
    expect(await service.status()).toBe(status);
  });

  it('runs the poll and says what it found', async () => {
    expect(await service.pollNow(ctx)).toEqual(report);
    expect(polls).toBe(1);
  });

  it('records who ran it, from where and why, and that it worked', async () => {
    await service.pollNow({ ...ctx, reason: 'the worker was down' });
    expect(await audit()).toMatchObject([
      {
        action: 'system.poll',
        actor: 'user:admin',
        target: { type: 'system', id: 'poll' },
        outcome: 'succeeded',
        reason: 'the worker was down',
        ip: '203.0.113.7',
      },
    ]);
  });

  it('records a poll that failed as failed, with the code only, and lets the error through', async () => {
    failWith = Object.assign(new Error('git host said secret-token-123'), { code: 'X' });
    await expect(service.pollNow(ctx)).rejects.toThrow('git host said');
    const [entry] = await audit();
    expect(entry).toMatchObject({ action: 'system.poll', outcome: 'failed' });
    expect(JSON.stringify(entry)).not.toContain('secret-token-123');
  });

  it('refuses a second poll while one started from here is running, and allows one after', async () => {
    hold = true;
    const first = service.pollNow(ctx);
    await new Promise((r) => setTimeout(r, 50));
    await expect(service.pollNow(ctx)).rejects.toMatchObject({ code: 'POLL_RUNNING', status: 409 });
    expect(polls).toBe(1);
    release?.();
    await first;
    hold = false;
    await service.pollNow(ctx);
    expect(polls).toBe(2);
  });

  it('can run again after a poll that failed', async () => {
    failWith = new Error('boom');
    await expect(service.pollNow(ctx)).rejects.toThrow('boom');
    failWith = undefined;
    expect(await service.pollNow(ctx)).toEqual(report);
  });
});
