import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { ValidationError } from '../lib/errors.js';
import type { SecretInfo, SecretStore } from './store.js';

/** The name the GitHub App's private key is stored under. */
export const GITHUB_APP_SECRET = 'github-app';
const MIN_KEY_BITS = 2048;

export interface GitHubAppCredentials {
  appId: number;
  /** PEM. Used only to sign the short JWT that asks GitHub for an installation token. */
  privateKey: string;
}

export interface GitHubAppInfo {
  appId: number;
  /** Of the public half, so an admin can check which key is stored without it being shown. */
  fingerprint: string;
  updatedAt: Date;
  updatedBy?: string;
}

/**
 * Checks a PEM is a usable RSA private key and returns the fingerprint of its public half. The
 * errors name the problem and never repeat any of the key.
 */
export function inspectPrivateKey(pem: string): { fingerprint: string } {
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new ValidationError([
      'privateKey: must be an unencrypted RSA private key in PEM form (the .pem GitHub gives you)',
    ]);
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== 'rsa' || bits < MIN_KEY_BITS)
    throw new ValidationError([`privateKey: must be an RSA key of at least ${MIN_KEY_BITS} bits`]);
  const der = createPublicKey(key).export({ type: 'spki', format: 'der' });
  return { fingerprint: `SHA256:${createHash('sha256').update(der).digest('base64')}` };
}

/** Stores the GitHub App's id and private key; the key is encrypted, the id and fingerprint are not. */
export async function saveGitHubApp(
  store: SecretStore,
  credentials: GitHubAppCredentials,
  actor?: string,
): Promise<GitHubAppInfo> {
  if (!Number.isSafeInteger(credentials.appId) || credentials.appId < 1)
    throw new ValidationError(['appId: must be the numeric App ID from the App’s settings page']);
  const { fingerprint } = inspectPrivateKey(credentials.privateKey);
  const info = await store.put(GITHUB_APP_SECRET, credentials.privateKey, {
    metadata: { appId: credentials.appId, fingerprint },
    ...(actor !== undefined && { actor }),
  });
  return describe(info);
}

/**
 * The stored credentials, or undefined when no App has been set up. Fails (rather than returning
 * undefined) when one is stored but cannot be opened, so a missing key is never mistaken for
 * "no App" and quietly turned into anonymous cloning.
 */
export async function loadGitHubApp(store: SecretStore): Promise<GitHubAppCredentials | undefined> {
  const info = await store.info(GITHUB_APP_SECRET);
  if (info === undefined) return undefined;
  return { appId: appIdOf(info), privateKey: await store.get(GITHUB_APP_SECRET) };
}

export async function describeGitHubApp(store: SecretStore): Promise<GitHubAppInfo | undefined> {
  const info = await store.info(GITHUB_APP_SECRET);
  return info === undefined ? undefined : describe(info);
}

function appIdOf(info: SecretInfo): number {
  const appId = info.metadata.appId;
  if (typeof appId !== 'number') throw new Error('The stored GitHub App has no app id');
  return appId;
}

function describe(info: SecretInfo): GitHubAppInfo {
  const fingerprint = info.metadata.fingerprint;
  return {
    appId: appIdOf(info),
    fingerprint: typeof fingerprint === 'string' ? fingerprint : '',
    updatedAt: info.updatedAt,
    ...(info.updatedBy !== undefined && { updatedBy: info.updatedBy }),
  };
}
