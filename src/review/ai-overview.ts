import type { ModelCall } from './agent/calls.js';
import { summarise } from './agent/summariser.js';
import type { AiContext } from './ai-context.js';
import type { AgentFinding } from './findings.js';

/**
 * The overview of a review. Written only when the
 * scan found something, because a review that finds nothing needs no summary. The call is kept off
 * an external provider when any repo it names is local-only.
 */
export async function writeOverview(
  ctx: AiContext,
  findings: readonly AgentFinding[],
): Promise<{ text?: string; calls: ModelCall[]; failed?: string }> {
  const hit = findings.filter(
    (f) => f.category === 'cross_repo_breaking' && f.consumers.length > 0,
  );
  if (hit.length === 0 || ctx.input.verdict === 'safe') return { calls: [] };

  let anyLocalOnly = ctx.input.providerLocalOnly;
  for (const repo of new Set(hit.flatMap((f) => f.consumers.map((c) => c.repo))))
    if ((await ctx.repoOf(repo))?.localOnly === true) anyLocalOnly = true;

  const lines = hit.map((f) => {
    const repos = new Set(f.consumers.map((c) => c.repo)).size;
    return `- ${f.title}. ${f.reason} ${String(f.consumers.length)} use${f.consumers.length === 1 ? '' : 's'} in ${String(repos)} repo${repos === 1 ? '' : 's'}.`;
  });
  return summarise(
    ctx.input.runner,
    { verdict: ctx.input.verdict, findings: lines, anyLocalOnly },
    ctx.input.signal,
  );
}
