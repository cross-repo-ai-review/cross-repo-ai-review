import { afterEach, describe, expect, it } from 'vitest';
import { createOAuth2Transport } from '../../src/mail/smtp-oauth2.js';
import { MailSendError, type MailMessage, type OAuth2Settings } from '../../src/mail/types.js';
import { startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from '../helpers/fake-smtp.js';

const message: MailMessage = {
  to: 'bob@acme.com',
  subject: 'Hi',
  text: 'plain',
  html: '<p>html</p>',
};
const from = { address: 'hub@contoso.com' };
const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SECRET = JSON.stringify({ clientSecret: 'cs' });

const settings = (over: Partial<OAuth2Settings> = {}): OAuth2Settings => ({
  transport: 'smtp-oauth2',
  provider: 'microsoft',
  method: 'client-credentials',
  mailbox: 'hub@contoso.com',
  tenantId: TENANT,
  clientId: CLIENT,
  fromAddress: 'hub@contoso.com',
  ...over,
});

/** A fetch that gives out tokens tok-1, tok-2, ... and counts the requests. */
const tokens = (fail?: Response) => {
  let n = 0;
  const fn = (() => {
    n += 1;
    return Promise.resolve(
      fail ?? new Response(JSON.stringify({ access_token: `tok-${String(n)}`, expires_in: 3600 })),
    );
  }) as unknown as typeof fetch;
  return { fn, count: () => n };
};

describe('the OAuth2 transport', () => {
  const servers: FakeSmtp[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });
  const serve = async (options?: FakeSmtpOptions) => {
    const server = await startFakeSmtp(options);
    servers.push(server);
    return server;
  };
  // The tests connect to the fake server on this machine, never to the provider's server.
  const transportFor = (
    server: FakeSmtp,
    over: Partial<OAuth2Settings>,
    fetchFn: typeof fetch,
    secret = SECRET,
  ) =>
    createOAuth2Transport(settings(over), secret, {
      fetch: fetchFn,
      server: { host: '127.0.0.1', port: server.port, security: 'none' },
      retryDelaysMs: [],
    });
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MailSendError);
    return (error as MailSendError).failure;
  };

  it('signs in as the mailbox with the token and delivers the message', async () => {
    const server = await serve();
    const { fn } = tokens();
    await transportFor(server, {}, fn).send(message, from);
    expect(server.mails).toHaveLength(1);
    expect(server.mails[0]).toMatchObject({ authUser: 'hub@contoso.com', authPass: 'tok-1' });
    expect(server.mails[0]?.data).toContain('<p>html</p>');
  });

  it('asks for the token once for several messages', async () => {
    const server = await serve();
    const { fn, count } = tokens();
    const transport = transportFor(server, {}, fn);
    await transport.send(message, from);
    await transport.send(message, from);
    expect(count()).toBe(1);
    expect(server.mails).toHaveLength(2);
  });

  it('gets a new token once when the server refuses the saved one, and then delivers', async () => {
    const server = await serve({ rejectToken: 'tok-1' });
    const { fn, count } = tokens();
    await transportFor(server, {}, fn).send(message, from);
    expect(count()).toBe(2);
    expect(server.mails[0]).toMatchObject({ authPass: 'tok-2' });
  });

  it('explains a login the server keeps refusing, for Microsoft', async () => {
    const server = await serve({ rejectAuth: true });
    const { fn, count } = tokens();
    const f = await failure(transportFor(server, {}, fn).send(message, from));
    expect(f.code).toBe('MAIL_AUTH_FAILED');
    expect(f.message).toMatch(/New-ServicePrincipal/);
    expect(f.message).toMatch(/Add-MailboxPermission/);
    expect(count()).toBe(2);
    expect(server.mails).toHaveLength(0);
  });

  it('explains a login the server keeps refusing, for Google', async () => {
    const server = await serve({ rejectAuth: true });
    const { fn } = tokens();
    const f = await failure(
      transportFor(
        server,
        {
          provider: 'google',
          method: 'refresh-token',
          mailbox: 'me@gmail.com',
          clientId: 'id.apps.googleusercontent.com',
        },
        fn,
        JSON.stringify({ clientSecret: 'cs', refreshToken: 'rt' }),
      ).send(message, from),
    );
    expect(f.message).toMatch(/refresh token was made with the scope https:\/\/mail.google.com\//);
  });

  it('does not connect at all when the token cannot be had, and says why', async () => {
    const server = await serve();
    const { fn } = tokens(
      new Response(
        JSON.stringify({ error: 'invalid_client', error_description: 'AADSTS7000215: x' }),
        { status: 401 },
      ),
    );
    const f = await failure(transportFor(server, {}, fn).send(message, from));
    expect(f.code).toBe('MAIL_OAUTH_FAILED');
    expect(f.message).toMatch(/client secret is wrong/);
    expect(server.transcript).toEqual([]);
  });

  it('checks the login without sending, for the test', async () => {
    const server = await serve();
    const { fn } = tokens();
    await transportFor(server, {}, fn).verify();
    expect(server.mails).toHaveLength(0);
    expect(server.transcript.some((l) => /^AUTH XOAUTH2/i.test(l))).toBe(true);
  });

  it('never puts the token or the secret in a failure message', async () => {
    const server = await serve({ rejectAuth: true });
    const { fn } = tokens();
    const f = await failure(transportFor(server, {}, fn).send(message, from));
    expect(JSON.stringify(f)).not.toMatch(/tok-|cs\b/);
  });
});
