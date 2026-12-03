import type { RepoDoc } from '../brain/documents.js';
import type { BrainStore } from '../brain/store.js';
import type { GitHosts } from '../hosts/registry.js';

/** The enabled repos of every git host that has an adapter: the ones change detection looks after. */
export async function trackedRepos(store: BrainStore, hosts: GitHosts): Promise<RepoDoc[]> {
  const repos: RepoDoc[] = [];
  for (const host of hosts.ids())
    for (const repo of await store.listRepos(host)) if (repo.enabled) repos.push(repo);
  return repos;
}
