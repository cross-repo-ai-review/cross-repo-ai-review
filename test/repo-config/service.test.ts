import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { BrainStore } from '../../src/brain/store.js';
import { purgeRepoData } from '../../src/brain/purge.js';
import { loadConfig } from '../../src/config/env.js';
import { createMongoClient } from '../../src/db/mongo.js';
import type { GitHostAdapter } from '../../src/hosts/types.js';
import { GitHosts } from '../../src/hosts/registry.js';
import { createLogger } from '../../src/lib/logger.js';
import { refreshRepoFile } from '../../src/repo-config/refresh.js';
import { createRepoConfigService, type RepoConfigService } from '../../src/repo-config/service.js';
import { RepoConfigStore } from '../../src/repo-config/store.js';
import { createSettingsService } from '../../src/settings/service.js';
import { PlatformSettingsStore } from '../../src/settings/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const ctx = { actor: 'user:admin@acme.com', requestId: 'req-1', ip: '203.0.113.7' };
const HEAD = 'b'.repeat(40);
const logger = createLogger('silent');
const base = loadConfig({
  MONGODB_URI: 'mongodb://localhost:27017/crr?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
});

describe('the review settings of a repo', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let brain: BrainStore;
  let configs: RepoConfigStore;
  let audit: AuditLog;
  let service: RepoConfigService;
  let platform: PlatformSettingsStore;
  /** What the fake host answers: the file's text, `undefined` for no file, or an error. */
  let fileText: string | undefined | Error;
  const readFile = vi.fn<NonNullable<GitHostAdapter['readFile']>>();
  const hosts = new GitHosts([
    {
      id: 'github',
      assertRepoUrl: () => undefined,
      cloneAccess: () => Promise.reject(new Error('unused')),
      headOf: () => Promise.resolve(HEAD),
      readFile,
    },
  ]);
  const refresh = (repoId = 'payroll') =>
    refreshRepoFile({ store: () => Promise.resolve(brain), configs, hosts, logger }, repoId);

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  beforeEach(async () => {
    db = client.db('repo-config');
    await emptyDatabase(db);
    brain = await BrainStore.open(db);
    configs = new RepoConfigStore(db);
    audit = new AuditLog(db);
    platform = new PlatformSettingsStore(db);
    service = createRepoConfigService({
      store: () => Promise.resolve(brain),
      configs,
      settings: createSettingsService({ store: platform, audit, logger, base, env: {} }),
      audit,
      logger,
    });
    await brain.registerRepo({
      repoId: 'payroll',
      host: 'github',
      gitUrl: 'https://github.com/acme/payroll.git',
      trackedBranch: 'main',
    });
    fileText = undefined;
    readFile.mockReset();
    readFile.mockImplementation(() =>
      fileText instanceof Error ? Promise.reject(fileText) : Promise.resolve(fileText),
    );
  });

  const setting = async (key: string, repoId = 'payroll') =>
    (await service.view(repoId)).settings.find((s) => s.key === key);

  describe('the repo file', () => {
    it('is read at the head of the tracked branch, by the file name, and its gate is used', async () => {
      fileText = 'version: 1\ngate:\n  mode: blocking\n  failOn: [breaks_now]\n';
      expect(await refresh()).toMatchObject({ state: 'valid', commitSha: HEAD });
      expect(readFile).toHaveBeenCalledWith(
        { repoId: 'payroll', gitUrl: 'https://github.com/acme/payroll.git', trackedBranch: 'main' },
        '.cross-repo-ai-review.yml',
        HEAD,
      );
      expect(await setting('gate.mode')).toMatchObject({ value: 'blocking', source: 'repo-file' });
      expect(await setting('gate.failOn')).toMatchObject({
        value: ['breaks_now'],
        source: 'repo-file',
      });
      expect((await service.view('payroll')).file).toMatchObject({
        state: 'valid',
        commitSha: HEAD,
      });
    });

    it("with errors is not used, and the errors are kept without the file's values", async () => {
      fileText = 'version: 1\ngate:\n  mode: SECRET-VALUE\n';
      expect(await refresh()).toMatchObject({ state: 'invalid' });
      const view = await service.view('payroll');
      expect(view.file?.errors.length).toBeGreaterThan(0);
      expect(JSON.stringify(view.file)).not.toContain('SECRET-VALUE');
      expect(await setting('gate.mode')).toMatchObject({ value: 'advisory', source: 'default' });
    });

    it('is recorded as absent when the branch has none, and read again later', async () => {
      expect(await refresh()).toMatchObject({ state: 'absent' });
      fileText = 'version: 1\ngate:\n  staleBrain: fail\n';
      await refresh();
      expect(await setting('gate.staleBrain')).toMatchObject({
        value: 'fail',
        source: 'repo-file',
      });
    });

    it('keeps what was read before when the host cannot be reached, and does not throw', async () => {
      fileText = 'version: 1\ngate:\n  mode: blocking\n';
      await refresh();
      fileText = new Error('GitHub is down');
      expect(await refresh()).toBeUndefined();
      expect(await setting('gate.mode')).toMatchObject({ value: 'blocking', source: 'repo-file' });
    });

    it('is skipped for a repo that is not registered', async () => {
      expect(await refresh('nobody')).toBeUndefined();
      expect(readFile).not.toHaveBeenCalled();
    });

    it("does not undo an admin's override when it is read again", async () => {
      await service.change('payroll', { 'gate.mode': 'blocking' }, ctx);
      fileText = 'version: 1\ngate:\n  mode: advisory\n';
      await refresh();
      expect(await setting('gate.mode')).toMatchObject({
        value: 'blocking',
        source: 'repo-override',
      });
    });
  });

  describe("the admin's override", () => {
    it('sets and removes a value, and the repo file applies again after a reset', async () => {
      fileText = 'version: 1\ngate:\n  atRisk: fail\n';
      await refresh();
      await service.change('payroll', { 'gate.atRisk': 'warn' }, ctx);
      expect(await setting('gate.atRisk')).toMatchObject({
        value: 'warn',
        source: 'repo-override',
        platformValue: 'warn',
      });
      const after = await service.change('payroll', { 'gate.atRisk': null }, ctx);
      expect(after.settings.find((s) => s.key === 'gate.atRisk')).toMatchObject({
        value: 'fail',
        source: 'repo-file',
      });
      expect(after.override).toMatchObject({ updatedBy: ctx.actor });
    });

    it('changes one repo and leaves another alone', async () => {
      await brain.registerRepo({
        repoId: 'billing',
        host: 'github',
        gitUrl: 'https://github.com/acme/billing.git',
        trackedBranch: 'main',
      });
      await service.change('payroll', { 'gate.mode': 'blocking' }, ctx);
      expect(await setting('gate.mode', 'billing')).toMatchObject({
        value: 'advisory',
        source: 'default',
      });
    });

    it('follows the platform value for a setting it does not override', async () => {
      await service.change('payroll', { 'gate.mode': 'blocking' }, ctx);
      await platform.change({ set: { 'gate.atRisk': 'fail' }, unset: [] }, 'user:a');
      expect(await setting('gate.atRisk')).toMatchObject({ value: 'fail', source: 'custom' });
    });

    describe('inline comments', () => {
      it('are enabled by default, for every repo', async () => {
        expect(await setting('review.inlineComments')).toMatchObject({
          value: 'enabled',
          source: 'default',
        });
      });

      it('take the repo file’s comments.inline, then the admin’s override, and the file again after a reset', async () => {
        fileText = 'version: 1\ncomments:\n  inline: disabled\n';
        await refresh();
        expect(await setting('review.inlineComments')).toMatchObject({
          value: 'disabled',
          source: 'repo-file',
          platformValue: 'enabled',
        });
        await service.change('payroll', { 'review.inlineComments': 'enabled' }, ctx);
        expect(await setting('review.inlineComments')).toMatchObject({
          value: 'enabled',
          source: 'repo-override',
        });
        const after = await service.change('payroll', { 'review.inlineComments': null }, ctx);
        expect(after.settings.find((s) => s.key === 'review.inlineComments')).toMatchObject({
          value: 'disabled',
          source: 'repo-file',
        });
      });

      it('follow the platform value for a repo that does not differ, and a repo can differ from it', async () => {
        await platform.change(
          { set: { 'review.inlineComments': 'disabled' }, unset: [] },
          'user:a',
        );
        expect(await setting('review.inlineComments')).toMatchObject({
          value: 'disabled',
          source: 'custom',
        });
        await service.change('payroll', { 'review.inlineComments': 'enabled' }, ctx);
        expect(await setting('review.inlineComments')).toMatchObject({
          value: 'enabled',
          source: 'repo-override',
          platformValue: 'disabled',
        });
      });

      it('refuse a value that is not enabled or disabled', async () => {
        await expect(
          service.change('payroll', { 'review.inlineComments': 'sometimes' }, ctx),
        ).rejects.toThrow();
        expect(await setting('review.inlineComments')).toMatchObject({ source: 'default' });
      });

      it('are audited like any other change', async () => {
        await service.change('payroll', { 'review.inlineComments': 'disabled' }, ctx);
        const rows = await db
          .collection('audit_log')
          .find({ action: 'repo.config-update' })
          .toArray();
        expect(JSON.stringify(rows)).toContain('review.inlineComments');
      });
    });

    it('refuses what the platform settings would refuse, a key that is not a repo setting, and an empty change', async () => {
      await expect(service.change('payroll', { 'gate.mode': 'strict' }, ctx)).rejects.toMatchObject(
        { code: 'VALIDATION_FAILED' },
      );
      await expect(service.change('payroll', { 'scan.concurrency': 4 }, ctx)).rejects.toMatchObject(
        { code: 'VALIDATION_FAILED' },
      );
      await expect(service.change('payroll', {}, ctx)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect((await configs.get('payroll')).override).toBeUndefined();
      expect((await audit.list({}, { limit: 10 })).total).toBe(0);
    });

    it('takes the wait for a verdict as a whole number in range, and nothing else', async () => {
      const after = await service.change('payroll', { 'gate.timeoutMinutes': 30 }, ctx);
      expect(after.settings.find((s) => s.key === 'gate.timeoutMinutes')).toMatchObject({
        value: 30,
        source: 'repo-override',
        platformValue: 15,
      });
      for (const bad of [0, 241, 1.5, '30'])
        await expect(
          service.change('payroll', { 'gate.timeoutMinutes': bad }, ctx),
        ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      const reset = await service.change('payroll', { 'gate.timeoutMinutes': null }, ctx);
      expect(reset.settings.find((s) => s.key === 'gate.timeoutMinutes')?.value).toBe(15);
    });

    it("lists the hub's hard limits as read-only rows, and refuses to set one for a repo", async () => {
      await platform.change({ set: { 'limits.maxTokensPerRun': 123_456 }, unset: [] }, 'user:a');
      const view = await service.view('payroll');
      const limits = view.settings.filter((s) => s.source === 'hard-limit');
      expect(limits.map((s) => s.key).sort()).toEqual([
        'limits.allowedModels',
        'limits.blockedPaths',
        'limits.maxTokensPerRun',
      ]);
      expect(limits.find((s) => s.key === 'limits.maxTokensPerRun')).toMatchObject({
        value: 123_456,
        platformSource: 'custom',
      });
      await expect(
        service.change('payroll', { 'limits.maxTokensPerRun': 1 }, ctx),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        message: expect.stringContaining('no repo can change') as string,
      });
      expect((await configs.get('payroll')).override).toBeUndefined();
    });

    it('is refused for a repo that is not registered, or is deleted', async () => {
      await expect(service.view('nobody')).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
      await expect(
        service.change('nobody', { 'gate.mode': 'blocking' }, ctx),
      ).rejects.toMatchObject({ code: 'REPO_NOT_FOUND' });
    });

    it('is audited with the values before and after, and a change that moves nothing is not listed', async () => {
      await service.change(
        'payroll',
        { 'gate.mode': 'blocking', 'gate.atRisk': 'warn' },
        { ...ctx, reason: 'Pilot' },
      );
      const { items } = await audit.list({}, { limit: 10 });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        action: 'repo.config-update',
        outcome: 'succeeded',
        target: { type: 'repo', id: 'payroll' },
        reason: 'Pilot',
        details: { changed: { 'gate.mode': { from: 'advisory', to: 'blocking' } }, reset: [] },
      });
    });

    it('is removed with the repo when it is purged', async () => {
      await service.change('payroll', { 'gate.mode': 'blocking' }, ctx);
      fileText = 'version: 1\n';
      await refresh();
      await purgeRepoData(db, 'payroll');
      expect(await configs.get('payroll')).toEqual({});
    });
  });
});
