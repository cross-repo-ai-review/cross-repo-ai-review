import { afterEach, describe, expect, it } from 'vitest';
import { createSmtpTransport, describeFailure } from '../../src/mail/smtp.js';
import { MailSendError, type MailMessage, type SmtpSettings } from '../../src/mail/types.js';
import { makeTestCa } from '../helpers/test-ca.js';
import { startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from '../helpers/fake-smtp.js';

const message: MailMessage = {
  to: 'bob@acme.com',
  subject: 'Hello <b>Bob</b>',
  text: 'plain body',
  html: '<p>html body</p>',
};
const from = { address: 'hub@acme.com', name: 'The Hub' };

describe('the SMTP transport', () => {
  const servers: FakeSmtp[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });

  const serve = async (options?: FakeSmtpOptions) => {
    const server = await startFakeSmtp(options);
    servers.push(server);
    return server;
  };
  const settings = (server: FakeSmtp, over: Partial<SmtpSettings> = {}): SmtpSettings => ({
    transport: 'smtp',
    host: '127.0.0.1',
    port: server.port,
    security: 'none',
    fromAddress: 'hub@acme.com',
    ...over,
  });
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MailSendError);
    return (error as MailSendError).failure;
  };

  describe('sending', () => {
    it('delivers the message to the server with both bodies, the sender and the recipient', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server), undefined).send(message, from);
      expect(server.mails).toHaveLength(1);
      const [mail] = server.mails;
      expect(mail?.from).toContain('hub@acme.com');
      expect(mail?.to).toEqual(['<bob@acme.com>']);
      expect(mail?.data).toContain('plain body');
      expect(mail?.data).toContain('<p>html body</p>');
      expect(mail?.data).toMatch(/Subject: Hello <b>Bob<\/b>/);
      expect(mail?.data).toMatch(/From: "?The Hub"? <hub@acme.com>/);
    });

    it('logs in with the saved username and password', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server, { username: 'mailer' }), 's3cret pass').send(
        message,
        from,
      );
      expect(server.mails[0]).toMatchObject({ authUser: 'mailer', authPass: 's3cret pass' });
    });

    it('does not log in when there is no username', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server), 'ignored').send(message, from);
      expect(server.transcript.some((l) => /^AUTH/i.test(l))).toBe(false);
    });

    it('cannot be made to add headers through the subject or the name', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server), undefined).send(
        { ...message, subject: 'Hi\r\nBcc: attacker@evil.example' },
        { address: 'hub@acme.com', name: 'Hub\r\nBcc: attacker@evil.example' },
      );
      const headers = (server.mails[0]?.data ?? '').split('\r\n\r\n')[0] ?? '';
      expect(headers).not.toMatch(/^Bcc:/im);
      expect(server.mails[0]?.to).toEqual(['<bob@acme.com>']);
    });
  });

  describe('failing, in words that are safe to show', () => {
    it("says the login was refused, with the server's own short answer", async () => {
      const server = await serve({ rejectAuth: true });
      const f = await failure(
        createSmtpTransport(settings(server, { username: 'mailer' }), 'pw').send(message, from),
      );
      expect(f.code).toBe('MAIL_AUTH_FAILED');
      expect(f.message).toContain('535');
      expect(f.message).not.toContain('pw');
    });

    it('says the message was not accepted when the recipient is refused', async () => {
      const server = await serve({ rejectRcpt: true });
      const f = await failure(createSmtpTransport(settings(server), undefined).send(message, from));
      expect(f.code).toBe('MAIL_REJECTED');
      expect(f.message).toContain('550');
    });

    it('says it could not connect when nothing listens', async () => {
      const server = await serve();
      const port = server.port;
      await server.close();
      servers.splice(0);
      const f = await failure(
        createSmtpTransport({ ...settings(server), port }, undefined, { retryDelaysMs: [] }).send(
          message,
          from,
        ),
      );
      expect(f.code).toBe('MAIL_CONNECTION_FAILED');
    });

    it('gives up on a server that never answers', async () => {
      const server = await serve({ silent: true });
      const started = Date.now();
      const f = await failure(
        createSmtpTransport(settings(server), undefined, { timeoutMs: 300 }).send(message, from),
      );
      expect(f.code).toBe('MAIL_TIMEOUT');
      expect(Date.now() - started).toBeLessThan(3_000);
    });

    it('never sends the login over a connection that cannot be encrypted when STARTTLS is required', async () => {
      const server = await serve();
      const f = await failure(
        createSmtpTransport(
          settings(server, { security: 'starttls', username: 'mailer' }),
          'pw',
        ).send(message, from),
      );
      expect(['MAIL_TLS_FAILED', 'MAIL_FAILED', 'MAIL_CONNECTION_FAILED']).toContain(f.code);
      expect(server.transcript.some((l) => /^AUTH/i.test(l))).toBe(false);
      expect(server.mails).toHaveLength(0);
    });

    it('does not talk plain to a server when the mode is TLS from the start', async () => {
      const server = await serve();
      const f = await failure(
        createSmtpTransport(settings(server, { security: 'tls' }), undefined, {
          timeoutMs: 1_000,
        }).send(message, from),
      );
      expect(f.code).not.toBe('MAIL_AUTH_FAILED');
      expect(server.mails).toHaveLength(0);
    });
  });

  describe('where it connects', () => {
    it('refuses a metadata address before opening a connection', async () => {
      const f = await failure(
        createSmtpTransport(
          { ...settings({ port: 25 } as FakeSmtp), host: '169.254.169.254', port: 25 },
          undefined,
        ).send(message, from),
      );
      expect(f.code).toBe('MAIL_HOST_NOT_ALLOWED');
    });

    it('connects to the address it checked, not to whatever the name says later', async () => {
      const server = await serve();
      let asked = 0;
      await createSmtpTransport(settings(server, { host: 'mail.example.test' }), undefined, {
        resolve: () => {
          asked += 1;
          return Promise.resolve(['127.0.0.1']);
        },
      }).send(message, from);
      expect(asked).toBe(1);
      expect(server.mails).toHaveLength(1);
    });

    it('refuses a name that resolves to a metadata address', async () => {
      const server = await serve();
      const f = await failure(
        createSmtpTransport(settings(server, { host: 'rebind.example.test' }), undefined, {
          resolve: () => Promise.resolve(['169.254.169.254']),
        }).send(message, from),
      );
      expect(f.code).toBe('MAIL_HOST_NOT_ALLOWED');
      expect(server.transcript).toEqual([]);
    });
  });

  describe("a company's own certificate authority", () => {
    const company = makeTestCa('mail.corp.test');
    const viaName = { resolve: () => Promise.resolve(['127.0.0.1']), timeoutMs: 5_000 };
    const secure = (server: FakeSmtp, over: Partial<SmtpSettings> = {}) =>
      settings(server, { host: 'mail.corp.test', security: 'tls', ...over });

    it('is refused without the authority, and the message names the certificate problem', async () => {
      const server = await serve({ tls: company.leaf });
      const f = await failure(
        createSmtpTransport(secure(server), undefined, viaName).send(message, from),
      );
      expect(f.code).toBe('MAIL_TLS_FAILED');
      expect(f.message).toMatch(/not issued by a trusted authority/);
      expect(f.message).toMatch(/add its certificate in the email settings/);
      expect(server.mails).toHaveLength(0);
    });

    it('is accepted once the company authority is trusted, and the mail is delivered', async () => {
      const server = await serve({ tls: company.leaf });
      await createSmtpTransport(
        secure(server, { caCertificate: company.caPem }),
        undefined,
        viaName,
      ).send(message, from);
      expect(server.mails).toHaveLength(1);
    });

    it('still checks the host name, so the authority does not make any certificate pass', async () => {
      const other = makeTestCa('other.corp.test');
      const server = await serve({ tls: other.leaf });
      const f = await failure(
        createSmtpTransport(
          secure(server, { caCertificate: other.caPem }),
          undefined,
          viaName,
        ).send(message, from),
      );
      expect(f.code).toBe('MAIL_TLS_FAILED');
      expect(f.message).toMatch(/not for this host name/);
      expect(server.mails).toHaveLength(0);
    });

    it('does not trust an authority that did not sign the certificate', async () => {
      const server = await serve({ tls: company.leaf });
      const stranger = makeTestCa('mail.corp.test').caPem;
      const f = await failure(
        createSmtpTransport(secure(server, { caCertificate: stranger }), undefined, viaName).send(
          message,
          from,
        ),
      );
      expect(f.code).toBe('MAIL_TLS_FAILED');
    });
  });

  describe('without encryption', () => {
    it('is refused when the name resolves to a public address, before any connection', async () => {
      const server = await serve();
      const f = await failure(
        createSmtpTransport(settings(server, { host: 'relay.example.test' }), undefined, {
          resolve: () => Promise.resolve(['93.184.216.34']),
        }).send(message, from),
      );
      expect(f.code).toBe('MAIL_HOST_NOT_ALLOWED');
      expect(server.transcript).toEqual([]);
    });

    it('is refused when the name later resolves to one public address among private ones', async () => {
      const server = await serve();
      const f = await failure(
        createSmtpTransport(settings(server, { host: 'relay.example.test' }), undefined, {
          resolve: () => Promise.resolve(['10.0.0.9', '93.184.216.34']),
        }).send(message, from),
      );
      expect(f.code).toBe('MAIL_HOST_NOT_ALLOWED');
    });
  });

  describe('trying again', () => {
    const quick = { retryDelaysMs: [5, 5] };

    it('tries again when the server says to try later, and delivers', async () => {
      const server = await serve({ tempFailRcpt: 2 });
      await createSmtpTransport(settings(server), undefined, quick).send(message, from);
      expect(server.mails).toHaveLength(1);
      expect(server.transcript.filter((l) => /^RCPT TO/i.test(l))).toHaveLength(3);
    });

    it('gives up after three tries and says how many', async () => {
      const server = await serve({ tempFailRcpt: 10 });
      const f = await failure(
        createSmtpTransport(settings(server), undefined, quick).send(message, from),
      );
      expect(f.code).toBe('MAIL_REJECTED');
      expect(f.message).toMatch(/\(tried 3 times\)$/);
      expect(server.mails).toHaveLength(0);
      expect(server.transcript.filter((l) => /^RCPT TO/i.test(l))).toHaveLength(3);
    });

    it('tries again when the server cannot be reached, and says so', async () => {
      const server = await serve();
      const port = server.port;
      await server.close();
      servers.pop();
      const f = await failure(
        createSmtpTransport(settings({ port } as FakeSmtp), undefined, quick).send(message, from),
      );
      expect(f.code).toBe('MAIL_CONNECTION_FAILED');
      expect(f.message).toMatch(/\(tried 3 times\)$/);
    });

    it('does not try again for a refused recipient, so the answer is one try', async () => {
      const server = await serve({ rejectRcpt: true });
      const f = await failure(
        createSmtpTransport(settings(server), undefined, quick).send(message, from),
      );
      expect(f.code).toBe('MAIL_REJECTED');
      expect(f.message).not.toMatch(/tried/);
      expect(server.transcript.filter((l) => /^RCPT TO/i.test(l))).toHaveLength(1);
    });

    it('does not try again for a refused login', async () => {
      const server = await serve({ rejectAuth: true });
      const f = await failure(
        createSmtpTransport(settings(server, { username: 'mailer' }), 'pw', quick).send(
          message,
          from,
        ),
      );
      expect(f.code).toBe('MAIL_AUTH_FAILED');
      expect(server.transcript.filter((l) => /^AUTH/i.test(l))).toHaveLength(1);
    });

    it('does not try again for a wait that ran out, because the server may have the message', async () => {
      const server = await serve({ silent: true });
      const f = await failure(
        createSmtpTransport(settings(server), undefined, { ...quick, timeoutMs: 300 }).send(
          message,
          from,
        ),
      );
      expect(f.code).toBe('MAIL_TIMEOUT');
      expect(f.message).not.toMatch(/tried/);
    });

    it('does not try again for an address that is not allowed', async () => {
      let asked = 0;
      const f = await failure(
        createSmtpTransport(
          { ...settings({ port: 25 } as FakeSmtp), host: 'rebind.example.test' },
          undefined,
          {
            ...quick,
            resolve: () => {
              asked += 1;
              return Promise.resolve(['169.254.169.254']);
            },
          },
        ).send(message, from),
      );
      expect(f.code).toBe('MAIL_HOST_NOT_ALLOWED');
      expect(asked).toBe(1);
    });

    it('waits the given time between tries', async () => {
      const server = await serve({ tempFailRcpt: 1 });
      const started = Date.now();
      await createSmtpTransport(settings(server), undefined, { retryDelaysMs: [250] }).send(
        message,
        from,
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(240);
    });
  });

  describe('a name with several addresses', () => {
    it('moves on to the next address when it cannot connect to the first', async () => {
      // The server is on the IPv6 loopback only; IPv4 is tried first and refused, so the second
      // address has to be tried. (Skipped where the machine has no IPv6 loopback.)
      const server = await startFakeSmtp({ listenOn: '::1' }).catch(() => undefined);
      if (server === undefined) return;
      servers.push(server);
      await createSmtpTransport(settings(server, { host: 'mail.example.test' }), undefined, {
        resolve: () => Promise.resolve(['127.0.0.1', '::1']),
      }).send(message, from);
      expect(server.mails).toHaveLength(1);
    });

    it('reaches a server on IPv4 when localhost resolves to ::1 first, as it does on many systems', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server, { host: 'localhost' }), undefined, {
        resolve: () => Promise.resolve(['::1', '127.0.0.1']),
      }).send(message, from);
      expect(server.mails).toHaveLength(1);
    });

    it('says it could not connect when no address answers', async () => {
      const server = await serve();
      const port = server.port;
      await server.close();
      servers.splice(0);
      const f = await failure(
        createSmtpTransport({ ...settings(server), host: 'mail.example.test', port }, undefined, {
          resolve: () => Promise.resolve(['::1', '127.0.0.1']),
          retryDelaysMs: [],
        }).send(message, from),
      );
      expect(f.code).toBe('MAIL_CONNECTION_FAILED');
    });

    it('does not move on after a refused login, so the login is never offered to a second server', async () => {
      const first = await serve({ rejectAuth: true });
      const f = await failure(
        createSmtpTransport(
          settings(first, { host: 'mail.example.test', username: 'mailer' }),
          'pw',
          { resolve: () => Promise.resolve(['127.0.0.1', '127.0.0.2']) },
        ).send(message, from),
      );
      expect(f.code).toBe('MAIL_AUTH_FAILED');
      expect(first.transcript.filter((l) => /^AUTH/i.test(l))).toHaveLength(1);
    });

    it('does not move on after a refused recipient', async () => {
      const server = await serve({ rejectRcpt: true });
      const f = await failure(
        createSmtpTransport(settings(server, { host: 'mail.example.test' }), undefined, {
          resolve: () => Promise.resolve(['127.0.0.1', '127.0.0.2']),
        }).send(message, from),
      );
      expect(f.code).toBe('MAIL_REJECTED');
      expect(server.transcript.filter((l) => /^RCPT/i.test(l))).toHaveLength(1);
    });

    it('verifies through the next address as well', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server, { host: 'mail.example.test' }), undefined, {
        resolve: () => Promise.resolve(['::1', '127.0.0.1']),
      }).verify();
      expect(server.transcript.some((l) => /^EHLO/i.test(l))).toBe(true);
    });
  });

  describe('verifying', () => {
    it('connects and logs in without sending a message', async () => {
      const server = await serve();
      await createSmtpTransport(settings(server, { username: 'mailer' }), 'pw').verify();
      expect(server.mails).toHaveLength(0);
      expect(server.transcript.some((l) => /^AUTH/i.test(l))).toBe(true);
    });

    it('reports a refused login', async () => {
      const server = await serve({ rejectAuth: true });
      const f = await failure(
        createSmtpTransport(settings(server, { username: 'mailer' }), 'pw').verify(),
      );
      expect(f.code).toBe('MAIL_AUTH_FAILED');
    });
  });
});

