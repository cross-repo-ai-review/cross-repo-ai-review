import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../src/auth/roles.js';
import type { AuthService } from '../../src/auth/service.js';
import type { SessionView } from '../../src/auth/sessions.js';
import {
  type MailService,
  type MailSettingsView,
  type MailTestResult,
} from '../../src/mail/service.js';
import { EmailNotConfiguredError } from '../../src/mail/types.js';
import { createTestApp } from '../helpers/app.js';

const PUBLIC = 'http://localhost:3000';
const TOKEN = 'settings-admin-token-0123456789-abcdef';
const CSRF = 'csrf-token-of-the-session-0123456789';
const PASSWORD = 'never-in-a-response-9876';

const saved: MailSettingsView = {
  transport: 'smtp',
  host: 'smtp.example.com',
  port: 587,
  security: 'starttls',
  username: 'mailer',
  fromAddress: 'hub@example.com',
  fromName: 'The Hub',
  hasPassword: true,
  hasSecret: false,
  updatedAt: new Date('2026-11-10T10:00:00Z'),
  updatedBy: 'user:admin',
};
const body = {
  transport: 'smtp',
  host: 'smtp.example.com',
  port: 587,
  security: 'starttls',
  username: 'mailer',
  password: PASSWORD,
  fromAddress: 'hub@example.com',
  fromName: 'The Hub',
};
const session = (role: Role, over: Partial<SessionView> = {}): SessionView => ({
  sub: 'u-1',
  username: 'alice@acme.com',
  email: 'alice@acme.com',
  role,
  mustChangePassword: false,
  csrfToken: CSRF,
  createdAt: new Date('2026-11-01T10:00:00Z'),
  expiresAt: new Date('2026-11-01T18:00:00Z'),
  ...over,
});

