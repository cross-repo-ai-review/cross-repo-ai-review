import type { AgentFinding } from './findings.js';
import type { PeerRun, PrRef } from './conflicts.js';
import type { PrDelta } from './delta.js';

/** The most such findings one run keeps and reports. */
export const MAX_MISSING_USES = 50;

/** A new use of something its provider does not expose (today, on the branch the brain tracks). */
export interface MissingUse {
  use: PrDelta['addedUses'][number];
  /**
   * An open PR in the provider's repo that adds exactly that: this PR then depends on it merging
   * first, which is a different thing to tell the author from "this does not exist".
   */
  dependsOn?: PrRef;
}

/** The export a contract's name stands for: `./ui#Badge` is `Badge`; a module or package is itself. */
export const exportNameOf = (contractName: string): string => {
  const at = contractName.lastIndexOf('#');
  return at === -1 ? contractName : contractName.slice(at + 1);
};

/**
 * The names a change makes available: contracts it adds, and exports it adds to a contract that
 * stays. Used both to see what an open PR adds and what a new version of a branch added.
 */
export function addedNames(
  changes: readonly {
    name: string;
    change: 'removed' | 'added' | 'changed';
    parts: readonly { part: string; name: string; change: string }[];
  }[],
): Set<string> {
  const names = new Set<string>();
  for (const c of changes) {
    if (c.change === 'added') names.add(exportNameOf(c.name));
    for (const p of c.parts) if (p.part === 'export' && p.change === 'added') names.add(p.name);
  }
  return names;
}

/**
 * The new uses of this PR that link to nothing: the provider is tracked but does not expose the
 * name. Once a PR that removes it has merged this is what is left of the conflict, and a use of a
 * name that was never there is the same mistake. If an open PR in the provider's repo adds the
 * name, this PR depends on that PR instead. In the order of the delta, at most `MAX_MISSING_USES`.
 */
export function findMissingUses(me: { delta: PrDelta }, peers: readonly PeerRun[]): MissingUse[] {
  const ordered = [...peers].sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);
  return me.delta.addedUses
    .filter((use) => use.link === 'missing')
    .slice(0, MAX_MISSING_USES)
    .map((use) => {
      const provider = ordered.find(
        (peer) => peer.repo === use.providerRepo && addedNames(peer.delta.changed).has(use.name),
      );
      return {
        use,
        ...(provider !== undefined && {
          dependsOn: { repo: provider.repo, pr: provider.pr, headSha: provider.headSha },
        }),
      };
    });
}

const refText = (ref: Pick<PrRef, 'repo' | 'pr'>) => `${ref.repo}#${String(ref.pr)}`;

/** The finding for one such use, made by code from the delta and the other open PRs. */
export function missingUseFinding(missing: MissingUse, myRepo: string): AgentFinding {
  const { use, dependsOn } = missing;
  return {
    category: 'missing_use',
    severity: 'medium',
    title:
      dependsOn === undefined
        ? `Uses ${use.name} from ${use.providerRepo}, which does not expose it`
        : `Depends on ${refText(dependsOn)}: it adds ${use.name}`,
    provider: { repo: myRepo, path: use.path, line: use.line, side: 'head' },
    consumers: [],
    reason:
      dependsOn === undefined
        ? `This pull request starts using ${use.name} from ${use.providerRepo}, and ${use.providerRepo} does not expose it on its tracked branch, so the code will not work as written. It may have been removed or renamed, or may never have existed.`
        : `This pull request starts using ${use.name} from ${use.providerRepo}, which ${use.providerRepo} does not expose yet. ${refText(dependsOn)} adds it, so that one has to merge first.`,
    fixes: [],
  };
}

/** The open PRs this one's findings depend on, once each, at the head compared with. */
export function dependenciesOf(missing: readonly MissingUse[]): PrRef[] {
  const seen = new Map<string, PrRef>();
  for (const m of missing)
    if (m.dependsOn !== undefined)
      seen.set(`${m.dependsOn.repo}\u0000${String(m.dependsOn.pr)}`, m.dependsOn);
  return [...seen.values()];
}

/**
 * The open PRs whose review is out of date now that this one has been reviewed: those that depend
 * on it and saw an earlier head of it (it may no longer add what they need, or may now). Only the
 * one that depends is run again, never this PR, so the two cannot send each other back for ever.
 */
export function staleDependents(
  me: Pick<PrRef, 'repo' | 'pr' | 'headSha'>,
  peers: readonly PeerRun[],
): PrRef[] {
  return peers
    .filter((peer) =>
      peer.dependsOn?.some((d) => d.repo === me.repo && d.pr === me.pr && d.headSha !== me.headSha),
    )
    .map((peer) => ({ repo: peer.repo, pr: peer.pr, headSha: peer.headSha }));
}
