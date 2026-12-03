import { ValidationError } from '../lib/errors.js';
import type { SecretStore } from './store.js';

/** The name the GitHub App's webhook secret is stored under. */
export const GITHUB_WEBHOOK_SECRET = 'github-webhook';
/** GitHub signs every delivery of an App with one secret, so a short one would be the weak link of every repo. */
export const MIN_WEBHOOK_SECRET_LENGTH = 32;
const MAX_WEBHOOK_SECRET_LENGTH = 512;

export interface GitHubWebhookInfo {
  length: number;
  updatedAt: Date;
  updatedBy?: string;
}

/** Stores the secret GitHub signs webhook deliveries with, encrypted. */
export async function saveGitHubWebhookSecret(
  store: SecretStore,
  secret: string,
  actor?: string,
): Promise<GitHubWebhookInfo> {
  // Surrounding whitespace is almost always a pasted newline, which would make every signature fail.
  const value = secret.trim();
  if (value.length < MIN_WEBHOOK_SECRET_LENGTH || value.length > MAX_WEBHOOK_SECRET_LENGTH)
    throw new ValidationError([
      `secret: must be ${String(MIN_WEBHOOK_SECRET_LENGTH)} to ${String(MAX_WEBHOOK_SECRET_LENGTH)} characters (for example the output of "openssl rand -hex 32")`,
    ]);
  const info = await store.put(GITHUB_WEBHOOK_SECRET, value, {
    metadata: { length: value.length },
    ...(actor !== undefined && { actor }),
  });
  return describe(info.metadata.length, info.updatedAt, info.updatedBy);
}

/** The stored secret, or undefined when none was set up. A stored one that cannot be opened is an error. */
export async function loadGitHubWebhookSecret(store: SecretStore): Promise<string | undefined> {
  const info = await store.info(GITHUB_WEBHOOK_SECRET);
  return info === undefined ? undefined : store.get(GITHUB_WEBHOOK_SECRET);
}

export async function describeGitHubWebhookSecret(
  store: SecretStore,
): Promise<GitHubWebhookInfo | undefined> {
  const info = await store.info(GITHUB_WEBHOOK_SECRET);
  return info === undefined
    ? undefined
    : describe(info.metadata.length, info.updatedAt, info.updatedBy);
}

function describe(length: unknown, updatedAt: Date, updatedBy?: string): GitHubWebhookInfo {
  return {
    length: typeof length === 'number' ? length : 0,
    updatedAt,
    ...(updatedBy !== undefined && { updatedBy }),
  };
}
