import type { ModelCall } from './agent/calls.js';
import type { Stopped } from './agent/chunks.js';
import { analyseImpact, MAX_USES_PER_REVIEW, type UseToJudge } from './agent/impact-analyser.js';
import { verifyClaims } from './agent/verifier.js';
import { createAiContext, siteKey, type AiContext, type AiReviewInput } from './ai-context.js';
import { suggestFixes } from './ai-fixes.js';
import { writeOverview } from './ai-overview.js';
import type { AgentFinding } from './findings.js';

export type { AiReviewInput };

/**
 * What the model did in a review, for the summary. `nothing-to-judge` is the common case (the scan
 * was sure of every use) and is not mentioned to the reader.
 */
export type AiStatus =
  | { state: 'nothing-to-judge' }
  | {
      state: 'ran';
      /** Uses the model gave a note on, before the second check withdrew any. */
      judged: number;
      unjudged: number;
      /** What the second check made of the notes that claimed something. */
      checks: { confirmed: number; unconfirmed: number; withdrawn: number; unchecked: number };
    }
  | { state: 'not-run'; reason: 'no-model' | 'policy' | 'unreadable' }
  | { state: 'failed'; code: string };

export interface AiReview {
  findings: AgentFinding[];
  calls: ModelCall[];
  /** What the model made of the uses the scan was unsure about. */
  status: AiStatus;
  /** How many findings were given a suggested fix. */
  fixed: number;
  /** A few sentences on the whole review, when one could be written. */
  overview?: string;
}

interface Candidate {
  finding: number;
  consumer: number;
  use: UseToJudge;
}

/**
 * The impact analyser's part of a review. For the
 * uses the scan marked `at-risk` it reads the code around each use, read-only, at the commit the
 * line numbers belong to, and asks the model for a judgement that is attached to the use. The
 * verdicts stay what the scan computed. A use whose code cannot be read, or that the model leaves
 * out, simply has no note. Nothing here throws for a missing or failing model.
 */
export async function reviewWithModel(input: AiReviewInput): Promise<AiReview> {
  const ctx = createAiContext(input);
  const judged = await judgeUncertainUses(ctx);
  const fixes = await suggestFixes(ctx, judged.findings);
  const overview = await writeOverview(ctx, fixes.findings);
  // When the model had nothing to judge but was asked for fixes or an overview and could not
  // answer, say so: otherwise a provider that cannot be reached looks like a review that needed none.
  const failed = fixes.failed ?? overview.failed;
  const status: AiStatus =
    judged.status.state === 'nothing-to-judge' && failed !== undefined
      ? { state: 'failed', code: failed }
      : judged.status;
  return {
    findings: fixes.findings,
    calls: [...judged.calls, ...fixes.calls, ...overview.calls],
    status,
    fixed: fixes.fixed,
    ...(overview.text !== undefined && { overview: overview.text }),
  };
}

/**
 * The impact analyser and the verifier: judge the uses the scan could not, then check the notes.
 * Fixes and the overview come after, from what is left.
 */
