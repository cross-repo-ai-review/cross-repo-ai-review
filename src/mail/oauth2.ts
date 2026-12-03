import { createSign } from 'node:crypto';
import { MailSendError } from './types.js';

// OAuth2 sign-in to the mail server. NEVER TESTED against a real Microsoft 365
// tenant or Google Workspace domain: the tests use a fake token server. Only the Google refresh
// token method was tried by hand on a personal account (see docs/admin/email-oauth2.md).

export const OAUTH2_PROVIDERS = ['microsoft', 'google'] as const;
export type OAuth2Provider = (typeof OAUTH2_PROVIDERS)[number];

export const OAUTH2_METHODS = ['client-credentials', 'refresh-token', 'service-account'] as const;
export type OAuth2Method = (typeof OAUTH2_METHODS)[number];

/** The methods each provider offers: Microsoft by client credentials, Google by either of two. */
export const METHODS_OF: Readonly<Record<OAuth2Provider, readonly OAuth2Method[]>> = {
  microsoft: ['client-credentials'],
  google: ['refresh-token', 'service-account'],
};

/** The server is fixed per provider, so the settings cannot point the hub at another address. */
export const OAUTH2_SERVERS: Readonly<
  Record<OAuth2Provider, { host: string; port: number; security: 'starttls' }>
> = {
  microsoft: { host: 'smtp.office365.com', port: 587, security: 'starttls' },
  google: { host: 'smtp.gmail.com', port: 587, security: 'starttls' },
};

