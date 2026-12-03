import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createTokenSource,
  parseSecret,
  parseServiceAccountKey,
  type OAuth2Identity,
  type OAuth2Secret,
} from '../../src/mail/oauth2.js';
import { MailSendError } from '../../src/mail/types.js';

interface Call {
  url: string;
  form: URLSearchParams;
  init: RequestInit;
}

/** A fetch that answers with the given replies in turn and records what it was asked. */
function fakeFetch(...replies: (object | Error)[]) {
  const calls: Call[] = [];
  const fn = ((url: string, init: RequestInit) => {
    calls.push({ url, form: new URLSearchParams(init.body as string), init });
    const reply = replies[Math.min(calls.length, replies.length) - 1];
    if (reply instanceof Error) return Promise.reject(reply);
    const status = (reply as { status?: number }).status ?? 200;
    const body = (reply as { body?: unknown }).body ?? reply;
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const microsoft: OAuth2Identity = {
  provider: 'microsoft',
  method: 'client-credentials',
  mailbox: 'hub@contoso.com',
  tenantId: TENANT,
  clientId: CLIENT,
};
const googleToken: OAuth2Identity = {
  provider: 'google',
  method: 'refresh-token',
  mailbox: 'me@gmail.com',
  clientId: 'id.apps.googleusercontent.com',
};

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MailSendError);
  return (error as MailSendError).failure;
};

describe('getting a token', () => {
  it('asks Microsoft with the client credentials and the Exchange scope', async () => {
    const { fn, calls } = fakeFetch({ access_token: 'tok-1', expires_in: 3600 });
    const token = await createTokenSource(
      microsoft,
      { clientSecret: 's3cret' },
      { fetch: fn },
    ).token();
    expect(token).toBe('tok-1');
    expect(calls[0]?.url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(Object.fromEntries(calls[0]?.form ?? [])).toEqual({
      grant_type: 'client_credentials',
      client_id: CLIENT,
      client_secret: 's3cret',
      scope: 'https://outlook.office365.com/.default',
    });
    expect(calls[0]?.init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('asks Google with the refresh token', async () => {
    const { fn, calls } = fakeFetch({ access_token: 'g-1', expires_in: 3600 });
    await createTokenSource(
      googleToken,
      { clientSecret: 'cs', refreshToken: 'rt' },
      { fetch: fn },
    ).token();
    expect(calls[0]?.url).toBe('https://oauth2.googleapis.com/token');
    expect(Object.fromEntries(calls[0]?.form ?? [])).toEqual({
      grant_type: 'refresh_token',
      client_id: 'id.apps.googleusercontent.com',
      client_secret: 'cs',
      refresh_token: 'rt',
    });
  });

  it('signs a Google service account assertion that names the mailbox and the mail scope', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { fn, calls } = fakeFetch({ access_token: 'g-2', expires_in: 3600 });
    const identity: OAuth2Identity = {
      provider: 'google',
      method: 'service-account',
      mailbox: 'hub@company.com',
      serviceAccountEmail: 'sa@project.iam.gserviceaccount.com',
    };
    await createTokenSource(
      identity,
      { privateKey: pem },
      { fetch: fn, now: () => 1_700_000_000_000 },
    ).token();
    const form = calls[0]?.form;
    expect(form?.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [head = '', claims = '', signature = ''] = (form?.get('assertion') ?? '').split('.');
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: 'sa@project.iam.gserviceaccount.com',
      sub: 'hub@company.com',
      scope: 'https://mail.google.com/',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    expect(
      createVerify('RSA-SHA256')
        .update(`${head}.${claims}`)
        .verify(publicKey, Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('keeps a token until a minute before it expires, then asks again', async () => {
    let now = 0;
    const { fn, calls } = fakeFetch(
      { access_token: 'a', expires_in: 3600 },
      { access_token: 'b', expires_in: 3600 },
    );
    const source = createTokenSource(
      microsoft,
      { clientSecret: 'x' },
      { fetch: fn, now: () => now },
    );
    expect(await source.token()).toBe('a');
    now = 3_500_000;
    expect(await source.token()).toBe('a');
    now = 3_545_000;
    expect(await source.token()).toBe('b');
    expect(calls).toHaveLength(2);
  });

  it('asks again after the server refused a token', async () => {
    const { fn, calls } = fakeFetch(
      { access_token: 'a', expires_in: 3600 },
      { access_token: 'b', expires_in: 3600 },
    );
    const source = createTokenSource(microsoft, { clientSecret: 'x' }, { fetch: fn });
    await source.token();
    source.invalidate();
    expect(await source.token()).toBe('b');
    expect(calls).toHaveLength(2);
  });
});

describe('when the token cannot be had', () => {
  const ask = (
    identity: OAuth2Identity,
    reply: object | Error,
    secret: OAuth2Secret = { clientSecret: 'x', refreshToken: 'y', privateKey: 'z' },
  ) => failure(createTokenSource(identity, secret, { fetch: fakeFetch(reply).fn }).token());

  it.each([
    ['AADSTS7000215', /client secret is wrong.*Value, not its Secret ID/],
    ['AADSTS7000222', /client secret has expired/],
    ['AADSTS700016', /application \(client\) id is not found in that tenant/],
    ['AADSTS90002', /tenant id is not found/],
    ['AADSTS65001', /has not given consent/],
  ])('says in words what Microsoft %s means', async (code, expected) => {
    const f = await ask(microsoft, {
      status: 401,
      body: { error: 'invalid_client', error_description: `${code}: raw text with trace 1234` },
    });
    expect(f.code).toBe('MAIL_OAUTH_FAILED');
    expect(f.message).toMatch(expected);
    expect(f.message).not.toContain('raw text');
  });

  it('explains an expired Google refresh token', async () => {
    const f = await ask(googleToken, { status: 400, body: { error: 'invalid_grant' } });
    expect(f.message).toMatch(/refresh token is no longer valid.*7 days/);
  });

  const account: OAuth2Identity = {
    provider: 'google',
    method: 'service-account',
    mailbox: 'a@b.co',
    serviceAccountEmail: 'sa@x.iam',
  };

  it('explains a service account that delegation does not cover', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const f = await ask(
      account,
      { status: 400, body: { error: 'unauthorized_client' } },
      { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() },
    );
    expect(f.message).toMatch(/domain-wide delegation/);
  });

  it('says so when the service account key is not a usable key, and does not call out', async () => {
    const fake = fakeFetch({ access_token: 'a' });
    const f = await failure(
      createTokenSource(account, { privateKey: 'not a key' }, { fetch: fake.fn }).token(),
    );
    expect(f.message).toBe('The service account key could not be used to sign in.');
    expect(fake.calls).toHaveLength(0);
  });

  it('names only the status for an answer it does not know, never the raw text', async () => {
    const f = await ask(microsoft, {
      status: 500,
      body: { error: 'weird', error_description: 'secret-ish text' },
    });
    expect(f.message).toMatch(/did not give a token \(500\)/);
    expect(f.message).not.toContain('secret-ish');
  });

  it('says so when the sign-in service cannot be reached', async () => {
    const f = await ask(microsoft, new Error('getaddrinfo ENOTFOUND login.microsoftonline.com'));
    expect(f.message).toBe('Could not reach the sign-in service to get a token.');
  });

  it('says so when the answer has no token', async () => {
    const f = await ask(microsoft, { expires_in: 3600 });
    expect(f.message).toMatch(/without a token/);
  });

  it('does not ask at all when a secret is not saved', async () => {
    const fake = fakeFetch({ access_token: 'a' });
    const f = await failure(createTokenSource(microsoft, {}, { fetch: fake.fn }).token());
    expect(f.message).toMatch(/secret for this sign-in is not saved/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('reading what was saved or pasted', () => {
  it('reads the secret and ignores anything unexpected or broken', () => {
    expect(
      parseSecret(JSON.stringify({ clientSecret: 'a', other: 'b', refreshToken: '' })),
    ).toEqual({
      clientSecret: 'a',
    });
    expect(parseSecret('not json')).toEqual({});
    expect(parseSecret(undefined)).toEqual({});
  });

  it('reads only the email and the private key of a service account key file', () => {
    const key = JSON.stringify({
      client_email: 'sa@p.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
      client_id: '123',
      token_uri: 'https://evil.example/token',
    });
    expect(parseServiceAccountKey(key)).toEqual({
      email: 'sa@p.iam.gserviceaccount.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
    });
    expect(parseServiceAccountKey('{"client_email":"x"}')).toBeUndefined();
    expect(parseServiceAccountKey('nope')).toBeUndefined();
  });
});
