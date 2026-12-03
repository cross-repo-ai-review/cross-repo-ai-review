import { GitRepoUrlUnsupportedError } from '../errors.js';

export interface GitHubRepo {
  owner: string;
  repo: string;
}

// GitHub's own rules, loosely: letters, digits and . _ - (owners also have no dots or underscores,
// but being stricter than needed here would refuse nothing real).
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SCP_LIKE = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(.+)$/;

/**
 * The owner and repository of a clone URL on `webHost` (`github.com`, or a GitHub Enterprise
 * Server host): https, ssh or scp-like, with or without `.git`.
 */
export function parseGitHubRepoUrl(gitUrl: string, webHost: string): GitHubRepo {
  let host: string;
  let path: string;
  const scp = SCP_LIKE.exec(gitUrl);
  if (scp?.[1] !== undefined && scp[2] !== undefined) {
    host = scp[1];
    path = scp[2];
  } else {
    let url: URL;
    try {
      url = new URL(gitUrl);
    } catch {
      throw new GitRepoUrlUnsupportedError('The repository URL is not a valid URL');
    }
    host = url.hostname;
    path = url.pathname.replace(/^\//, '');
  }
  if (host.toLowerCase().replace(/\.$/, '') !== webHost)
    throw new GitRepoUrlUnsupportedError(`The repository is not on ${webHost}`);

  const parts = path
    .replace(/\/$/, '')
    .replace(/\.git$/, '')
    .split('/');
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    !NAME.test(owner) ||
    !NAME.test(repo) ||
    owner.includes('..') ||
    repo.includes('..')
  )
    throw new GitRepoUrlUnsupportedError(
      'The repository URL must be https://<host>/<owner>/<repo>',
    );
  return { owner, repo };
}
