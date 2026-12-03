import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { runMigrations } from '../../src/db/migrations/index.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createGitHubAppService } from '../../src/github-app/service.js';
import { GitHubAdapter } from '../../src/hosts/github/adapter.js';
import { createLogger } from '../../src/lib/logger.js';
import { createMailService, type MailService } from '../../src/mail/service.js';
import { MailSettingsStore } from '../../src/mail/settings.js';
import type { MailMessage, MailTransportFactory } from '../../src/mail/types.js';
import { ProviderSettings } from '../../src/providers/settings.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { createProviderAdminService } from '../../src/services/provider-admin.js';
import { createPasswordHasher } from '../../src/users/password.js';
import { createUsersService } from '../../src/users/service.js';
import { UserStore } from '../../src/users/store.js';
import { startFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { emptyDatabase } from '../helpers/mongo.js';

// Every secret an admin or the hub can make, written through the real services, then looked for
// everywhere a copy must not be (plan M6, security pass; CLAUDE.md: secrets are encrypted at rest
// and never logged): in the database as a whole, in every answer a service gives, in the audit
// log, and in what the services logged.

const ctx = { actor: 'user:admin', requestId: 'req-1', ip: '203.0.113.7' };
const SMTP_PASSWORD = 'SENTINEL-smtp-password-4f9a';
const OAUTH_SECRET = 'SENTINEL-oauth-client-secret-71c2';
const PROVIDER_KEY = 'SENTINEL-provider-api-key-b83d';
const WEBHOOK_SECRET = 'SENTINEL-webhook-secret-of-at-least-32-characters-0e5f';

describe('secrets at rest, in answers, in the audit log and in the logs', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let fake: FakeGitHub;
  let logged: string[];
  let answers: unknown[];
  let sentinels: Record<string, string>;
  let pem: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);
  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });
  afterEach(async () => {
    await fake.close();
  });

  /** Everything every collection holds, as one text. */
  const everything = async (): Promise<string> => {
    const out: unknown[] = [];
    for (const { name } of await db.listCollections().toArray())
      out.push({ [name]: await db.collection(name).find().toArray() });
    return JSON.stringify(out);
  };

  beforeEach(async () => {
    db = client.db('secrets-at-rest');
    await emptyDatabase(db);
    await runMigrations(db);
    logged = [];
    answers = [];
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    pem = pair.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
    fake = await startFakeGitHub(() => pair.publicKey);
    // Debug level, so that a secret in any line at all would be written.
    const logger = createLogger(
      'debug',
      new Writable({
        write(chunk: Buffer, _enc: string, done: () => void) {
          logged.push(chunk.toString());
          done();
        },
      }),
    );
    const secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    const audit = new AuditLog(db);
    const record = <T>(value: T): T => {
      answers.push(value);
      return value;
    };

    // GitHub App: the private key and the webhook secret.
    const github = createGitHubAppService({
      secrets,
      audit,
      logger,
      checker: new GitHubAdapter({ secrets, apiUrl: fake.url, webHost: 'github.com' }),
    });
    record(
      await github.save({ appId: fake.appId, privateKey: pem, webhookSecret: WEBHOOK_SECRET }, ctx),
    );
    record(await github.settings());
    record(await github.test(undefined, ctx));

    // Email: an SMTP password, then a Microsoft client secret in its place.
    const factory: MailTransportFactory = () => ({
      send: () => Promise.resolve(),
      verify: () => Promise.resolve(),
    });
    const sent: MailMessage[] = [];
    const mail: MailService = createMailService({
      store: new MailSettingsStore(db, secrets),
      audit,
      logger,
      publicUrl: 'https://hub.example.com',
      transports: { smtp: factory, 'smtp-oauth2': factory },
    });
    record(
      await mail.save(
        {
          transport: 'smtp',
          host: 'smtp.example.com',
          port: 587,
          security: 'starttls',
          username: 'mailer',
          password: SMTP_PASSWORD,
          fromAddress: 'hub@example.com',
        },
        ctx,
      ),
    );
    record(await mail.test('me@example.com', ctx));
    record(
      await mail.save(
        {
          transport: 'smtp-oauth2',
          provider: 'microsoft',
          method: 'client-credentials' as const,
          mailbox: 'hub@contoso.com',
          tenantId: '11111111-2222-3333-4444-555555555555',
          clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          clientSecret: OAUTH_SECRET,
          fromAddress: 'hub@contoso.com',
        },
        ctx,
      ),
    );
    record(await mail.settings());

    // A transport that fails and puts the password it was given into its own error, as some do.
    const leaky: MailService = createMailService({
      store: new MailSettingsStore(db, secrets),
      audit,
      logger,
      publicUrl: 'https://hub.example.com',
      transports: {
        smtp: (_settings, password) => ({
          send: () => Promise.reject(new Error(`login failed for mailer with ${password ?? ''}`)),
          verify: () => Promise.reject(new Error(`login failed for mailer with ${password ?? ''}`)),
        }),
        'smtp-oauth2': (_settings, password) => ({
          send: () => Promise.reject(new Error(`token request failed: ${password ?? ''}`)),
          verify: () => Promise.reject(new Error(`token request failed: ${password ?? ''}`)),
        }),
      },
    });
    for (const attempt of [() => leaky.test('me@example.com', ctx), () => leaky.settings()])
      record(await attempt().catch((error: unknown) => String(error)));

    // A model provider with an API key.
    const providers = createProviderAdminService({
      settings: await ProviderSettings.open(db, secrets),
      audit,
      logger,
    });
    record(
      await providers.add(
        {
          name: 'claude',
          type: 'anthropic',
          model: 'claude-test',
          contextWindow: 200_000,
          maxOutputTokens: 4_096,
          dataLocation: 'external',
          credential: PROVIDER_KEY,
          acknowledgeExternal: true,
        } as never,
        ctx,
      ),
    );
    record(await providers.list({ limit: 50 }));
    record(await providers.get('claude'));

    // People: a temporary password in an email, a reset, and a session.
    const hasher = createPasswordHasher({ N: 2 ** 10, r: 8, p: 1 });
    const users = new UserStore(db);
    const sessions = new SessionStore(db, { idleMs: 3_600_000, maxMs: 28_800_000 });
    await users.create({
      username: 'root@acme.com',
      role: 'admin',
      passwordHash: await hasher.hash('a long enough password 1'),
      tempPasswordExpiresAt: new Date(),
      createdBy: 'system',
    });
    const people = createUsersService({
      users,
      sessions,
      hasher,
      mail: {
        settings: () => Promise.resolve({} as never),
        send: (message) => {
          sent.push(message);
          return Promise.resolve();
        },
      },
      audit,
      logger,
      publicUrl: 'https://hub.example.com',
    });
    const alice = record(await people.add({ email: 'alice@acme.com', role: 'viewer' }, ctx));
    record(await people.resetPassword(alice.id, ctx));
    record(await people.list({ limit: 50 }));
    const session = await sessions.create({ sub: alice.id, username: 'alice@acme.com' }, 'viewer');
    record(session.session);

    const passwords = sent.map((m) => /Password:\s+(\S+)/.exec(m.text)?.[1] ?? '');
    sentinels = {
      'the SMTP password': SMTP_PASSWORD,
      'the OAuth client secret': OAUTH_SECRET,
      'the provider API key': PROVIDER_KEY,
      'the webhook secret': WEBHOOK_SECRET,
      'the GitHub App private key': pem.split('\n')[2] ?? '',
      'the first temporary password': passwords[0] ?? '',
      'the second temporary password': passwords[1] ?? '',
      'a session id': session.sessionId,
    };
  });

  it('has a real secret of each kind to look for', () => {
    for (const [what, value] of Object.entries(sentinels))
      expect(value.length, `no value for ${what}`).toBeGreaterThanOrEqual(12);
  });

  it('keeps none of them in the database, not even in the audit log', async () => {
    const text = await everything();
    for (const [what, value] of Object.entries(sentinels))
      expect(text, `${what} is stored in the clear`).not.toContain(value);
    // What is there instead: the encrypted secrets exist, and the audit log records the changes.
    expect(await db.collection('secrets').countDocuments()).toBeGreaterThanOrEqual(3);
    expect(await db.collection('audit_log').countDocuments()).toBeGreaterThanOrEqual(6);
  });

  it('shows none of them in anything a service answered', () => {
    const text = JSON.stringify(answers);
    for (const [what, value] of Object.entries(sentinels))
      expect(text, `${what} is in an answer`).not.toContain(value);
  });

  it('writes none of them to the log, at debug level', () => {
    const text = logged.join('');
    expect(text.length).toBeGreaterThan(0);
    for (const [what, value] of Object.entries(sentinels))
      expect(text, `${what} is in the log`).not.toContain(value);
  });
});
