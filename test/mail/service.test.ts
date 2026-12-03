import type { Db, MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../../src/audit/audit-log.js';
import { createMongoClient } from '../../src/db/mongo.js';
import { createLogger } from '../../src/lib/logger.js';
import { createMailService, type MailService } from '../../src/mail/service.js';
import { renderCredentialsMessage, SIGNATURE } from '../../src/mail/templates.js';
import { MailSettingsStore, type SmtpInput } from '../../src/mail/settings.js';
import {
  EmailNotConfiguredError,
  MailSendError,
  type MailMessage,
  type MailSender,
  type MailTransportFactory,
} from '../../src/mail/types.js';
import { generateKey, keyRingFrom } from '../../src/secrets/crypto.js';
import { SecretStore } from '../../src/secrets/store.js';
import { emptyDatabase } from '../helpers/mongo.js';

const ctx = { actor: 'user:admin', requestId: 'req-1', ip: '203.0.113.7' };
const input = (over: Partial<SmtpInput> = {}): SmtpInput => ({
  transport: 'smtp',
  host: 'smtp.example.com',
  port: 587,
  security: 'starttls',
  username: 'mailer',
  password: 'correct horse battery',
  fromAddress: 'hub@example.com',
  fromName: 'The Hub',
  ...over,
});

describe('the mail service', () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let service: MailService;
  let store: MailSettingsStore;
  let duringSend: (() => Promise<unknown>) | undefined;
  let sent: { message: MailMessage; from: MailSender }[];
  let built: { host: string; password: string | undefined }[];
  let failWith: MailSendError | undefined;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    client = createMongoClient(replSet.getUri());
  }, 180_000);

  afterAll(async () => {
    await client.close();
    await replSet.stop();
  });

  beforeEach(async () => {
    db = client.db('mail-service');
    await emptyDatabase(db);
    sent = [];
    built = [];
    failWith = undefined;
    duringSend = undefined;
    const factory: MailTransportFactory = (settings, password) => {
      built.push({ host: settings.transport === 'smtp' ? settings.host : '', password });
      return {
        send: async (message, from) => {
          await duringSend?.();
          if (failWith !== undefined) throw failWith;
          sent.push({ message, from });
        },
        verify: () => Promise.resolve(),
      };
    };
    const secrets = await SecretStore.open(
      db,
      keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
    );
    store = new MailSettingsStore(db, secrets);
    service = createMailService({
      store,
      audit: new AuditLog(db),
      logger: createLogger('silent'),
      publicUrl: 'https://hub.example.com',
      transports: { smtp: factory, 'smtp-oauth2': factory },
    });
  });

  const audit = async () => await db.collection('audit_log').find().sort({ at: 1 }).toArray();

  describe('settings', () => {
    it('has none at first', async () => {
      expect(await service.settings()).toBeUndefined();
    });

    it('saves, and shows whether a password is saved but never the password', async () => {
      const saved = await service.save(input(), ctx);
      expect(saved).toMatchObject({
        host: 'smtp.example.com',
        username: 'mailer',
        hasPassword: true,
      });
      expect(JSON.stringify(saved)).not.toContain('correct horse');
      expect(await service.settings()).toEqual(saved);
    });

    it('says there is no password when no login is set', async () => {
      expect(
        (await service.save(input({ username: null, password: undefined }), ctx)).hasPassword,
      ).toBe(false);
    });

    it('records the change in the audit log without the password', async () => {
      await service.save(input(), ctx);
      const [entry] = await audit();
      expect(entry).toMatchObject({
        actor: 'user:admin',
        action: 'settings.email-update',
        target: { type: 'settings', id: 'email' },
        outcome: 'succeeded',
      });
      expect(entry?.details).toMatchObject({
        after: { host: 'smtp.example.com', login: true, passwordChanged: true },
      });
      expect(JSON.stringify(await audit())).not.toContain('correct horse');
    });

    it('records a refused save as a failed attempt', async () => {
      await expect(service.save(input({ host: '169.254.169.254' }), ctx)).rejects.toThrow();
      expect((await audit())[0]).toMatchObject({
        outcome: 'failed',
        error: { code: 'VALIDATION_FAILED' },
      });
    });

    it('removes them, once', async () => {
      await service.save(input(), ctx);
      expect(await service.remove(ctx)).toBe(true);
      expect(await service.settings()).toBeUndefined();
      expect(await service.remove(ctx)).toBe(false);
      expect((await audit()).map((e) => String(e['action']))).toEqual([
        'settings.email-update',
        'settings.email-remove',
      ]);
    });
  });

  describe('test message', () => {
    it('is sent with the saved settings and password to the address asked', async () => {
      await service.save(input(), ctx);
      expect(await service.test('bob@acme.com', ctx)).toEqual({ ok: true });
      expect(built).toEqual([{ host: 'smtp.example.com', password: 'correct horse battery' }]);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.message).toMatchObject({
        to: 'bob@acme.com',
        subject: 'Cross-Repo AI Review: test message',
      });
      expect(sent[0]?.message.text).toContain('https://hub.example.com');
      expect(sent[0]?.message.text.endsWith(`\n\n${SIGNATURE}`)).toBe(true);
      expect(sent[0]?.message.html.endsWith(`<p>${SIGNATURE}</p>`)).toBe(true);
      expect(sent[0]?.from).toEqual({ address: 'hub@example.com', name: 'The Hub' });
    });

    it('does not pass a password to a server with no login', async () => {
      await service.save(input({ username: null, password: undefined }), ctx);
      await service.test('bob@acme.com', ctx);
      expect(built[0]?.password).toBeUndefined();
    });

    it('reports a failure as an answer, not an error, with a reason that is safe to show', async () => {
      await service.save(input(), ctx);
      failWith = new MailSendError({
        code: 'MAIL_AUTH_FAILED',
        message: 'The mail server refused the username or password (535 bad)',
      });
      expect(await service.test('bob@acme.com', ctx)).toEqual({
        ok: false,
        error: {
          code: 'MAIL_AUTH_FAILED',
          message: 'The mail server refused the username or password (535 bad)',
        },
      });
    });

    it('turns an error it does not know into a generic reason', async () => {
      await service.save(input(), ctx);
      const transport = createMailService({
        store: new MailSettingsStore(
          db,
          await SecretStore.open(
            db,
            keyRingFrom({ encryptionKey: generateKey(), previousKeys: [] }),
          ),
        ),
        audit: new AuditLog(db),
        logger: createLogger('silent'),
        publicUrl: 'https://hub.example.com',
        transports: {
          'smtp-oauth2': () => ({ send: () => Promise.resolve(), verify: () => Promise.resolve() }),
          smtp: () => ({
            send: () => Promise.reject(new Error('connect to 10.0.0.9 with password hunter2')),
            verify: () => Promise.resolve(),
          }),
        },
      });
      // The password above belongs to another key ring, so settings are saved again here.
      await transport.save(input({ username: null, password: undefined }), ctx);
      const result = await transport.test('bob@acme.com', ctx);
      expect(result).toEqual({
        ok: false,
        error: { code: 'MAIL_FAILED', message: 'The message could not be sent' },
      });
      expect(JSON.stringify(result)).not.toContain('hunter2');
    });

    it('is recorded in the audit log with the address and the outcome', async () => {
      await service.save(input(), ctx);
      await service.test('bob@acme.com', ctx);
      const entries = await audit();
      expect(entries[1]).toMatchObject({
        action: 'settings.email-test',
        outcome: 'succeeded',
        details: { to: 'bob@acme.com' },
      });
    });

    it('needs settings first', async () => {
      await expect(service.test('bob@acme.com', ctx)).rejects.toBeInstanceOf(
        EmailNotConfiguredError,
      );
      expect(sent).toHaveLength(0);
    });
  });

  describe('what the last test said', () => {
    it('is never tested at first', async () => {
      expect(await service.save(input(), ctx)).not.toHaveProperty('lastTest');
    });

    it('records a passed test with who, when and where it went, and shows it with the settings', async () => {
      await service.save(input(), ctx);
      const before = Date.now();
      await service.test('bob@acme.com', { ...ctx, actor: 'user:ana@acme.com' });
      const shown = await service.settings();
      expect(shown?.lastTest).toMatchObject({
        ok: true,
        by: 'user:ana@acme.com',
        to: 'bob@acme.com',
      });
      expect(shown?.lastTest).not.toHaveProperty('error');
      expect(shown?.lastTest?.at.getTime()).toBeGreaterThanOrEqual(before);
    });

    it('records a failed test with the reason, in the words that are safe to show', async () => {
      await service.save(input(), ctx);
      failWith = new MailSendError({
        code: 'MAIL_AUTH_FAILED',
        message: 'The mail server refused the username or password (535 bad)',
      });
      await service.test('bob@acme.com', ctx);
      expect((await service.settings())?.lastTest).toMatchObject({
        ok: false,
        to: 'bob@acme.com',
        error: {
          code: 'MAIL_AUTH_FAILED',
          message: 'The mail server refused the username or password (535 bad)',
        },
      });
    });

    it('is replaced by the next test, so a fixed config shows as passed', async () => {
      await service.save(input(), ctx);
      failWith = new MailSendError({
        code: 'MAIL_TIMEOUT',
        message: 'The mail server did not answer in time',
      });
      await service.test('bob@acme.com', ctx);
      failWith = undefined;
      await service.test('bob@acme.com', ctx);
      const last = (await service.settings())?.lastTest;
      expect(last?.ok).toBe(true);
      expect(last).not.toHaveProperty('error');
    });

    it('is cleared when the settings are saved again, so a changed config has to pass again', async () => {
      await service.save(input(), ctx);
      await service.test('bob@acme.com', ctx);
      expect((await service.settings())?.lastTest?.ok).toBe(true);
      const saved = await service.save(input({ port: 2525 }), ctx);
      expect(saved).not.toHaveProperty('lastTest');
      expect(await service.settings()).not.toHaveProperty('lastTest');
    });

    it('is cleared when the sign-in changes to OAuth2 too', async () => {
      await service.save(input(), ctx);
      await service.test('bob@acme.com', ctx);
      const saved = await service.save(
        {
          transport: 'smtp-oauth2',
          provider: 'microsoft',
          method: 'client-credentials',
          mailbox: 'hub@contoso.com',
          tenantId: '11111111-2222-3333-4444-555555555555',
          clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          clientSecret: 'cs',
          fromAddress: 'hub@contoso.com',
        },
        ctx,
      );
      expect(saved).not.toHaveProperty('lastTest');
      await service.test('bob@acme.com', ctx);
      expect((await service.settings())?.lastTest?.ok).toBe(true);
    });

    it('is not recorded for settings that were saved while the test ran', async () => {
      await service.save(input(), ctx);
      duringSend = () => service.save(input({ port: 2525 }), ctx);
      expect(await service.test('bob@acme.com', ctx)).toEqual({ ok: true });
      expect(await service.settings()).not.toHaveProperty('lastTest');
    });

    it('does not change the answer when it cannot be recorded', async () => {
      await service.save(input(), ctx);
      vi.spyOn(store, 'recordTest').mockRejectedValueOnce(new Error('db down'));
      expect(await service.test('bob@acme.com', ctx)).toEqual({ ok: true });
      expect(await service.settings()).not.toHaveProperty('lastTest');
    });

    it('is gone with the settings', async () => {
      await service.save(input(), ctx);
      await service.test('bob@acme.com', ctx);
      await service.remove(ctx);
      await service.save(input(), ctx);
      expect(await service.settings()).not.toHaveProperty('lastTest');
    });
  });

  describe('sending for the hub', () => {
    const message: MailMessage = { to: 'new@acme.com', subject: 's', text: 't', html: '<p>h</p>' };

    it('sends with the saved settings', async () => {
      await service.save(input(), ctx);
      await service.send(message);
      expect(sent[0]).toEqual({
        message: { ...message, text: `t\n\n${SIGNATURE}`, html: `<p>h</p>\n<p>${SIGNATURE}</p>` },
        from: { address: 'hub@example.com', name: 'The Hub' },
      });
    });

    it('ends every message with the signature, in the text and in the HTML, exactly once', async () => {
      await service.save(input(), ctx);
      const welcome = renderCredentialsMessage({
        kind: 'welcome',
        to: 'new@acme.com',
        username: 'new@acme.com',
        temporaryPassword: 'pw-0123456789abcdef',
        signInUrl: 'https://hub.example.com',
        expiresAt: new Date('2026-11-13T10:00:00Z'),
      });
      await service.send(welcome);
      await service.send({ ...welcome, subject: 'again' });
      for (const { message: sentMessage } of sent) {
        expect(sentMessage.text.endsWith(`\n\n${SIGNATURE}`)).toBe(true);
        expect(sentMessage.html.endsWith(`\n<p>${SIGNATURE}</p>`)).toBe(true);
        expect(sentMessage.text.split(SIGNATURE)).toHaveLength(2);
        expect(sentMessage.html.split(SIGNATURE)).toHaveLength(2);
      }
      expect(sent).toHaveLength(2);
    });

    it('says email is not set up, with a 409, when there are no settings', async () => {
      const error = await service.send(message).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(EmailNotConfiguredError);
      expect(error).toMatchObject({ code: 'EMAIL_NOT_CONFIGURED', status: 409 });
    });

    it('lets a failure through, as EMAIL_SEND_FAILED with a 502, so the caller can undo what it did', async () => {
      await service.save(input(), ctx);
      failWith = new MailSendError({
        code: 'MAIL_TIMEOUT',
        message: 'The mail server did not answer in time',
      });
      await expect(service.send(message)).rejects.toMatchObject({
        code: 'EMAIL_SEND_FAILED',
        status: 502,
      });
    });
  });

  describe('signing in with OAuth2', () => {
    const microsoft = {
      transport: 'smtp-oauth2' as const,
      provider: 'microsoft' as const,
      method: 'client-credentials' as const,
      mailbox: 'hub@contoso.com',
      tenantId: '11111111-2222-3333-4444-555555555555',
      clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      clientSecret: 'cs-value-never-shown',
      fromAddress: 'hub@contoso.com',
    };

    it('shows the provider, its fixed server and whether a secret is saved, never the secret', async () => {
      const saved = await service.save(microsoft, ctx);
      expect(saved).toMatchObject({
        transport: 'smtp-oauth2',
        provider: 'microsoft',
        mailbox: 'hub@contoso.com',
        host: 'smtp.office365.com',
        port: 587,
        security: 'starttls',
        hasSecret: true,
        hasPassword: false,
      });
      expect(JSON.stringify(saved)).not.toContain('cs-value-never-shown');
      expect(await service.settings()).toEqual(saved);
    });

    it('records the change in the audit log without any secret', async () => {
      await service.save(microsoft, ctx);
      const [entry] = await audit();
      expect(entry).toMatchObject({
        action: 'settings.email-update',
        details: {
          after: {
            transport: 'smtp-oauth2',
            provider: 'microsoft',
            mailbox: 'hub@contoso.com',
            secretChanged: true,
          },
        },
      });
      expect(JSON.stringify(await audit())).not.toContain('cs-value-never-shown');
    });

    it('builds the transport from the saved secret when a test mail is sent', async () => {
      await service.save(microsoft, ctx);
      await service.test('bob@acme.com', ctx);
      expect(JSON.parse(built.at(-1)?.password ?? '{}')).toEqual({
        clientSecret: 'cs-value-never-shown',
      });
    });
  });
});