const MICROSOFT_SCOPE = 'https://outlook.office365.com/.default';
const GOOGLE_SCOPE = 'https://mail.google.com/';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const microsoftTokenUrl = (tenantId: string) =>
  `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the token request needs besides the settings. Kept in the secret store as one JSON text. */
export interface OAuth2Secret {
  clientSecret?: string;
  refreshToken?: string;
  privateKey?: string;
}

export interface OAuth2Identity {
  provider: OAuth2Provider;
  method: OAuth2Method;
  mailbox: string;
  tenantId?: string;
  clientId?: string;
  serviceAccountEmail?: string;
}

export interface TokenSource {
  /** A token that is valid now: the saved one, or a new one when it is about to expire. */
  token(): Promise<string>;
  /** Forgets the saved token, after the server refused it. */
  invalidate(): void;
}

export interface TokenDeps {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const MAX_RESPONSE = 64 * 1024;
/** A token is replaced this long before it expires. */
const EARLY_MS = 60_000;

/** The keys a secret needs for each method, to say which one is missing. */
export const SECRET_KEYS: Readonly<Record<OAuth2Method, readonly (keyof OAuth2Secret)[]>> = {
  'client-credentials': ['clientSecret'],
  'refresh-token': ['clientSecret', 'refreshToken'],
  'service-account': ['privateKey'],
};

export function parseSecret(text: string | undefined): OAuth2Secret {
  if (text === undefined) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return {};
    const out: OAuth2Secret = {};
    for (const key of ['clientSecret', 'refreshToken', 'privateKey'] as const) {
      const v = (value as Record<string, unknown>)[key];
      if (typeof v === 'string' && v !== '') out[key] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** A Google service account key file (JSON): the account's email and its private key, nothing else is read. */
export function parseServiceAccountKey(
  text: string,
): { email: string; privateKey: string } | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return undefined;
    const { client_email: email, private_key: privateKey } = value as Record<string, unknown>;
    if (typeof email !== 'string' || typeof privateKey !== 'string') return undefined;
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || !privateKey.includes('PRIVATE KEY')) return undefined;
    return { email, privateKey };
  } catch {
    return undefined;
  }
}

const base64url = (value: Buffer | string) => Buffer.from(value).toString('base64url');

function googleAssertion(identity: OAuth2Identity, privateKey: string, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const head = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: identity.serviceAccountEmail,
      sub: identity.mailbox,
      scope: GOOGLE_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat,
      exp: iat + 3_600,
    }),
  );
  const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(privateKey);
  return `${head}.${claims}.${base64url(signature)}`;
}

/** The request for a token: where to, and the form to send. */
function tokenRequest(
  identity: OAuth2Identity,
  secret: OAuth2Secret,
  nowMs: number,
): { url: string; form: Record<string, string> } {
  if (identity.method === 'client-credentials')
    return {
      url: microsoftTokenUrl(identity.tenantId ?? ''),
      form: {
        grant_type: 'client_credentials',
        client_id: identity.clientId ?? '',
        client_secret: secret.clientSecret ?? '',
        scope: MICROSOFT_SCOPE,
      },
    };
  if (identity.method === 'refresh-token')
    return {
      url: GOOGLE_TOKEN_URL,
      form: {
        grant_type: 'refresh_token',
        client_id: identity.clientId ?? '',
        client_secret: secret.clientSecret ?? '',
        refresh_token: secret.refreshToken ?? '',
      },
    };
  return {
    url: GOOGLE_TOKEN_URL,
    form: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: googleAssertion(identity, secret.privateKey ?? '', nowMs),
    },
  };
}

const oauthFailure = (message: string, cause?: unknown) =>
  new MailSendError({ code: 'MAIL_OAUTH_FAILED', message }, { cause });

/** The provider's error in a fixed phrase an admin can act on, never the provider's own text. */
export function describeTokenError(
  identity: OAuth2Identity,
  status: number,
  body: unknown,
): MailSendError {
  const record = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const error = typeof record['error'] === 'string' ? record['error'] : '';
  const detail = typeof record['error_description'] === 'string' ? record['error_description'] : '';
  const aadsts = /AADSTS(\d{4,7})/.exec(detail)?.[1];
  const who = identity.provider === 'microsoft' ? 'Microsoft' : 'Google';

  const byAadsts: Record<string, string> = {
    '7000215': 'The client secret is wrong. Copy its Value, not its Secret ID.',
    '7000222': 'The client secret has expired. Make a new one and save it here.',
    '700016': 'The application (client) id is not found in that tenant.',
    '90002': 'The tenant id is not found.',
    '65001': 'The tenant admin has not given consent to the application.',
    '700027': 'The client assertion was refused.',
  };
  if (aadsts !== undefined && byAadsts[aadsts] !== undefined)
    return oauthFailure(`${who} refused the sign-in: ${byAadsts[aadsts]}`);

  const byError: Record<string, string> = {
    invalid_client: 'The client id or the client secret is wrong.',
    unauthorized_client:
      identity.method === 'service-account'
        ? 'The service account is not allowed to act as that mailbox. Check that domain-wide delegation grants the scope https://mail.google.com/ to its client id.'
        : 'The client is not allowed to use this sign-in.',
    invalid_grant:
      identity.method === 'refresh-token'
        ? 'The refresh token is no longer valid. Make a new one (a token from an app still in testing stops working after 7 days).'
        : 'The account or the key was refused. Check the mailbox, the service account key and its delegation.',
    invalid_scope: 'The permission asked for is not granted.',
    invalid_request: 'The request was not accepted. Check every field.',
  };
  if (byError[error] !== undefined)
    return oauthFailure(`${who} refused the sign-in: ${byError[error]}`);
  return oauthFailure(
    `${who} did not give a token (${String(status)}${aadsts === undefined ? '' : `, AADSTS${aadsts}`}). Check the ids and the secret.`,
  );
}

/**
 * Gets tokens for the saved identity and keeps each one in memory until a minute before it
 * expires. A token is never stored and never logged. Talks only to the provider's own token host,
 * over HTTPS, with a time limit, no redirects and a small answer limit.
 */
export function createTokenSource(
  identity: OAuth2Identity,
  secret: OAuth2Secret,
  deps: TokenDeps = {},
): TokenSource {
  const request = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const timeout = deps.timeoutMs ?? 10_000;
  let cached: { value: string; expiresAt: number } | undefined;

  const fetchToken = async (): Promise<{ value: string; expiresAt: number }> => {
    const missing = SECRET_KEYS[identity.method].find((key) => secret[key] === undefined);
    if (missing !== undefined) throw oauthFailure('A secret for this sign-in is not saved.');
    let built: { url: string; form: Record<string, string> };
    try {
      built = tokenRequest(identity, secret, now());
    } catch (cause) {
      // Only signing can fail here: the private key is not a usable key.
      throw oauthFailure('The service account key could not be used to sign in.', cause);
    }
    let response: Response;
    try {
      response = await request(built.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(built.form).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
    } catch (cause) {
      throw oauthFailure('Could not reach the sign-in service to get a token.', cause);
    }
    const text = await response.text().catch(() => '');
    let body: unknown;
    try {
      body = text.length > MAX_RESPONSE ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) throw describeTokenError(identity, response.status, body);
    const { access_token: token, expires_in: expires } = (body ?? {}) as Record<string, unknown>;
    if (typeof token !== 'string' || token === '')
      throw oauthFailure('The sign-in service answered without a token.');
    const seconds = typeof expires === 'number' && expires > 0 ? expires : 300;
    return { value: token, expiresAt: now() + seconds * 1000 };
  };

  return {
    async token() {
      if (cached !== undefined && cached.expiresAt - EARLY_MS > now()) return cached.value;
      cached = await fetchToken();
      return cached.value;
    },
    invalidate() {
      cached = undefined;
    },
  };
}

/** Said when the mail server itself refuses the login, which is where most setup mistakes show. */
export function loginHint(identity: OAuth2Identity): string {
  if (identity.provider === 'microsoft')
    return 'Microsoft 365 refused the login. Usually the application is not registered in Exchange (New-ServicePrincipal) or has no access to the mailbox (Add-MailboxPermission), or SMTP AUTH is off for the mailbox. See the email setup guide.';
  return identity.method === 'service-account'
    ? 'Google refused the login. Check that the mailbox is a Workspace user and that domain-wide delegation grants https://mail.google.com/ to the service account.'
    : 'Google refused the login. Check that the refresh token was made with the scope https://mail.google.com/ for this mailbox and has not expired.';
}