async function judgeUncertainUses(
  ctx: AiContext,
): Promise<{ findings: AgentFinding[]; calls: ModelCall[]; status: AiStatus }> {
  const { input, versions, whyUnsure, repoOf } = ctx;
  const candidates: Candidate[] = [];
  let total = 0;
  for (const [f, finding] of input.findings.entries()) {
    for (const [c, consumer] of finding.consumers.entries()) {
      if (consumer.verdict !== 'at-risk') continue;
      total += 1;
      if (candidates.length >= MAX_USES_PER_REVIEW) continue;
      const repo = await repoOf(consumer.repo);
      const version = versions.get(siteKey(consumer.repo, consumer.path, consumer.line));
      const snippet =
        repo === undefined || version === undefined
          ? undefined
          : await ctx.snippetOf(repo, consumer.path, consumer.line, version);
      if (repo === undefined || snippet === undefined) {
        continue;
      }
      candidates.push({
        finding: f,
        consumer: c,
        use: {
          id: `u${String(candidates.length + 1)}`,
          repo: consumer.repo,
          path: consumer.path,
          line: consumer.line,
          reasons: whyUnsure.get(siteKey(consumer.repo, consumer.path, consumer.line)) ?? [],
          snippet,
          consumerLocalOnly: repo.localOnly,
        },
      });
    }
  }
  if (total === 0)
    return { findings: [...input.findings], calls: [], status: { state: 'nothing-to-judge' } };
  if (candidates.length === 0)
    return {
      findings: [...input.findings],
      calls: [],
      status: { state: 'not-run', reason: 'unreadable' },
    };

  const findings = input.findings.map((f) => ({
    ...f,
    consumers: f.consumers.map((c) => ({ ...c })),
  }));
  const calls: ModelCall[] = [];
  const stopped: Stopped[] = [];
  const tally = { judged: 0, confirmed: 0, unconfirmed: 0, withdrawn: 0, unchecked: 0 };
  for (const [f, finding] of input.findings.entries()) {
    const mine = candidates.filter((c) => c.finding === f);
    if (mine.length === 0) continue;
    const change = `${finding.title}\n${finding.reason}`;
    const analysis = await analyseImpact(
      input.runner,
      { change, providerLocalOnly: input.providerLocalOnly, uses: mine.map((c) => c.use) },
      input.signal,
    );
    calls.push(...analysis.calls);
    stopped.push(...analysis.stopped);
    const noted = new Map<string, Candidate>();
    for (const c of mine) {
      const note = analysis.judged.get(c.use.id);
      const target = findings[f]?.consumers[c.consumer];
      if (note === undefined || target === undefined) continue;
      target.ai = note;
      noted.set(c.use.id, c);
      tally.judged += 1;
    }

    // A second look, in a context of its own, at the notes that claim something. What becomes of
    // each is decided here, by code: supported stays, refuted goes, unclear is downgraded.
    const claims = [...noted.values()].flatMap((c) => {
      const note = analysis.judged.get(c.use.id);
      return note === undefined || note.assessment === 'unsure'
        ? []
        : [{ use: c.use, claim: { assessment: note.assessment, reason: note.reason } }];
    });
    if (claims.length === 0) continue;
    const verification = await verifyClaims(
      input.runner,
      { change, providerLocalOnly: input.providerLocalOnly, claims },
      input.signal,
    );
    calls.push(...verification.calls);
    stopped.push(...verification.stopped);
    for (const { use } of claims) {
      const outcome = verification.checked.get(use.id);
      const target = findings[f]?.consumers[noted.get(use.id)?.consumer ?? -1];
      if (target?.ai === undefined) continue;
      if (outcome === undefined) {
        tally.unchecked += 1;
      } else if (outcome.check === 'supported') {
        target.ai = { ...target.ai, check: 'confirmed' };
        tally.confirmed += 1;
      } else if (outcome.check === 'refuted') {
        delete target.ai;
        tally.withdrawn += 1;
      } else {
        target.ai = {
          assessment: 'unsure',
          reason: `Could not be confirmed. ${target.ai.reason}`.slice(0, 400),
          check: 'unconfirmed',
        };
        tally.unconfirmed += 1;
      }
    }
  }

  return { findings, calls, status: statusOf(tally, total, stopped) };
}

function statusOf(
  tally: {
    judged: number;
    confirmed: number;
    unconfirmed: number;
    withdrawn: number;
    unchecked: number;
  },
  total: number,
  stopped: readonly Stopped[],
): AiStatus {
  if (tally.judged > 0) {
    const { judged, ...checks } = tally;
    return { state: 'ran', judged, unjudged: total - judged, checks };
  }
  const refused = stopped.find((s) => s.reason === 'no-model');
  if (refused !== undefined)
    return {
      state: 'not-run',
      reason: refused.code === 'blocked-by-policy' ? 'policy' : 'no-model',
    };
  const failed = stopped.find((s) => s.reason === 'failed');
  if (failed !== undefined) return { state: 'failed', code: failed.code };
  return {
    state: 'ran',
    judged: 0,
    unjudged: total,
    checks: { confirmed: 0, unconfirmed: 0, withdrawn: 0, unchecked: 0 },
  };
}
