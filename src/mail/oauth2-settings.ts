import {
  GUID,
  METHODS_OF,
  parseServiceAccountKey,
  SECRET_KEYS,
  type OAuth2Identity,
  type OAuth2Method,
  type OAuth2Provider,
  type OAuth2Secret,
} from './oauth2.js';

/** What an admin sends for the OAuth2 transport. Secrets are write-only, and one left out is kept. */
export interface OAuth2Input {
  transport: 'smtp-oauth2';
  provider: OAuth2Provider;
  method: OAuth2Method;
  mailbox: string;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  /** The text of a Google service account key file (JSON). Only its email and private key are read. */
  serviceAccountKey?: string;
  fromAddress: string;
  fromName?: string | null;
}

export interface OAuth2Checked {
  problems: string[];
  identity: OAuth2Identity;
  /** What to save in the secret store: the saved secret with what was sent put over it. */
  secret: OAuth2Secret;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ONE_LINE = /^[^\r\n]{1,200}$/;

/**
 * Checks what was sent for the OAuth2 transport and works out the secret to save. `saved` is the
 * identity and secret already saved, which carry over only for the same provider and method, so
 * changing method never mixes two sets of credentials.
 */
export function checkOAuth2Input(
  input: OAuth2Input,
  saved: { identity: OAuth2Identity; secret: OAuth2Secret } | undefined,
): OAuth2Checked {
  const problems: string[] = [];
  const mailbox = input.mailbox.trim();
  if (!METHODS_OF[input.provider].includes(input.method))
    problems.push(`method: ${input.provider} does not offer ${input.method}`);
  if (!EMAIL.test(mailbox)) problems.push('mailbox: give the email address the hub signs in as');

  const same =
    saved?.identity.provider === input.provider && saved.identity.method === input.method;
  const identity: OAuth2Identity = { provider: input.provider, method: input.method, mailbox };
  const secret: OAuth2Secret = same ? { ...saved.secret } : {};

  if (input.method === 'client-credentials') {
    const tenantId = input.tenantId?.trim() ?? '';
    const clientId = input.clientId?.trim() ?? '';
    if (!GUID.test(tenantId)) problems.push('tenantId: give the directory (tenant) id, a GUID');
    if (!GUID.test(clientId)) problems.push('clientId: give the application (client) id, a GUID');
    identity.tenantId = tenantId;
    identity.clientId = clientId;
  }
  if (input.method === 'refresh-token') {
    const clientId = input.clientId?.trim() ?? '';
    if (!ONE_LINE.test(clientId)) problems.push('clientId: give the OAuth client id');
    identity.clientId = clientId;
  }
  if (input.clientSecret !== undefined && input.method !== 'service-account')
    secret.clientSecret = input.clientSecret;
  if (input.refreshToken !== undefined && input.method === 'refresh-token')
    secret.refreshToken = input.refreshToken;

  if (input.method === 'service-account') {
    if (input.serviceAccountKey !== undefined) {
      const key = parseServiceAccountKey(input.serviceAccountKey);
      if (key === undefined)
        problems.push('serviceAccountKey: paste the JSON key file of the service account');
      else {
        identity.serviceAccountEmail = key.email;
        secret.privateKey = key.privateKey;
      }
    } else if (same && saved.identity.serviceAccountEmail !== undefined) {
      identity.serviceAccountEmail = saved.identity.serviceAccountEmail;
    }
  }

  for (const key of SECRET_KEYS[input.method]) {
    if (secret[key] === undefined) {
      const name = key === 'privateKey' ? 'serviceAccountKey' : key;
      if (!problems.some((p) => p.startsWith(`${name}:`)))
        problems.push(`${name}: this sign-in needs it, and none is saved`);
    }
  }
  // Only what the method uses is kept.
  const kept: OAuth2Secret = {};
  for (const key of SECRET_KEYS[input.method]) {
    const value = secret[key];
    if (value !== undefined) kept[key] = value;
  }
  return { problems, identity, secret: kept };
}
