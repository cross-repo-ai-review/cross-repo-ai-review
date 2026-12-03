import { z } from 'zod';
import type { AgentFinding } from './findings.js';
import type { PrDelta } from './delta.js';

/** One PR, by repo, number and head: what a review records about the PRs it was compared with. */
export const prRefSchema = z.object({
  repo: z.string().min(1).max(100),
  pr: z.number().int().min(1),
  headSha: z.string().min(1).max(100),
});
export type PrRef = z.infer<typeof prRefSchema>;

/** The most conflicts one run keeps and reports; a PR in conflict with more is cut off. */
export const MAX_CONFLICTS = 50;

/** Another open PR as the review of this one sees it: its latest finished run. */
export interface PeerRun extends PrRef {
  delta: PrDelta;
  /** The PRs its own review accounted for, so a review knows what the other has not yet seen. */
  conflictsWith?: readonly PrRef[];
  /** The open PRs whose changes its findings depend on, at the heads it compared with. */
  dependsOn?: readonly PrRef[];
}

export interface Conflict {
  /** `breaks`: this PR removes or changes what the other starts using. `uses`: the other way round. */
  role: 'breaks' | 'uses';
  other: PrRef;
  /** The provider repo, and the contract and the export involved. */
  providerRepo: string;
  contractId: string;
  name: string;
  how: 'removed' | 'changed';
  /** Where on this PR a comment about it goes. */
  anchor: { path: string; line: number; side: 'base' | 'head'; fallbackPaths: string[] };
}

type Me = Pick<PrRef, 'repo' | 'pr'> & { delta: PrDelta };

/**
 * Where two open PRs are fine alone and break together (architecture: PR review flow, Several PRs
 * at once): one removes or breaks an export of a contract and the other starts using that export.
 * Neither review sees the other, since the brain holds only tracked branches. Only a breaking
 * change counts, a use must be one the provider exposes today, and a use is matched by the
 * contract it links to and the name used. One conflict per use, and the same for any order of
 * `peers`.
 */
export function findConflicts(me: Me, peers: readonly PeerRun[]): Conflict[] {
  const found: Conflict[] = [];
  const ordered = [...peers].sort((a, b) => a.repo.localeCompare(b.repo) || a.pr - b.pr);
  for (const peer of ordered) {
    const other = { repo: peer.repo, pr: peer.pr, headSha: peer.headSha };
    found.push(...between(me, peer, 'breaks', other), ...between(peer, me, 'uses', other));
  }
  return found.slice(0, MAX_CONFLICTS);
}

function between(
  breaker: Pick<PrRef, 'repo'> & { delta: PrDelta },
  adder: { delta: PrDelta },
  role: Conflict['role'],
  other: PrRef,
): Conflict[] {
  const out: Conflict[] = [];
  for (const use of adder.delta.addedUses) {
    if (use.link !== 'linked' || use.target === undefined || use.providerRepo !== breaker.repo)
      continue;
    const change = breaker.delta.changed.find((ch) => {
      if (ch.severity !== 'breaking' || ch.contractId !== use.target) return false;
      return (
        ch.change === 'removed' ||
        (ch.change === 'changed' &&
          ch.parts.some((p) => p.severity === 'breaking' && p.name === use.name))
      );
    });
    if (change === undefined) continue;
    const mine =
      role === 'uses'
        ? { path: use.path, line: use.line, side: 'head' as const, fallbackPaths: [] as string[] }
        : {
            path: change.path ?? change.file ?? '',
            line: change.line ?? 1,
            side: change.side ?? 'head',
            fallbackPaths: change.file === undefined ? [] : [change.file],
          };
    if (mine.path === '') continue;
    out.push({
      role,
      other,
      providerRepo: breaker.repo,
      contractId: change.contractId,
      name: use.name === '*' ? change.name : use.name,
      how: change.change === 'removed' ? 'removed' : 'changed',
      anchor: mine,
    });
  }
  return out;
}

const refText = (ref: Pick<PrRef, 'repo' | 'pr'>) => `${ref.repo}#${String(ref.pr)}`;

/** The finding for one conflict, made by code from the two deltas: nothing a model said. */
export function conflictFinding(conflict: Conflict, myRepo: string): AgentFinding {
  const other = refText(conflict.other);
  const how = conflict.how === 'removed' ? 'removes' : 'breaks';
  return {
    category: 'pr_conflict',
    severity: 'medium',
    title:
      conflict.role === 'breaks'
        ? `Conflicts with ${other}: it starts using ${conflict.name}`
        : `Conflicts with ${other}: it ${how} ${conflict.name}`,
    provider: {
      repo: myRepo,
      path: conflict.anchor.path,
      line: conflict.anchor.line,
      side: conflict.anchor.side,
    },
    consumers: [],
    reason:
      conflict.role === 'breaks'
        ? `${other} starts using ${conflict.name} from ${conflict.providerRepo}, which this pull request ${how}. Each is fine on its own; whichever merges second breaks.`
        : `This pull request starts using ${conflict.name} from ${conflict.providerRepo}, which ${other} ${how}. Each is fine on its own; whichever merges second breaks.`,
    fixes: [],
  };
}

/** The other PRs this review accounted for, one entry each, at the head it compared with. */
export function conflictsWith(conflicts: readonly Conflict[]): PrRef[] {
  const seen = new Map<string, PrRef>();
  for (const c of conflicts) seen.set(`${c.other.repo}\u0000${String(c.other.pr)}`, c.other);
  return [...seen.values()];
}

/**
 * The other PRs whose review is out of date now that this one has been reviewed: one that is in
 * conflict with this head and has not accounted for it, or one that still records a conflict with
 * this PR that is gone. Re-running them once makes each side know the other, and then it stops.
 */
export function staleReviews(
  me: Pick<PrRef, 'repo' | 'pr' | 'headSha'>,
  conflicts: readonly Conflict[],
  peers: readonly PeerRun[],
): PrRef[] {
  const inConflict = new Set(conflicts.map((c) => `${c.other.repo}\u0000${String(c.other.pr)}`));
  const same = (a: PrRef, b: Pick<PrRef, 'repo' | 'pr'>) => a.repo === b.repo && a.pr === b.pr;
  return peers
    .filter((peer) => {
      const conflicting = inConflict.has(`${peer.repo}\u0000${String(peer.pr)}`);
      const knowsMyPr = peer.conflictsWith?.some((k) => same(k, me)) === true;
      const knowsMyHead = peer.conflictsWith?.some((k) => same(k, me) && k.headSha === me.headSha);
      return conflicting ? knowsMyHead !== true : knowsMyPr;
    })
    .map((peer) => ({ repo: peer.repo, pr: peer.pr, headSha: peer.headSha }));
}
