import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMongoClient } from '../../src/db/mongo.js';
import {
  MAIL_OAUTH2_SECRET,
  MAIL_PASSWORD_SECRET,
  MailSettingsStore,
  type SmtpInput,
} from '../../src/mail/settings.js';
import type { OAuth2Input } from '../../src/mail/oauth2-settings.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { emptyDatabase } from '../helpers/mongo.js';
import { makeTestCa } from '../helpers/test-ca.js';

const input = (over: Partial<SmtpInput> = {}): SmtpInput => ({
  transport: 'smtp',
  host: 'smtp.example.com',
  port: 587,
  security: 'starttls',
  fromAddress: 'hub@example.com',
  ...over,
});

// What names resolve to in these tests, so none of them asks real DNS.
const NAMES: Record<string, string[]> = {
  'relay.corp.test': ['10.1.2.3'],
  'mixed.corp.test': ['10.1.2.3', '93.184.216.34'],
};

describe('email settings', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let secrets: SecretStore;
  let store: MailSettingsStore;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('mail-settings');
    await emptyDatabase(db);
    const ring = keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] });
    secrets = await SecretStore.open(db, ring);
    store = new MailSettingsStore(db, secrets, (host) =>
      Promise.resolve(NAMES[host] ?? ['93.184.216.34']),
    );
  });

  const raw = () => db.collection('mail_settings').find().toArray();
  const rejected = async (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (e: unknown) => e as { code: string; message: string; issues?: string[] },
    );

  it('has nothing saved at first', async () => {
    expect(await store.get()).toBeUndefined();
    expect(await store.hasPassword()).toBe(false);
    expect(await store.password()).toBeUndefined();
  });

  it('saves settings and reads them back, noting who and when', async () => {
    const saved = await store.save(input({ fromName: 'The Hub' }), 'user:admin');
    expect(saved).toMatchObject({
      transport: 'smtp',
      host: 'smtp.example.com',
      port: 587,
      security: 'starttls',
      fromAddress: 'hub@example.com',
      fromName: 'The Hub',
      updatedBy: 'user:admin',
    });
    expect(saved.updatedAt).toBeInstanceOf(Date);
    expect(await store.get()).toEqual(saved);
    expect(await raw()).toHaveLength(1);
  });

  it('keeps one document: saving again replaces it', async () => {
    await store.save(input(), 'user:admin');
    await store.save(input({ host: 'other.example.com', port: 465, security: 'tls' }), 'user:ana');
    expect(await raw()).toHaveLength(1);
    expect(await store.get()).toMatchObject({
      host: 'other.example.com',
      port: 465,
      updatedBy: 'user:ana',
    });
  });

  it('lower-cases the host and trims the sender', async () => {
    const saved = await store.save(
      input({ host: 'SMTP.Example.COM', fromAddress: '  hub@example.com ' }),
      'user:admin',
    );
    expect(saved.host).toBe('smtp.example.com');
    expect(saved.fromAddress).toBe('hub@example.com');
  });

  describe('the password', () => {
    it('is saved encrypted in the secret store, never in the settings', async () => {
      await store.save(input({ username: 'mailer', password: 'correct horse' }), 'user:admin');
      expect(JSON.stringify(await raw())).not.toContain('correct horse');
      const stored = JSON.stringify(await db.collection('secrets').find().toArray());
      expect(stored).not.toContain('correct horse');
      expect(await secrets.info(MAIL_PASSWORD_SECRET)).toBeDefined();
      expect(await store.hasPassword()).toBe(true);
      expect(await store.password()).toBe('correct horse');
    });

    it('is kept when a later save leaves it out', async () => {
      await store.save(input({ username: 'mailer', password: 'correct horse' }), 'user:admin');
      await store.save(input({ username: 'mailer', port: 25 }), 'user:admin');
      expect(await store.password()).toBe('correct horse');
      expect(await store.get()).toMatchObject({ port: 25 });
    });

    it('is replaced when a later save gives a new one', async () => {
      await store.save(input({ username: 'mailer', password: 'first one' }), 'user:admin');
      await store.save(input({ username: 'mailer', password: 'second one' }), 'user:admin');
      expect(await store.password()).toBe('second one');
    });

    it('is removed when the login is removed', async () => {
      await store.save(input({ username: 'mailer', password: 'correct horse' }), 'user:admin');
      const saved = await store.save(input({ username: null }), 'user:admin');
      expect(saved.username).toBeUndefined();
      expect(await store.hasPassword()).toBe(false);
    });

    it('is needed with a username that has none saved', async () => {
      const error = await rejected(store.save(input({ username: 'mailer' }), 'user:admin'));
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(await store.get()).toBeUndefined();
    });

    it('is refused without a username, since there is nothing to log in as', async () => {
      const error = await rejected(store.save(input({ password: 'pw' }), 'user:admin'));
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(await store.hasPassword()).toBe(false);
    });

    it('stops the save, changing nothing, when the hub has no encryption key', async () => {
      const keyless = new MailSettingsStore(db, await SecretStore.open(db, undefined));
      await keyless.save(input({ port: 25 }), 'user:admin');
      const error = await rejected(
        keyless.save(input({ username: 'mailer', password: 'pw', port: 2525 }), 'user:admin'),
      );
      expect(error?.code).toBe('SECRETS_KEY_MISSING');
      expect(await keyless.get()).toMatchObject({ port: 25 });
    });

    it('can be saved without a login even when the hub has no encryption key', async () => {
      const keyless = new MailSettingsStore(db, await SecretStore.open(db, undefined));
      await expect(keyless.save(input(), 'user:admin')).resolves.toBeDefined();
    });
  });

  describe('refuses', () => {
    it.each([
      ['a URL', 'smtp://mail.example.com'],
      ['a host with a port', 'mail.example.com:587'],
      ['a path', 'mail.example.com/x'],
      ['an empty host', ' '],
      ['a link-local metadata address', '169.254.169.254'],
      ['an IPv6 link-local address', 'fe80::1'],
    ])('%s as the host', async (_label, host) => {
      const error = await rejected(store.save(input({ host }), 'user:admin'));
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(await store.get()).toBeUndefined();
    });

    it('no encryption for a server that is not on this machine', async () => {
      const error = await rejected(store.save(input({ security: 'none' }), 'user:admin'));
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(error?.message).toMatch(/this machine/);
    });

    it('names both places no encryption can go when it is refused', async () => {
      const error = await rejected(store.save(input({ security: 'none' }), 'user:admin'));
      expect(error?.message).toMatch(/private network/);
    });

    it('accepts no encryption for a server on this machine', async () => {
      for (const host of ['localhost', '127.0.0.1', '::1'])
        await expect(
          store.save(input({ host, port: 1025, security: 'none' }), 'user:admin'),
        ).resolves.toMatchObject({ security: 'none' });
    });
  });

  describe('removing', () => {
    it('removes the settings and the password, and says whether there were any', async () => {
      await store.save(input({ username: 'mailer', password: 'pw' }), 'user:admin');
      expect(await store.remove()).toBe(true);
      expect(await store.get()).toBeUndefined();
      expect(await store.hasPassword()).toBe(false);
      expect(await store.remove()).toBe(false);
    });
  });

  describe('a company certificate authority', () => {
    const ca = makeTestCa('mail.corp.test').caPem;

    it('is kept with the settings, normalised, and returned', async () => {
      const saved = await store.save(input({ caCertificate: `\n${ca}\n\n` }), 'user:admin');
      expect(saved.caCertificate).toBe(ca.trim());
      expect(await store.get()).toMatchObject({ caCertificate: ca.trim() });
    });

    it('is removed by null or by leaving it out', async () => {
      await store.save(input({ caCertificate: ca }), 'user:admin');
      expect(
        (await store.save(input({ caCertificate: null }), 'user:admin')).caCertificate,
      ).toBeUndefined();
      await store.save(input({ caCertificate: ca }), 'user:admin');
      expect((await store.save(input(), 'user:admin')).caCertificate).toBeUndefined();
    });

    it.each([
      ['text that is not a certificate', 'hello'],
      ['a private key', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'],
      [
        'a certificate with a key after it',
        `${ca}\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----`,
      ],
      [
        'a certificate that cannot be read',
        '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
      ],
    ])('refuses %s, and saves nothing', async (_name, caCertificate) => {
      const error = await rejected(store.save(input({ caCertificate }), 'user:admin'));
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(error?.message).toMatch(/caCertificate/);
      expect(await store.get()).toBeUndefined();
    });
  });

  describe('no encryption to a private network', () => {
    const relay = (over: Partial<SmtpInput> = {}) =>
      input({ host: 'relay.corp.test', port: 25, security: 'none', ...over });

    it('needs an acknowledgement, and saves nothing without it', async () => {
      const error = await rejected(store.save(relay(), 'user:admin'));
      expect(error?.code).toBe('MAIL_UNENCRYPTED_NOT_ACKNOWLEDGED');
      expect(await store.get()).toBeUndefined();
    });

    it('records who and when once acknowledged, for a name and for an address', async () => {
      const first = await store.save(relay({ acknowledgeUnencrypted: true }), 'user:ana');
      expect(first).toMatchObject({ security: 'none', unencryptedAcknowledgedBy: 'user:ana' });
      expect(first.unencryptedAcknowledgedAt).toBeInstanceOf(Date);
      const second = await store.save(
        input({ host: '192.168.1.20', port: 25, security: 'none', acknowledgeUnencrypted: true }),
        'user:bob',
      );
      expect(second.unencryptedAcknowledgedBy).toBe('user:bob');
    });

    it('keeps the earlier acknowledgement while the host stays, and asks again for another host', async () => {
      const first = await store.save(relay({ acknowledgeUnencrypted: true }), 'user:ana');
      const again = await store.save(relay({ port: 2525 }), 'user:bob');
      expect(again.unencryptedAcknowledgedBy).toBe('user:ana');
      expect(again.unencryptedAcknowledgedAt).toEqual(first.unencryptedAcknowledgedAt);
      const error = await rejected(
        store.save(input({ host: '10.9.9.9', port: 25, security: 'none' }), 'user:bob'),
      );
      expect(error?.code).toBe('MAIL_UNENCRYPTED_NOT_ACKNOWLEDGED');
    });

    it('drops the acknowledgement when the server is encrypted again', async () => {
      await store.save(relay({ acknowledgeUnencrypted: true }), 'user:ana');
      const saved = await store.save(input(), 'user:ana');
      expect(saved.unencryptedAcknowledgedBy).toBeUndefined();
    });

    it.each([
      ['a public address', { host: '93.184.216.34' }],
      ['a name that resolves to a public address', { host: 'smtp.example.com' }],
      ['a name with one public address among private ones', { host: 'mixed.corp.test' }],
      ['a link-local address', { host: '169.254.169.254' }],
    ])('is refused for %s even when acknowledged', async (_name, over) => {
      const error = await rejected(
        store.save(relay({ ...over, acknowledgeUnencrypted: true }), 'user:admin'),
      );
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(await store.get()).toBeUndefined();
    });
  });

  describe('signing in with OAuth2', () => {
    const TENANT = '11111111-2222-3333-4444-555555555555';
    const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const microsoft = (over: Partial<OAuth2Input> = {}): OAuth2Input => ({
      transport: 'smtp-oauth2',
      provider: 'microsoft',
      method: 'client-credentials',
      mailbox: 'hub@contoso.com',
      tenantId: TENANT,
      clientId: CLIENT,
      clientSecret: 'cs-value',
      fromAddress: 'hub@contoso.com',
      ...over,
    });
    const googleToken = (over: Partial<OAuth2Input> = {}): OAuth2Input => ({
      transport: 'smtp-oauth2',
      provider: 'google',
      method: 'refresh-token',
      mailbox: 'me@gmail.com',
      clientId: 'id.apps.googleusercontent.com',
      clientSecret: 'gcs',
      refreshToken: 'rt-1',
      fromAddress: 'me@gmail.com',
      ...over,
    });
    const keyFile = (email = 'sa@p.iam.gserviceaccount.com') =>
      JSON.stringify({
        client_email: email,
        private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
        client_id: '1',
      });

    it('keeps the ids with the settings and the secret only in the secret store', async () => {
      const saved = await store.save(microsoft(), 'user:admin');
      expect(saved).toMatchObject({
        transport: 'smtp-oauth2',
        provider: 'microsoft',
        method: 'client-credentials',
        mailbox: 'hub@contoso.com',
        tenantId: TENANT,
        clientId: CLIENT,
      });
      expect(JSON.stringify(await raw())).not.toContain('cs-value');
      expect(await store.hasOAuth2Secret()).toBe(true);
      expect(JSON.parse((await store.oauth2Secret()) ?? '{}')).toEqual({
        clientSecret: 'cs-value',
      });
      expect(await secrets.info(MAIL_OAUTH2_SECRET)).toBeDefined();
    });

    it('keeps the saved secret when it is left out, and replaces it when sent', async () => {
      await store.save(googleToken(), 'user:admin');
      await store.save(
        googleToken({ refreshToken: undefined, clientSecret: undefined, fromName: 'Me' }),
        'user:admin',
      );
      expect(JSON.parse((await store.oauth2Secret()) ?? '{}')).toEqual({
        clientSecret: 'gcs',
        refreshToken: 'rt-1',
      });
      await store.save(
        googleToken({ refreshToken: 'rt-2', clientSecret: undefined }),
        'user:admin',
      );
      expect(JSON.parse((await store.oauth2Secret()) ?? '{}')).toEqual({
        clientSecret: 'gcs',
        refreshToken: 'rt-2',
      });
    });

    it('reads the email and the private key from a pasted service account key', async () => {
      const saved = await store.save(
        {
          transport: 'smtp-oauth2',
          provider: 'google',
          method: 'service-account',
          mailbox: 'hub@company.com',
          serviceAccountKey: keyFile(),
          fromAddress: 'hub@company.com',
        },
        'user:admin',
      );
      expect(saved).toMatchObject({ serviceAccountEmail: 'sa@p.iam.gserviceaccount.com' });
      expect(JSON.stringify(await raw())).not.toContain('PRIVATE KEY');
      expect(JSON.parse((await store.oauth2Secret()) ?? '{}')).toEqual({
        privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
      });
    });

    it('never mixes the credentials of one method into another', async () => {
      await store.save(microsoft(), 'user:admin');
      const error = await rejected(
        store.save(googleToken({ refreshToken: undefined }), 'user:admin'),
      );
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(error?.message).toMatch(/refreshToken: this sign-in needs it/);
      expect(JSON.parse((await store.oauth2Secret()) ?? '{}')).toEqual({
        clientSecret: 'cs-value',
      });
    });

    it.each([
      ['a tenant id that is not a GUID', { tenantId: 'contoso.com' }, /tenantId/],
      ['a client id that is not a GUID', { clientId: 'abc' }, /clientId/],
      ['a mailbox that is not an address', { mailbox: 'hub' }, /mailbox/],
      [
        'no client secret on the first save',
        { clientSecret: undefined },
        /clientSecret: this sign-in needs it/,
      ],
      [
        'a method the provider does not offer',
        { method: 'service-account' as const },
        /does not offer/,
      ],
    ])('refuses %s, and saves nothing', async (_name, over, message) => {
      const error = await rejected(store.save(microsoft(over), 'user:admin'));
      expect(error?.code).toBe('VALIDATION_FAILED');
      expect(error?.message).toMatch(message);
      expect(await store.get()).toBeUndefined();
      expect(await store.hasOAuth2Secret()).toBe(false);
    });

    it('refuses a service account key that is not a key file', async () => {
      const error = await rejected(
        store.save(
          {
            transport: 'smtp-oauth2',
            provider: 'google',
            method: 'service-account',
            mailbox: 'hub@company.com',
            serviceAccountKey: '{"hello":1}',
            fromAddress: 'hub@company.com',
          },
          'user:admin',
        ),
      );
      expect(error?.message).toMatch(/serviceAccountKey: paste the JSON key file/);
    });

    it('removes the password when switching to OAuth2, and the OAuth2 secret when switching back', async () => {
      await store.save(input({ username: 'mailer', password: 'pw' }), 'user:admin');
      await store.save(microsoft(), 'user:admin');
      expect(await store.hasPassword()).toBe(false);
      expect(await store.hasOAuth2Secret()).toBe(true);
      await store.save(input({ username: 'mailer', password: 'pw' }), 'user:admin');
      expect(await store.hasOAuth2Secret()).toBe(false);
      expect(await store.hasPassword()).toBe(true);
    });

    it('removes the secret together with the settings', async () => {
      await store.save(microsoft(), 'user:admin');
      expect(await store.remove()).toBe(true);
      expect(await store.hasOAuth2Secret()).toBe(false);
      expect(await store.get()).toBeUndefined();
    });
  });

  describe('recording a test', () => {
    const pass = (over: Record<string, unknown> = {}) => ({
      ok: true,
      by: 'user:ana',
      at: new Date('2026-11-20T09:30:00Z'),
      to: 'bob@acme.com',
      ...over,
    });

    it('keeps the result with the settings it was for', async () => {
      const saved = await store.save(input(), 'user:admin');
      expect(await store.recordTest(pass(), saved.updatedAt)).toBe(true);
      expect((await store.get())?.lastTest).toEqual(pass());
      const failed = pass({ ok: false, error: { code: 'MAIL_TLS_FAILED', message: 'It failed' } });
      expect(await store.recordTest(failed, saved.updatedAt)).toBe(true);
      expect((await store.get())?.lastTest).toEqual(failed);
    });

    it('records nothing for settings that were saved since, or that are gone', async () => {
      const first = await store.save(input(), 'user:admin');
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.save(input({ port: 2525 }), 'user:admin');
      expect(await store.recordTest(pass(), first.updatedAt)).toBe(false);
      expect((await store.get())?.lastTest).toBeUndefined();
      await store.remove();
      expect(await store.recordTest(pass(), first.updatedAt)).toBe(false);
    });

    it('is cleared by saving, with either transport, and a stored result still reads', async () => {
      const saved = await store.save(input(), 'user:admin');
      await store.recordTest(pass(), saved.updatedAt);
      const again = await store.save(input(), 'user:admin');
      expect(again.lastTest).toBeUndefined();
      expect(JSON.stringify(await raw())).not.toContain('lastTest');
    });
  });
});
