import type { Config } from '../config/env.js';

/** A setting that only the deployment can change, shown read-only. */
export interface DeploymentItem {
  env: string;
  label: string;
  description: string;
  /** The value, when it is not a secret. `null` for a secret, or a value that is not set. */
  value: string | null;
  /** Whether the deployment gave it a value. */
  set: boolean;
}

/** A connection address without the login or the options, which can carry a password. */
export function withoutCredentials(address: string): string {
  return address.replace(/\/\/[^@/]*@/, '//').split('?')[0] ?? '';
}

/**
 * What the hub needs before it can read the database, or that would lock everyone out if wrong,
 * and so cannot be changed from the UI: where it listens, where its stores are, its keys, and the
 * address people reach it on. Secrets say only whether they are set.
 */
export function deploymentItems(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentItem[] {
  const item = (
    name: string,
    label: string,
    description: string,
    value: string | undefined,
    secret = false,
  ): DeploymentItem => ({
    env: name,
    label,
    description,
    value: secret ? null : (value ?? null),
    set: secret ? value !== undefined : (env[name] ?? '') !== '',
  });
  return [
    item('NODE_ENV', 'Mode', 'development, test or production.', config.nodeEnv),
    item('PORT', 'Port', 'The port the hub listens on.', String(config.port)),
    item(
      'PUBLIC_URL',
      'Public Address',
      'Where browsers reach the hub. Sign-ins and changes are accepted only from this address, so a wrong value would lock everyone out.',
      config.publicUrl,
    ),
    item(
      'LOG_LEVEL',
      'Log Level',
      'How much the hub and the worker write to their logs.',
      config.logLevel,
    ),
    item(
      'TRUST_PROXY',
      'Proxies Trusted',
      'How many reverse proxies sit in front of the hub, for the address of the person asking.',
      String(config.trustProxy),
    ),
    item(
      'BODY_LIMIT',
      'Largest Request',
      'The largest request body the hub accepts.',
      config.bodyLimit,
    ),
    item(
      'MONGODB_URI',
      'MongoDB Address',
      'Where the hub keeps everything. Shown without its login.',
      withoutCredentials(config.mongodbUri),
    ),
    item(
      'REDIS_URL',
      'Redis Address',
      'Where the queue of scans and reviews lives. Shown without its login.',
      withoutCredentials(config.redisUrl),
    ),
    item(
      'SECRETS_ENCRYPTION_KEY',
      'Encryption Key',
      'Encrypts the secrets kept in MongoDB. It must live outside the database, so it is never shown.',
      config.secrets.encryptionKey,
      true,
    ),
    item(
      'ADMIN_TOKEN',
      'Admin Token',
      'A token for scripts and for when sign-in is down. It is never shown.',
      config.adminToken,
      true,
    ),
  ];
}
