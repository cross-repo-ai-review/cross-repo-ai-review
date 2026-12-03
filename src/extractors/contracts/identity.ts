/**
 * How other repos reach a repo, as it declares in `.cross-repo-ai-review.yml` under `identity`
 * (architecture: Linking consumers to providers). Read by the scan from the scanned commit and kept
 * on the brain version, so linking stays a function of the versions alone. Lists are sorted and
 * free of duplicates, so the same declaration always gives the same document.
 */
export interface RepoIdentity {
  /** The container name when it differs from the repo name. */
  federationName?: string;
  /** Base URLs of the service, without credentials or query string. */
  urls: string[];
  /** Names of the environment variables other repos use for its base URL. */
  envVars: string[];
  databases: string[];
}
