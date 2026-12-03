import type { ChangeImpact, ImpactReport, Verdict } from '../brain/impact.js';
import { VERDICTS } from '../brain/impact.js';
import { agentFindingSchema, type AgentFinding } from './findings.js';

const MAX_CONSUMERS = 200;
const MAX_REASON_CHANGES = 3;

type Hit = AgentFinding['consumers'][number];

export interface DeterministicFindings {
  findings: AgentFinding[];
  /** Changes that hit consumers but could not be written as a finding, so the log can say so. */
  skipped: string[];
  /** Changes left out because another finding already lists every one of their uses. */
  covered: string[];
}

/**
 * The findings the code can state without a model (CLAUDE.md: Deterministic first, AI second):
 * one per changed contract that has consumers, with every call site the impact step found. They
 * pass the evidence check by construction, and they are what ships when the AI is down
 * (architecture: PR review flow, step 8). The model may add fixes and judge ambiguous uses on
 * top; it does not decide whether a contract changed or who uses it.
 */
export function deterministicFindings(
  repo: string,
  report: Pick<ImpactReport, 'changes'>,
): DeterministicFindings {
  const findings: AgentFinding[] = [];
  const skipped: string[] = [];
  const covered: string[] = [];
  const all = report.changes
    .map((change) => ({ change, hits: hitsOf(change) }))
    .filter(({ hits }) => hits.length > 0);
  for (const { change, hits } of all) {
    if (isCovered(change, hits, all)) {
      covered.push(change.contractId);
      continue;
    }
    const parsed = agentFindingSchema.safeParse(findingOf(repo, change, hits));
    if (parsed.success) findings.push(parsed.data);
    else skipped.push(change.contractId);
  }
  return { findings, skipped, covered };
}

/**
 * Removing a component also changes the module that exports it, and both reach the same import
 * line. One comment per call site is enough, so a change whose uses all appear in another
 * change's list is folded into it. Equal lists keep the first contract id in order.
 */
function isCovered(
  change: ChangeImpact,
  hits: readonly Hit[],
  all: readonly { change: ChangeImpact; hits: Hit[] }[],
): boolean {
  const mine = new Set(hits.map(siteOf));
  return all.some((other) => {
    if (other.change === change) return false;
    const theirs = new Set(other.hits.map(siteOf));
    if (![...mine].every((site) => theirs.has(site))) return false;
    return theirs.size > mine.size || compare(other.change.contractId, change.contractId) < 0;
  });
}

const siteOf = (hit: Hit) => `${hit.repo}\u0000${hit.path}\u0000${String(hit.line)}`;

/** The worst verdict first, so the cut at the consumer limit drops the least important uses. */
function hitsOf(change: ChangeImpact): Hit[] {
  const hits: Hit[] = [];
  for (const consumer of [...change.consumers, ...(change.transitive ?? [])])
    for (const usage of consumer.usages)
      hits.push({
        repo: consumer.repo,
        path: usage.path,
        line: usage.line,
        verdict: usage.verdict,
        ...(usage.verified !== undefined && { verified: usage.verified }),
      });
  return hits.sort(
    (a, b) =>
      rank(a.verdict) - rank(b.verdict) ||
      compare(a.repo, b.repo) ||
      compare(a.path, b.path) ||
      a.line - b.line,
  );
}

function findingOf(repo: string, change: ChangeImpact, hits: Hit[]): unknown {
  const worst = hits[0]?.verdict ?? 'at-risk';
  const shown = hits.slice(0, MAX_CONSUMERS);
  const where = (change.after ?? change.before)?.location;
  const repos = new Set(hits.map((h) => h.repo)).size;
  const sentences = [
    `${kindOf(change)} ${clean(change.name)} ${verbOf(change.change)}.`,
    ...change.changes
      .slice(0, MAX_REASON_CHANGES)
      .map(
        (c) =>
          `${clean(c.part)} ${clean(c.name)}: ${c.change}${c.field ? ` (${clean(c.field)})` : ''}.`,
      ),
    `${String(hits.length)} call site${hits.length === 1 ? '' : 's'} in ${String(repos)} repo${repos === 1 ? '' : 's'} are hit; the worst verdict is ${worst}.`,
    ...(hits.length > shown.length ? [`Only the first ${String(shown.length)} are listed.`] : []),
  ];
  return {
    category: 'cross_repo_breaking',
    severity: severityOf(worst),
    title:
      `${clean(change.name)} ${verbOf(change.change)}: ${String(hits.length)} use${hits.length === 1 ? '' : 's'} affected`.slice(
        0,
        200,
      ),
    contractId: change.contractId,
    // A removed contract exists only in the base, so its line is a line of the old file.
    provider: {
      repo,
      path: where?.path,
      line: where?.line,
      ...(change.after ? {} : { side: 'base' }),
    },
    consumers: shown,
    reason: sentences.join(' ').slice(0, 2_000),
    fixes: [],
  };
}

const severityOf = (verdict: Exclude<Verdict, 'safe'>): AgentFinding['severity'] =>
  verdict === 'breaks-now' ? 'high' : verdict === 'breaks-tests' ? 'low' : 'medium';

const verbOf = (change: ChangeImpact['change']) =>
  change === 'removed' ? 'was removed' : change === 'added' ? 'was added' : 'changed';
const kindOf = (change: ChangeImpact) => change.kind.charAt(0).toUpperCase() + change.kind.slice(1);
const rank = (verdict: Verdict) => VERDICTS.indexOf(verdict);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Names and fields come from scanned code: untrusted, so control characters become spaces. */
// eslint-disable-next-line no-control-regex -- the point is to match control characters
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
