import type { RepoIdentity } from '../extractors/contracts/identity.js';
import { compareText } from '../lib/hash.js';
import { parseRepoConfig } from './repo-file.js';

const unique = (values: readonly string[] | undefined): string[] =>
  [...new Set(values ?? [])].sort(compareText);

/** A URL as it identifies a service: no credentials, query string or fragment, no trailing slash. */
function bareUrl(url: string): string {
  return url
    .replace(/[?#].*$/, '')
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
    .replace(/\/+$/, '');
}

/**
 * The `identity` of a repo config file, or `undefined` when the file is not valid (its errors are
 * shown on the Repo config screen) or declares nothing. Never throws.
 */
export function identityFromConfig(source: string): RepoIdentity | undefined {
  const parsed = parseRepoConfig(source);
  if (!parsed.ok) return undefined;
  const declared = parsed.config.identity;
  if (declared === undefined) return undefined;
  const identity: RepoIdentity = {
    urls: unique(declared.urls?.map(bareUrl)),
    envVars: unique(declared.envVars),
    databases: unique(declared.databases),
    ...(declared.federationName === undefined ? {} : { federationName: declared.federationName }),
  };
  const empty =
    identity.federationName === undefined &&
    identity.urls.length + identity.envVars.length + identity.databases.length === 0;
  return empty ? undefined : identity;
}
