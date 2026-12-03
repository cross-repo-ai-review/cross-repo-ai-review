import { z } from 'zod';
import type { ModelCall } from './calls.js';
import { definePrompt } from './prompt.js';
import { CHECKS, type Check } from './verifier.js';
import type { RoleRunner, RoleSpec } from './runner.js';

/** Characters kept free in the window for the instructions and the task. */
const OVERHEAD_CHARS = 3_000;

const answerSchema = z.object({
  checks: z
    .array(
      z.object({
        id: z.string().min(1).max(20),
        check: z.enum(CHECKS),
        reason: z.string().min(1).max(400),
      }),
    )
    .max(20),
});

/**
 * The first version. Like the verifier of the impact analyser it works against the claim: asked
 * the same question again, a model would mostly repeat itself.
 */
export const REPO_CHECKER_V1 = definePrompt(
  'repo-checker',
  1,
  [
    'You check problems that someone else reported in a change to code, and you work against the report: you look for what in the code shown contradicts it.',
    'Each report names a line and gives a title and a reason. You are given the lines of the change around it, in the new version of the file; lines that start with "+" were added, a space means unchanged, "-" means removed.',
    'Answer "supported" only if the code shown itself proves the problem is there. Answer "refuted" if the code shown contradicts the report, for example when it says something is missing and it is there. Answer "unclear" if the code shown does not settle it. Do not use anything that is not shown.',
    'Check only the reports listed, by their ids, each exactly once. Give a reason of one sentence that points at the code.',
    'Reply with JSON only, in this form: {"checks":[{"id":"r1","check":"supported","reason":"…"}]}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: REPO_CHECKER_V1,
  providerRole: 'reasoning',
  schema: answerSchema,
};

export interface ReportToCheck {
  id: string;
  title: string;
  reason: string;
  path: string;
  line: number;
  /** The numbered lines of the diff around the line. */
  context: string;
}

export interface RepoChecks {
  /** The outcome for each report the checker answered for, by id. */
  checked: Map<string, { check: Check; reason: string }>;
  calls: ModelCall[];
}

/**
 * The second look at what the repo reviewer reported (architecture: Review agent, Verifier). It sees
 * the code around each reported line and the report, not how it was reached, and can only answer for
 * the reports it is given. How many fit is decided by the window (`room`); the rest stay unchecked,
 * and what to do with an outcome, or with none, is decided by code, not here.
 */
export async function checkRepoReports(
  runner: RoleRunner,
  input: { reports: readonly ReportToCheck[]; room?: number; localOnly: boolean },
  signal?: AbortSignal,
): Promise<RepoChecks> {
  const blocks = input.reports.map((r) => ({
    id: r.id,
    block: {
      label: `report ${r.id}`,
      text: [
        `File ${r.path}, line ${String(r.line)}.`,
        `Title: ${r.title}`,
        `Reason given: ${r.reason}`,
        r.context,
      ].join('\n'),
    },
  }));
  const fitted: typeof blocks = [];
  let used = OVERHEAD_CHARS;
  for (const b of blocks) {
    const size = b.block.text.length + 80;
    if (input.room !== undefined && used + size > input.room) break;
    fitted.push(b);
    used += size;
  }
  const checked: RepoChecks['checked'] = new Map();
  if (fitted.length === 0) return { checked, calls: [] };

  const outcome = await runner.run(
    spec,
    {
      task: `Check each of these reports: ${fitted.map((f) => f.id).join(', ')}.`,
      data: fitted.map((f) => f.block),
    },
    { localOnly: input.localOnly },
    signal,
  );
  if (outcome.kind !== 'ok') return { checked, calls: outcome.calls };
  const sent = new Set(fitted.map((f) => f.id));
  for (const a of outcome.value.checks)
    if (sent.has(a.id) && !checked.has(a.id))
      checked.set(a.id, { check: a.check, reason: a.reason });
  return { checked, calls: outcome.calls };
}