describe('email settings API', () => {
  let sessions: Map<string, SessionView>;
  let calls: { method: string; args: unknown[] }[];
  let current: MailSettingsView | undefined;
  let testResult: MailTestResult;

  const auth: AuthService = {
    signIn: () => Promise.reject(new Error('unused')),
    changePassword: () => Promise.reject(new Error('unused')),
    session: (id) => Promise.resolve(id === undefined ? undefined : sessions.get(id)),
    logout: () => Promise.resolve(),
  };
  const mail: MailService = {
    settings: () => Promise.resolve(current),
    save: (input, ctx) => {
      calls.push({ method: 'save', args: [input, ctx] });
      return Promise.resolve(saved);
    },
    remove: (ctx) => {
      calls.push({ method: 'remove', args: [ctx] });
      return Promise.resolve(current !== undefined);
    },
    test: (to, ctx) => {
      calls.push({ method: 'test', args: [to, ctx] });
      if (current === undefined) return Promise.reject(new EmailNotConfiguredError());
      return Promise.resolve(testResult);
    },
    send: () => Promise.reject(new Error('unused')),
  };
  const app = () => createTestApp({ mail, auth, config: { publicUrl: PUBLIC, adminToken: TOKEN } });
  const as = (id: string) => ({ Cookie: `crr_session=${id}` });
  const change = { 'X-CSRF-Token': CSRF, Origin: PUBLIC };
  const admin = { ...as('admin'), ...change };

  beforeEach(() => {
    calls = [];
    current = saved;
    testResult = { ok: true };
    sessions = new Map([
      ['viewer', session('viewer')],
      ['auditor', session('auditor')],
      ['admin', session('admin')],
      ['temp-admin', session('admin', { mustChangePassword: true })],
    ]);
  });

  const endpoints = [
    { method: 'get', path: '/api/v1/settings/email', ok: 200 },
    { method: 'put', path: '/api/v1/settings/email', body, ok: 200 },
    { method: 'delete', path: '/api/v1/settings/email', ok: 204 },
    { method: 'post', path: '/api/v1/settings/email/test', body: { to: 'bob@acme.com' }, ok: 200 },
  ] as const;
  const send = (e: (typeof endpoints)[number], headers: Record<string, string>) => {
    const r = request(app())[e.method](e.path).set(headers);
    return 'body' in e ? r.send(e.body) : r;
  };

  describe('who may use it', () => {
    it.each(endpoints)('needs credentials for $method $path', async (e) => {
      expect((await send(e, {})).status).toBe(401);
      expect(calls).toEqual([]);
    });

    it.each(endpoints)(
      'is for admins only: a viewer and an auditor are refused $method $path',
      async (e) => {
        for (const id of ['viewer', 'auditor']) {
          const res = await send(e, { ...as(id), ...change });
          expect(res.status, id).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it.each(endpoints)('lets an admin $method $path', async (e) => {
      expect((await send(e, admin)).status).toBe(e.ok);
    });

    it.each(endpoints)('lets the admin token $method $path, with no CSRF token', async (e) => {
      expect((await send(e, { Authorization: `Bearer ${TOKEN}` })).status).toBe(e.ok);
    });

    it.each(endpoints.filter((e) => e.method !== 'get'))(
      'checks the CSRF token and origin of an admin session for $method $path',
      async (e) => {
        for (const headers of [
          as('admin'),
          { ...as('admin'), 'X-CSRF-Token': CSRF },
          { ...as('admin'), Origin: PUBLIC },
        ]) {
          const res = await send(e, headers);
          expect(res.status).toBe(403);
          expect(res.body).toMatchObject({ error: { code: 'CSRF_REJECTED' } });
        }
        expect(calls).toEqual([]);
      },
    );

    it.each(endpoints)(
      'is closed to an admin who must still choose a password: $method $path',
      async (e) => {
        const res = await send(e, { ...as('temp-admin'), ...change });
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ error: { code: 'PASSWORD_CHANGE_REQUIRED' } });
        expect(calls).toEqual([]);
      },
    );
  });

  describe('GET', () => {
    it('shows the settings and whether a password is saved, never the password', async () => {
      const res = await request(app()).get('/api/v1/settings/email').set(admin);
      expect(res.body).toEqual({
        transport: 'smtp',
        host: 'smtp.example.com',
        port: 587,
        security: 'starttls',
        username: 'mailer',
        fromAddress: 'hub@example.com',
        fromName: 'The Hub',
        hasPassword: true,
        hasSecret: false,
        updatedAt: '2026-11-10T10:00:00.000Z',
        updatedBy: 'user:admin',
      });
    });

    it('shows the last test with the settings, the time as text, and nothing when it was never tested', async () => {
      current = {
        ...saved,
        lastTest: {
          ok: false,
          by: 'user:ana@acme.com',
          at: new Date('2026-11-20T09:30:00Z'),
          to: 'bob@acme.com',
          error: { code: 'MAIL_TIMEOUT', message: 'The mail server did not answer in time' },
        },
      };
      const shown = await request(app()).get('/api/v1/settings/email').set(admin);
      expect(shown.body).toMatchObject({
        lastTest: {
          ok: false,
          by: 'user:ana@acme.com',
          at: '2026-11-20T09:30:00.000Z',
          to: 'bob@acme.com',
          error: { code: 'MAIL_TIMEOUT', message: 'The mail server did not answer in time' },
        },
      });
      current = saved;
      const untested = await request(app()).get('/api/v1/settings/email').set(admin);
      expect(untested.body).not.toHaveProperty('lastTest');
    });

    it('answers 404 EMAIL_NOT_CONFIGURED when nothing is saved', async () => {
      current = undefined;
      const res = await request(app()).get('/api/v1/settings/email').set(admin);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'EMAIL_NOT_CONFIGURED' } });
    });
  });

  describe('PUT', () => {
    it('passes the settings and the password on, with who asked', async () => {
      const res = await request(app())
        .put('/api/v1/settings/email')
        .set(admin)
        .send({ ...body, reason: 'new relay' });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args[0]).toMatchObject({
        host: 'smtp.example.com',
        password: PASSWORD,
        username: 'mailer',
      });
      expect(calls[0]?.args[0]).not.toHaveProperty('reason');
      expect(calls[0]?.args[1]).toMatchObject({
        actor: 'user:alice@acme.com',
        reason: 'new relay',
      });
    });

    it('passes the authority and the acknowledgement on, and returns what was acknowledged', async () => {
      current = {
        ...saved,
        security: 'none',
        caCertificate: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
        unencryptedAcknowledgedBy: 'user:ana',
        unencryptedAcknowledgedAt: new Date('2026-11-12T09:00:00Z'),
      };
      const res = await request(app())
        .put('/api/v1/settings/email')
        .set(admin)
        .send({ ...body, caCertificate: 'pem', acknowledgeUnencrypted: true });
      expect(res.status).toBe(200);
      expect(calls[0]?.args[0]).toMatchObject({
        caCertificate: 'pem',
        acknowledgeUnencrypted: true,
      });
      const shown = await request(app()).get('/api/v1/settings/email').set(admin);
      expect((shown.body as { caCertificate: string }).caCertificate).toContain(
        'BEGIN CERTIFICATE',
      );
      expect(shown.body).toMatchObject({
        unencryptedAcknowledgedBy: 'user:ana',
        unencryptedAcknowledgedAt: '2026-11-12T09:00:00.000Z',
      });
    });

    describe('with OAuth2', () => {
      const oauth = {
        transport: 'smtp-oauth2',
        provider: 'microsoft',
        method: 'client-credentials',
        mailbox: 'hub@contoso.com',
        tenantId: '11111111-2222-3333-4444-555555555555',
        clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        clientSecret: 'cs-value',
        fromAddress: 'hub@contoso.com',
      };

      it('passes the OAuth2 settings and the secret on', async () => {
        const res = await request(app()).put('/api/v1/settings/email').set(admin).send(oauth);
        expect(res.status).toBe(200);
        expect(calls[0]?.args[0]).toMatchObject({
          transport: 'smtp-oauth2',
          provider: 'microsoft',
          clientSecret: 'cs-value',
        });
      });

      it('shows the provider fields and whether a secret is saved, never the secret', async () => {
        current = {
          ...saved,
          transport: 'smtp-oauth2',
          provider: 'microsoft',
          method: 'client-credentials',
          mailbox: 'hub@contoso.com',
          tenantId: oauth.tenantId,
          clientId: oauth.clientId,
          host: 'smtp.office365.com',
          hasPassword: false,
          hasSecret: true,
        };
        const res = await request(app()).get('/api/v1/settings/email').set(admin);
        expect(res.body).toMatchObject({
          transport: 'smtp-oauth2',
          provider: 'microsoft',
          mailbox: 'hub@contoso.com',
          hasSecret: true,
        });
        expect(JSON.stringify(res.body)).not.toContain('cs-value');
      });

      it.each([
        ['a tenant id that is not a GUID', { ...oauth, tenantId: 'contoso.com' }],
        ['an unknown provider', { ...oauth, provider: 'yahoo' }],
        ['an unknown method', { ...oauth, method: 'password' }],
        ['a mailbox that is not an address', { ...oauth, mailbox: 'hub' }],
        ['a field of the SMTP form', { ...oauth, host: 'smtp.example.com' }],
        ['an empty secret', { ...oauth, clientSecret: '' }],
        ['an unknown transport', { ...oauth, transport: 'graph' }],
      ])('refuses %s with 400', async (_label, payload) => {
        const res = await request(app()).put('/api/v1/settings/email').set(admin).send(payload);
        expect(res.status).toBe(400);
        expect(calls).toEqual([]);
      });
    });

    it('never puts the password in the response', async () => {
      const res = await request(app()).put('/api/v1/settings/email').set(admin).send(body);
      expect(JSON.stringify(res.body) + JSON.stringify(res.headers)).not.toContain(PASSWORD);
    });

    it('accepts a null login and a missing password', async () => {
      const rest: Partial<typeof body> = { ...body };
      delete rest.password;
      const res = await request(app())
        .put('/api/v1/settings/email')
        .set(admin)
        .send({ ...rest, username: null, fromName: null });
      expect(res.status).toBe(200);
    });

    it.each([
      ['an unknown field', { ...body, extra: 1 }],
      ['an unknown transport', { ...body, transport: 'sendgrid' }],
      ['no host', { ...body, host: undefined }],
      ['a port of 0', { ...body, port: 0 }],
      ['a port past 65535', { ...body, port: 65_536 }],
      ['a port that is text', { ...body, port: '587' }],
      ['an unknown security mode', { ...body, security: 'ssl' }],
      ['a sender that is not an address', { ...body, fromAddress: 'not an address' }],
      ['a name with a line break', { ...body, fromName: 'Hub\r\nBcc: x@evil.example' }],
      ['a username with a line break', { ...body, username: 'a\nb' }],
      ['an empty password', { ...body, password: '' }],
      ['an overlong host', { ...body, host: 'a'.repeat(254) }],
      ['an empty authority', { ...body, caCertificate: '' }],
      ['an authority that is not text', { ...body, caCertificate: 5 }],
      ['an acknowledgement that is not true or false', { ...body, acknowledgeUnencrypted: 'yes' }],
    ])('refuses %s with 400', async (_label, payload) => {
      const res = await request(app()).put('/api/v1/settings/email').set(admin).send(payload);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(calls).toEqual([]);
    });
  });

  describe('DELETE', () => {
    it('removes the settings with 204', async () => {
      const res = await request(app()).delete('/api/v1/settings/email?reason=retired').set(admin);
      expect(res.status).toBe(204);
      expect(calls[0]?.args[0]).toMatchObject({ reason: 'retired' });
    });

    it('answers 404 when nothing was saved', async () => {
      current = undefined;
      const res = await request(app()).delete('/api/v1/settings/email').set(admin);
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'EMAIL_NOT_CONFIGURED' } });
    });
  });

  describe('POST /test', () => {
    it('answers ok when the message was sent', async () => {
      const res = await request(app())
        .post('/api/v1/settings/email/test')
        .set(admin)
        .send({ to: 'bob@acme.com' });
      expect(res.body).toEqual({ ok: true });
      expect(calls[0]?.args[0]).toBe('bob@acme.com');
    });

    it('answers 200 with the reason when the server could not be used', async () => {
      testResult = {
        ok: false,
        error: {
          code: 'MAIL_AUTH_FAILED',
          message: 'The mail server refused the username or password',
        },
      };
      const res = await request(app())
        .post('/api/v1/settings/email/test')
        .set(admin)
        .send({ to: 'bob@acme.com' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(testResult);
    });

    it('answers 409 when no settings are saved', async () => {
      current = undefined;
      const res = await request(app())
        .post('/api/v1/settings/email/test')
        .set(admin)
        .send({ to: 'bob@acme.com' });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: { code: 'EMAIL_NOT_CONFIGURED' } });
    });

    it.each([
      ['no address', {}],
      ['an address that is not one', { to: 'bob' }],
      ['an address with a line break', { to: 'bob@acme.com\r\nBcc: x@evil.example' }],
      ['an unknown field', { to: 'bob@acme.com', cc: 'x@y.z' }],
    ])('refuses %s with 400', async (_label, payload) => {
      const res = await request(app()).post('/api/v1/settings/email/test').set(admin).send(payload);
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    });
  });
});
