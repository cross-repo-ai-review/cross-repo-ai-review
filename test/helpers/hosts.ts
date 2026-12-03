import { GitHosts } from '../../src/hosts/registry.js';
import type { CloneAccess, GitHostAdapter, RepoRef } from '../../src/hosts/types.js';

/** A `github` adapter that clones whatever URL the repo has, anonymously; for tests that fake the clone. */
export function passthroughHosts(options: { access?: (repo: RepoRef) => CloneAccess } = {}) {
  const calls: RepoRef[] = [];
  const adapter: GitHostAdapter = {
    id: 'github',
    assertRepoUrl: () => undefined,
    cloneAccess: (repo) => {
      calls.push(repo);
      return Promise.resolve(options.access?.(repo) ?? { url: repo.gitUrl });
    },
    headOf: () => Promise.resolve('a'.repeat(40)),
  };
  return { hosts: new GitHosts([adapter]), calls };
}
