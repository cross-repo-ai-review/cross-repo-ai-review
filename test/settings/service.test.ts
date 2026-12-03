import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { loadConfig } from '../../src/config/env.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import { loadEffectiveConfig } from '../../src/settings/apply.js';
import {
  createSettingsService,
  type SettingsService,
  type SettingView,
} from '../../src/settings/service.js';
import { PlatformSettingsStore } from '../../src/settings/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const ctx = { actor: 'user:admin@acme.com', requestId: 'req-1', ip: '203.0.113.7' };
const required = {
  MONGODB_URI: 'mongodb://admin:hunter2@db.internal:27017/crr?authSource=admin&tlsPassword=s3cret',
  REDIS_URL: 'redis://:redis-pass@cache.internal:6379',
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  ADMIN_TOKEN: 'a'.repeat(40),
  PUBLIC_URL: 'https://hub.example.com',
};

describe('the platform settings service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let store: PlatformSettingsStore;
  let audit: AuditLog;
  let service: SettingsService;
  const logger = createLogger('silent');

  /** A service over a config built from this environment, as a process would see it. */
  const serviceWith = (env: Record<string, string> = {}) => {
    const full = { ...required, ...env };
    return createSettingsService({ store, audit, logger, base: loadConfig(full), env: full });
  };
  const find = async (key: string, s: SettingsService = service): Promise<SettingView> => {
    const view = await s.view();
    const found = view.groups.flatMap((g) => g.settings).find((x) => x.key === key);
    if (found === undefined) throw new Error(`no setting ${key}`);
    return found;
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
    db = client.db('platform-settings');
    await emptyDatabase(db);
    store = new PlatformSettingsStore(db);
    audit = new AuditLog(db);
    service = serviceWith();
  });

  describe('the view', () => {
    it('lists every setting in groups, each on its default when nothing was set', async () => {
      const view = await service.view();
      expect(view.groups.map((g) => g.id)).toEqual([
        'scanning',
        'reviews',
        'merge-gate',
        'hard-limits',
        'change-detection',
        'retention',
        'sessions',
        'limits',
        'git',
      ]);
      const scan = await find('scan.concurrency');
      expect(scan).toMatchObject({
        key: 'scan.concurrency',
        value: 2,
        default: 2,
        source: 'default',
        min: 1,
        max: 32,
        applies: 'live',
      });
      expect(scan).not.toHaveProperty('deploymentValue');
      expect(view.updatedAt).toBeNull();
      expect(view.updatedBy).toBeNull();
      for (const s of view.groups.flatMap((g) => g.settings))
        expect(s.source, s.key).toBe('default');
    });

    it('says a value comes from the deployment when its environment variable is set', async () => {
      const s = serviceWith({ SCAN_CONCURRENCY: '5' });
      expect(await find('scan.concurrency', s)).toMatchObject({
        value: 5,
        default: 2,
        source: 'deployment',
      });
    });

    it('lets a custom value beat the deployment one, and remembers what the deployment gives', async () => {
      const s = serviceWith({ SCAN_CONCURRENCY: '5' });
      await s.update({ 'scan.concurrency': 9 }, ctx);
      expect(await find('scan.concurrency', s)).toMatchObject({
        value: 9,
        default: 2,
        source: 'custom',
        deploymentValue: 5,
      });
    });

    it('shows what only the deployment can change, read-only, and never a secret or a login', async () => {
      const { deployment } = await service.view();
      const byEnv = Object.fromEntries(deployment.map((d) => [d.env, d]));
      expect(Object.keys(byEnv)).toEqual([
        'NODE_ENV',
        'PORT',
        'PUBLIC_URL',
        'LOG_LEVEL',
        'TRUST_PROXY',
        'BODY_LIMIT',
        'MONGODB_URI',
        'REDIS_URL',
        'SECRETS_ENCRYPTION_KEY',
        'ADMIN_TOKEN',
      ]);
      expect(byEnv['PUBLIC_URL']).toMatchObject({ value: 'https://hub.example.com', set: true });
      expect(byEnv['PORT']).toMatchObject({ value: '3000', set: false });
      expect(byEnv['MONGODB_URI']?.value).toBe('mongodb://db.internal:27017/crr');
      expect(byEnv['REDIS_URL']?.value).toBe('redis://cache.internal:6379');
      expect(byEnv['SECRETS_ENCRYPTION_KEY']).toMatchObject({ value: null, set: true });
      expect(byEnv['ADMIN_TOKEN']).toMatchObject({ value: null, set: true });
      const everything = JSON.stringify(await service.view());
      for (const secret of [
        'hunter2',
        's3cret',
        'redis-pass',
        required.ADMIN_TOKEN,
        required.SECRETS_ENCRYPTION_KEY,
      ])
        expect(everything).not.toContain(secret);
    });

    it('says a secret that is not set is not set', async () => {
      const bare = createSettingsService({
        store,
        audit,
        logger,
        base: loadConfig({ MONGODB_URI: required.MONGODB_URI, REDIS_URL: required.REDIS_URL }),
        env: {},
      });
      const byEnv = Object.fromEntries((await bare.view()).deployment.map((d) => [d.env, d]));
      expect(byEnv['ADMIN_TOKEN']).toMatchObject({ value: null, set: false });
      expect(byEnv['SECRETS_ENCRYPTION_KEY']).toMatchObject({ value: null, set: false });
    });
  });

  describe('changing', () => {
    it('sets several settings in one change, and records who and when', async () => {
      const view = await service.update(
        { 'scan.concurrency': 6, 'retention.brainVersions': 40 },
        ctx,
      );
      expect(await find('scan.concurrency')).toMatchObject({ value: 6, source: 'custom' });
      expect(await find('retention.brainVersions')).toMatchObject({ value: 40, source: 'custom' });
      expect(view.updatedBy).toBe(ctx.actor);
      expect(view.updatedAt).toBeInstanceOf(Date);
    });

    it('puts a setting back with null, to the default or to the deployment value', async () => {
      const s = serviceWith({ REVIEW_CONCURRENCY: '4' });
      await s.update({ 'scan.concurrency': 6, 'review.concurrency': 7 }, ctx);
      await s.update({ 'scan.concurrency': null, 'review.concurrency': null }, ctx);
      expect(await find('scan.concurrency', s)).toMatchObject({ value: 2, source: 'default' });
      expect(await find('review.concurrency', s)).toMatchObject({ value: 4, source: 'deployment' });
      expect((await store.get()).values).toEqual({});
    });

    it('keeps the order of a list and lower-cases the hosts', async () => {
      await service.update({ 'git.allowedHosts': ['Git.Example.com', 'github.com'] }, ctx);
      expect((await find('git.allowedHosts')).value).toEqual(['git.example.com', 'github.com']);
    });

    it('refuses a key that is not a setting, and a value outside its limits, naming each, and changes nothing', async () => {
      await expect(
        service.update(
          {
            'scan.concurrency': 99,
            'review.concurrency': 3,
            'nothing.here': 1,
            'sync.reconcileCron': 'nightly',
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        issues: expect.arrayContaining([
          expect.stringContaining('scan.concurrency: '),
          'nothing.here: not a setting',
          expect.stringContaining('sync.reconcileCron: '),
        ]) as string[],
      });
      expect((await store.get()).values).toEqual({});
      expect((await audit.list({}, { limit: 10 })).total).toBe(0);
    });

    it('refuses a change that changes nothing', async () => {
      await expect(service.update({}, ctx)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });

    it('does not let two admins overwrite each other: each key is written on its own', async () => {
      await Promise.all([
        service.update({ 'scan.concurrency': 6 }, ctx),
        service.update({ 'review.concurrency': 7 }, ctx),
        service.update({ 'retention.scanJobsDays': 10 }, ctx),
      ]);
      expect((await store.get()).values).toEqual({
        'scan.concurrency': 6,
        'review.concurrency': 7,
        'retention.scanJobsDays': 10,
      });
    });
  });

  describe('the audit log', () => {
    it('records a change before it runs, with the values before and after and the reset keys', async () => {
      await service.update({ 'scan.concurrency': 6 }, { ...ctx, reason: 'More repos now' });
      await service.update({ 'scan.concurrency': 8, 'review.concurrency': null }, ctx);
      const { items } = await audit.list({}, { limit: 10, sort: 'at', order: 'asc' });
      expect(items.map((e) => [e.action, e.outcome, e.actor])).toEqual([
        ['settings.update', 'succeeded', ctx.actor],
        ['settings.update', 'succeeded', ctx.actor],
      ]);
      expect(items[0]).toMatchObject({
        target: { type: 'settings', id: 'platform' },
        reason: 'More repos now',
        details: { changed: { 'scan.concurrency': { from: 2, to: 6 } }, reset: [] },
      });
      expect(items[1]?.details).toEqual({
        changed: { 'scan.concurrency': { from: 6, to: 8 } },
        reset: ['review.concurrency'],
      });
    });

    it('writes nothing when a change is already what is stored, or resets what was never changed', async () => {
      await service.update({ 'scan.concurrency': 6 }, ctx);
      const first = await service.update(
        { 'scan.concurrency': 6 },
        { ...ctx, actor: 'user:b@acme.com' },
      );
      expect(first.updatedBy).toBe(ctx.actor);
      const reset = await service.update(
        { 'review.concurrency': null },
        { ...ctx, actor: 'user:b@acme.com' },
      );
      expect(reset.updatedBy).toBe(ctx.actor);
      expect((await audit.list({}, { limit: 10 })).total).toBe(1);
    });

    it('still records the first time a setting is set to the value it already has, because that pins it', async () => {
      await service.update({ 'scan.concurrency': 2 }, ctx);
      expect(await find('scan.concurrency')).toMatchObject({ value: 2, source: 'custom' });
      expect((await audit.list({}, { limit: 10 })).total).toBe(1);
    });

    it('does not list a setting that kept its value as changed', async () => {
      await service.update({ 'scan.concurrency': 2 }, ctx);
      const { items } = await audit.list({}, { limit: 1 });
      expect(items[0]?.details).toEqual({ changed: {}, reset: [] });
    });
  });

  describe('what a process starts with', () => {
    it('is the deployment config with the custom values in place, and warns about one it ignores', async () => {
      await service.update({ 'scan.concurrency': 6, 'session.idleMinutes': 20 }, ctx);
      // A value written straight into the database, outside every limit.
      await db
        .collection('platform_settings')
        .updateOne({ _id: 'platform' as never }, { $set: { 'values.review:concurrency': 5000 } });
      const warnings: unknown[] = [];
      const log = {
        info: () => undefined,
        warn: (o: unknown) => warnings.push(o),
      } as unknown as typeof logger;
      const config = await loadEffectiveConfig(loadConfig({ ...required }), store, log);
      expect(config.scan.concurrency).toBe(6);
      expect(config.session.idleMs).toBe(20 * 60_000);
      expect(config.review.concurrency).toBe(2);
      expect(warnings).toEqual([expect.objectContaining({ setting: 'review.concurrency' })]);
    });

    it('is the deployment config itself when nothing was changed', async () => {
      const base = loadConfig({ ...required });
      expect(await loadEffectiveConfig(base, store, logger)).toBe(base);
    });
  });

  it('stores only what was changed, in one document, with the dots of a key encoded', async () => {
    await service.update({ 'scan.concurrency': 6 }, ctx);
    const doc = await db.collection('platform_settings').findOne({});
    expect(doc).toMatchObject({
      _id: 'platform',
      schemaVersion: 1,
      values: { 'scan:concurrency': 6 },
    });
    expect(Object.keys((doc as unknown as { values: object }).values)).toEqual([
      'scan:concurrency',
    ]);
    expect(await db.collection('platform_settings').countDocuments()).toBe(1);
  });
});
