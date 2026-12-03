import type { ModelCall } from './agent/calls.js';
import { MAX_FIX_FINDINGS, MAX_FIX_USES, writeFixes, type FixSite } from './agent/fix-writer.js';
import { symbolsOf } from './agent/grounding.js';
import { siteKey, type AiContext } from './ai-context.js';
import type { AgentFinding } from './findings.js';

const MAX_FIXES_PER_FINDING = 5;

/** A break the scan stated, or one a second check confirmed: the only kind worth a suggested fix. */
const isConfirmedBreak = (c: AgentFinding['consumers'][number]) =>
  c.verdict === 'breaks-now' ||
  c.verdict === 'breaks-on-upgrade' ||
  (c.ai?.assessment === 'breaks' && c.ai.check === 'confirmed');

const RANK = { 'breaks-now': 0, 'breaks-on-upgrade': 1, 'at-risk': 2, 'breaks-tests': 3 } as const;

/**
 * Suggests fixes for the confirmed breaks. For
 * each of the first few such findings it reads the provider's code at the line of the change and
 * a few of the uses that break, and asks the fix writer for a change to the provider, to the users,
 * or both. A finding whose code cannot be read, or that the model has nothing to say about, simply
 * has no fix. The fixes are text for a person to read; nothing applies them.
 */
export async function suggestFixes(
  ctx: AiContext,
  findings: readonly AgentFinding[],
): Promise<{ findings: AgentFinding[]; calls: ModelCall[]; fixed: number; failed?: string }> {
  const out = findings.map((f) => ({ ...f, fixes: [...f.fixes] }));
  const calls: ModelCall[] = [];
  let fixed = 0;
  let failed: string | undefined;
  const { input } = ctx;
  const eligible = out
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f.category === 'cross_repo_breaking' && f.consumers.some(isConfirmedBreak))
    .slice(0, MAX_FIX_FINDINGS);

  for (const { f, i } of eligible) {
    const before = f.provider.side === 'base';
    const providerCode = await ctx.snippetAtCommit(
      input.providerRepo,
      f.provider.path,
      f.provider.line,
      before ? input.commits.base : input.commits.head,
    );
    if (providerCode === undefined) continue;

    const uses: FixSite[] = [];
    const worst = f.consumers
      .filter(isConfirmedBreak)
      .sort((a, b) => RANK[a.verdict] - RANK[b.verdict]);
    for (const c of worst) {
      if (uses.length >= MAX_FIX_USES) break;
      const repo = await ctx.repoOf(c.repo);
      const version = ctx.versions.get(siteKey(c.repo, c.path, c.line));
      const snippet =
        repo === undefined || version === undefined
          ? undefined
          : await ctx.snippetOf(repo, c.path, c.line, version);
      if (repo !== undefined && snippet !== undefined)
        uses.push({
          repo: c.repo,
          path: c.path,
          line: c.line,
          snippet,
          consumerLocalOnly: repo.localOnly,
        });
    }
    if (uses.length === 0) continue;

    const result = await writeFixes(
      input.runner,
      {
        change: `${f.title}\n${f.reason}`,
        provider: {
          repo: f.provider.repo,
          path: f.provider.path,
          line: f.provider.line,
          version: before ? 'before the change' : 'after the change',
          snippet: providerCode,
        },
        uses,
        symbols: symbolsOf(f),
        providerLocalOnly: input.providerLocalOnly,
      },
      input.signal,
    );
    calls.push(...result.calls);
    failed ??= result.stopped.find((s) => s.reason === 'failed')?.code;
    const target = out[i];
    if (target === undefined || result.fixes.length === 0) continue;
    target.fixes = [...target.fixes, ...result.fixes].slice(0, MAX_FIXES_PER_FINDING);
    fixed += 1;
  }
  return { findings: out, calls, fixed, ...(failed !== undefined && { failed }) };
}