describe('describing a failure', () => {
  const of = (error: unknown) => describeFailure(error).failure;

  it.each([
    [
      { code: 'EAUTH', responseCode: 535, response: '535 5.7.8 bad credentials' },
      'MAIL_AUTH_FAILED',
    ],
    [{ code: 'ETIMEDOUT' }, 'MAIL_TIMEOUT'],
    [{ code: 'ESOCKET' }, 'MAIL_CONNECTION_FAILED'],
    [{ code: 'ECONNECTION' }, 'MAIL_CONNECTION_FAILED'],
    [{ code: 'ECONNREFUSED' }, 'MAIL_CONNECTION_FAILED'],
    [{ code: 'EENVELOPE', responseCode: 550, response: '550 no such user' }, 'MAIL_REJECTED'],
    [{ code: 'ETLS' }, 'MAIL_TLS_FAILED'],
    [new Error('self-signed certificate in certificate chain'), 'MAIL_TLS_FAILED'],
    [new Error('something odd'), 'MAIL_FAILED'],
    ['a string', 'MAIL_FAILED'],
    [undefined, 'MAIL_FAILED'],
  ])('maps %j to %s', (error, code) => {
    expect(of(error).code).toBe(code);
  });

  it("keeps the server's first line only, without control characters, and bounded", () => {
    const f = of({
      code: 'EENVELOPE',
      responseCode: 550,
      response: `550 nope\u0007\r\nsecond line with secrets\r\n${'x'.repeat(500)}`,
    });
    expect(f.message).toContain('550 nope');
    expect(f.message).not.toContain('second line');
    expect(f.message).not.toContain('\u0007');
    expect(f.message.length).toBeLessThan(300);
  });

  it('keeps the original error as the cause for logs, never in the message', () => {
    const cause = new Error('connect ECONNREFUSED 10.0.0.9:587 password=hunter2');
    const error = describeFailure(Object.assign(cause, { code: 'ECONNECTION' }));
    expect(error.cause).toBe(cause);
    expect(error.message).not.toContain('hunter2');
    expect(error.message).not.toContain('10.0.0.9');
  });

  it('passes an already described failure through unchanged', () => {
    const own = new MailSendError({ code: 'MAIL_TIMEOUT', message: 'x' });
    expect(describeFailure(own)).toBe(own);
  });
});
