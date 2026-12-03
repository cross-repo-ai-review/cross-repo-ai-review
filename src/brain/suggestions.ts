import { compareText } from '../lib/hash.js';
import type { StoredConsumedContract } from '../extractors/core/pipeline-types.js';
import type { CoverageReports } from './coverage.js';

/**
 * Why a registered repo is offered for a remote nobody provides: it was registered under the
 * remote's name but is switched off (`disabled`), has no scan yet (`not-scanned`), or has been
 * scanned but exposes no container of that name (`different-container`, so check its
 * federation config).
 */
export const CANDIDATE_REASONS = ['disabled', 'not-scanned', 'different-container'] as const;
export type CandidateReason = (typeof CANDIDATE_REASONS)[number];

export interface RemoteCandidate {
  repoId: string;
  reason: CandidateReason;
}

export interface RemoteDeclaration {
  repoId: string;
  path: string;
  line: number;
}

/** A Module Federation remote that tracked repos load but no tracked repo provides. */
export interface RemoteSuggestion {
  container: string;
  declaredBy: RemoteDeclaration[];
  /** Entry URLs the declaring repos give for it, in any mode; deployment addresses, not git URLs. */
  entryUrls: string[];
  candidates: RemoteCandidate[];
}

/** The part of a registered repo the suggestions need. */
export interface RegisteredRepo {
  repoId: string;
  enabled: boolean;
  /** Whether it has a current brain version. */
  scanned: boolean;
}

/** What a repo that has unresolved remotes consumes; only its remote declarations are read. */
export interface RepoRemotes {
  repoId: string;
  consumes: readonly StoredConsumedContract[];
}

/**
 * Setup's list of repos to add (architecture: Coverage while the set is incomplete). The hub
 * knows which remotes tracked repos load and nobody provides (the index's link reports name
 * them, so nothing is linked again here); it cannot know the git repository behind one,
 * because a remote entry is where it is deployed. What it can do is point at a repo already
 * registered under the same name. Pure; sorted by container.
 *
 * `scans` need only cover the repos whose report has unresolved remotes; `tracked` is every
 * tracked repo id.
 */
export function suggestRemotes(
  scans: readonly RepoRemotes[],
  reports: CoverageReports,
  tracked: ReadonlySet<string>,
  registered: readonly RegisteredRepo[],
): RemoteSuggestion[] {
  const byContainer = new Map<string, { declaredBy: RemoteDeclaration[]; urls: Set<string> }>();
  for (const repo of scans) {
    const unresolved = new Set(reports[repo.repoId]?.unresolvedRemotes ?? []);
    for (const c of repo.consumes) {
      if (c.kind !== 'federation-module' || c.reference.name !== '*') continue;
      if (!unresolved.has(c.reference.specifier)) continue;
      const found = byContainer.get(c.reference.specifier) ?? {
        declaredBy: [],
        urls: new Set<string>(),
      };
      for (const usage of c.usages) {
        found.declaredBy.push({
          repoId: repo.repoId,
          path: usage.location.path,
          line: usage.location.line,
        });
        for (const url of entryUrlsOf(usage.details)) found.urls.add(url);
      }
      byContainer.set(c.reference.specifier, found);
    }
  }
  return [...byContainer]
    .map(([container, { declaredBy, urls }]) => ({
      container,
      declaredBy: declaredBy.sort(
        (a, b) => compareText(a.repoId, b.repoId) || compareText(a.path, b.path) || a.line - b.line,
      ),
      entryUrls: [...urls].sort(compareText),
      candidates: candidatesFor(container, registered, tracked),
    }))
    .sort((a, b) => compareText(a.container, b.container));
}

/** Case and the separators `-`, `_` and `.` do not tell two names apart. */
export function normalizedName(name: string): string {
  return name.toLowerCase().replace(/[-_.]/g, '');
}

function candidatesFor(
  container: string,
  registered: readonly RegisteredRepo[],
  tracked: ReadonlySet<string>,
): RemoteCandidate[] {
  const wanted = normalizedName(container);
  return registered
    .filter((r) => normalizedName(r.repoId) === wanted)
    .map((r): RemoteCandidate => {
      // A repo that is on and scanned yet does not provide the container exposes another name.
      const reason: CandidateReason = !r.enabled
        ? 'disabled'
        : !r.scanned || !tracked.has(r.repoId)
          ? 'not-scanned'
          : 'different-container';
      return { repoId: r.repoId, reason };
    })
    .sort((a, b) => compareText(a.repoId, b.repoId));
}

/** `details.entries` of a declared remote: `{ development: url, production: url }`. */
function entryUrlsOf(details: unknown): string[] {
  if (typeof details !== 'object' || details === null) return [];
  const entries = (details as { entries?: unknown }).entries;
  if (typeof entries !== 'object' || entries === null) return [];
  return Object.values(entries).filter((v): v is string => typeof v === 'string' && v !== '');
}
