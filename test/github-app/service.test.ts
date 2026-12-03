import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { GitHubAdapter } from '../../src/hosts/github/adapter.js';
import {
  createGitHubAppService,
  GitHubAppNotConfiguredError,
  type GitHubAppService,
} from '../../src/github-app/service.js';
import { createLogger } from '../../src/lib/logger.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { describeGitHubApp, loadGitHubApp } from '../../src/secrets/github-app.js';
import { loadGitHubWebhookSecret } from '../../src/secrets/github-webhook.js';
import { SecretStore } from '../../src/secrets/store.js';
import { startFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { emptyDatabase } from '../helpers/mongo.js';

const ctx = { actor: 'user:admin', requestId: 'req-1', ip: '203.0.113.7' };
const SECRET = 'a-webhook-secret-of-at-least-32-characters-0123';
const REPO = 'https://github.com/acme/host.git';

const newPair = () => {
  const made = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { ...made, pem: made.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string };
};

describe('the GitHub App service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let secrets: SecretStore;
  let service: GitHubAppService;
  let fake: FakeGitHub;
  let pair: { publicKey: KeyObject; pem: string };

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('github-app-service');
    await emptyDatabase(db);
    secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    pair = newPair();
    fake = await startFakeGitHub(() => pair.publicKey);
    service = createGitHubAppService({
      secrets,
      audit: new AuditLog(db),
      logger: createLogger('silent'),
      checker: new GitHubAdapter({ secrets, apiUrl: fake.url, webHost: 'github.com' }),
    });
  });

  afterEach(async () => {
    await fake.close();
  });

  const audit = async () => await db.collection('audit_log').find().sort({ at: 1 }).toArray();
  const save = (over: Partial<Parameters<GitHubAppService['save']>[0]> = {}) =>
    service.save({ appId: fake.appId, privateKey: pair.pem, webhookSecret: SECRET, ...over }, ctx);

  describe('save and settings', () => {
    it('shows nothing before an App is saved', async () => {
      expect(await service.settings()).toBeUndefined();
    });

    it('stores the key and the secret encrypted, and shows only the fingerprint', async () => {
      const view = await save();
      expect(view).toMatchObject({
        appId: fake.appId,
        hasWebhookSecret: true,
        updatedBy: 'user:admin',
      });
      expect(view.fingerprint).toMatch(/^SHA256:/);
      expect(JSON.stringify(view)).not.toContain('PRIVATE KEY');
      expect(JSON.stringify(view)).not.toContain(SECRET);
      expect((await loadGitHubApp(secrets))?.privateKey).toBe(pair.pem);
      expect(await loadGitHubWebhookSecret(secrets)).toBe(SECRET);
      const raw = JSON.stringify(await db.collection('secrets').find().toArray());
      expect(raw).not.toContain('PRIVATE KEY');
      expect(raw).not.toContain(SECRET);
    });

    it('keeps the saved webhook secret when none is given', async () => {
      await save();
      const view = await save({ webhookSecret: undefined });
      expect(view.hasWebhookSecret).toBe(true);
      expect(await loadGitHubWebhookSecret(secrets)).toBe(SECRET);
    });

    it('says there is no webhook secret when none was ever saved', async () => {
      expect((await save({ webhookSecret: undefined })).hasWebhookSecret).toBe(false);
    });

    it('refuses a key that is not usable, and leaves the old App and secret alone', async () => {
      const before = await save();
      await expect(
        save({ privateKey: 'not a key', webhookSecret: 'x'.repeat(40) }),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect((await describeGitHubApp(secrets))?.fingerprint).toBe(before.fingerprint);
      expect(await loadGitHubWebhookSecret(secrets)).toBe(SECRET);
    });

    it('refuses a short webhook secret before saving the key', async () => {
      await expect(save({ webhookSecret: 'short' })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
      expect(await service.settings()).toBeUndefined();
    });

    it('records the change in the audit log without the key or the secret', async () => {
      await save();
      const [entry] = await audit();
      expect(entry).toMatchObject({
        action: 'settings.github-app-update',
        actor: 'user:admin',
        target: { type: 'settings', id: 'github-app' },
        outcome: 'succeeded',
        details: { appId: fake.appId, webhookSecretChanged: true },
      });
      const text = JSON.stringify(await audit());
      expect(text).not.toContain('PRIVATE KEY');
      expect(text).not.toContain(SECRET);
    });

    it('writes nothing, not even an audit entry, for a key refused before anything is saved', async () => {
      await expect(save({ privateKey: 'not a key' })).rejects.toBeDefined();
      expect(await audit()).toEqual([]);
    });
  });

  describe('remove', () => {
    it('removes the key and the secret, and says so in the audit log', async () => {
      await save();
      expect(await service.remove(ctx)).toBe(true);
      expect(await service.settings()).toBeUndefined();
      expect(await loadGitHubWebhookSecret(secrets)).toBeUndefined();
      expect((await audit()).map((e) => String(e['action']))).toEqual([
        'settings.github-app-update',
        'settings.github-app-remove',
      ]);
    });

    it('says false, and records nothing, when there was nothing to remove', async () => {
      expect(await service.remove(ctx)).toBe(false);
      expect(await audit()).toEqual([]);
    });

    it('also removes a webhook secret that was saved without an App', async () => {
      const { saveGitHubWebhookSecret } = await import('../../src/secrets/github-webhook.js');
      await saveGitHubWebhookSecret(secrets, SECRET);
      expect(await service.remove(ctx)).toBe(true);
      expect(await loadGitHubWebhookSecret(secrets)).toBeUndefined();
    });
  });

  describe('test', () => {
    it('is refused with 409 when no App is saved, and calls nothing', async () => {
      await expect(service.test(undefined, ctx)).rejects.toBeInstanceOf(
        GitHubAppNotConfiguredError,
      );
      expect(fake.requests).toHaveLength(0);
    });

    it('signs in as the App and lists where it is installed', async () => {
      await save();
      expect(await service.test(undefined, ctx)).toEqual({
        ok: true,
        app: { slug: fake.appSlug, name: fake.appSlug },
        installations: [{ account: 'acme', accountType: 'Organization', repositories: 'selected' }],
      });
      expect(fake.requests.every((r) => r.jwt?.valid === true)).toBe(true);
    });

    it('proves the App can read a repo when one is given', async () => {
      await save();
      expect(await service.test(REPO, ctx)).toMatchObject({ ok: true, repo: 'acme/host' });
      expect(fake.issued).toHaveLength(1);
    });

    it('tests the key as saved a moment ago, not an older one', async () => {
      await save();
      expect((await service.test(undefined, ctx)).ok).toBe(true);
      pair = newPair();
      await save();
      expect((await service.test(undefined, ctx)).ok).toBe(true);
    });

    it('answers ok:false with what to check when GitHub refuses the key', async () => {
      await save();
      pair = newPair(); // GitHub now holds a different key than the one saved
      const result = await service.test(undefined, ctx);
      expect(result).toMatchObject({ ok: false, error: { code: 'GITHUB_APP_AUTH_FAILED' } });
      expect(JSON.stringify(result)).not.toContain('PRIVATE KEY');
    });

    it('answers ok:false when the App is not installed on the repo', async () => {
      await save();
      fake.override.installation = { status: 404, body: { message: 'Not Found' } };
      expect(await service.test(REPO, ctx)).toMatchObject({
        ok: false,
        error: { code: 'GITHUB_APP_NOT_INSTALLED' },
      });
    });

    it('answers ok:false for a URL that is not a GitHub repo, without calling GitHub', async () => {
      await save();
      expect(await service.test('https://gitlab.com/acme/host.git', ctx)).toMatchObject({
        ok: false,
        error: { code: 'GIT_REPO_URL_UNSUPPORTED' },
      });
      expect(fake.requests).toHaveLength(0);
    });

    it('records each test in the audit log with its outcome, and never the key', async () => {
      await save();
      await service.test(REPO, ctx);
      pair = newPair();
      await service.test(undefined, ctx);
      const tests = (await audit()).filter((e) => e['action'] === 'settings.github-app-test');
      expect(tests).toHaveLength(2);
      expect(tests[0]).toMatchObject({ details: { gitUrl: REPO }, outcome: 'succeeded' });
      // A refusal from GitHub is an answer, so the call itself still succeeded.
      expect(tests[1]).toMatchObject({ outcome: 'succeeded' });
      expect(JSON.stringify(tests)).not.toContain('PRIVATE KEY');
    });
  });
});
