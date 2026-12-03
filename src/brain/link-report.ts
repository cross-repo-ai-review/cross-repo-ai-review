import { compareText } from '../lib/hash.js';
import type { BrainVersionDoc, LinkReport } from './documents.js';
import type { LinkResult } from './linker.js';

/**
 * The link report of each given repo (architecture: Adding a repo to an existing brain): which
 * tracked repos it uses, which use it, and how many of its references are still unresolved.
 * Pure; derived from a linking of the current versions.
 */
export function buildLinkReports(
  versions: readonly Pick<BrainVersionDoc, 'repoId' | 'version'>[],
  linked: LinkResult,
  repoIds: readonly string[],
): LinkReport[] {
  const wanted = new Set(repoIds);
  const usedBy = new Map<string, Set<string>>();
  for (const repo of linked.repos) {
    for (const c of repo.consumes) {
      if (c.link !== 'linked' || c.providerRepo === undefined || c.providerRepo === repo.repoId)
        continue;
      const set = usedBy.get(c.providerRepo) ?? new Set<string>();
      set.add(repo.repoId);
      usedBy.set(c.providerRepo, set);
    }
  }
  const versionOf = new Map(versions.map((v) => [v.repoId, v.version]));
  return linked.repos
    .filter((r) => wanted.has(r.repoId))
    .map((repo) => {
      const uses = new Set<string>();
      const unresolved = new Set<string>();
      const references = { linked: 0, missing: 0, external: 0 };
      for (const c of repo.consumes) {
        references[c.link] += 1;
        if (c.link === 'linked' && c.providerRepo !== undefined && c.providerRepo !== repo.repoId)
          uses.add(c.providerRepo);
        if (c.link === 'external' && c.kind === 'federation-module' && c.reference.name === '*')
          unresolved.add(c.reference.specifier);
      }
      return {
        repoId: repo.repoId,
        version: versionOf.get(repo.repoId) ?? 1,
        uses: [...uses].sort(compareText),
        usedBy: [...(usedBy.get(repo.repoId) ?? [])].sort(compareText),
        references,
        unresolvedRemotes: [...unresolved].sort(compareText),
      };
    });
}
