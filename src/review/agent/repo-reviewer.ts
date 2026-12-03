import { z } from 'zod';
import { commentableLines } from '../../hosts/github/diff.js';
import type { ChangedFile } from '../../hosts/types.js';
import { hasControlCharacters } from '../../lib/text.js';
import { agentFindingSchema, SEVERITIES, type AgentFinding } from '../findings.js';
import type { ModelCall } from './calls.js';
import { definePrompt } from './prompt.js';
import { checkRepoReports } from './repo-checker.js';
import type { RoleRunner, RoleSpec } from './runner.js';

/** The categories a repo review may use; a cross-repo break is only ever found by the scan. */
export const REPO_REVIEW_CATEGORIES = ['static', 'security', 'unit_test', 'integration'] as const;

/** The most findings kept from one review, worst first, so a noisy prompt cannot bury the PR in comments. */
export const MAX_REPO_FINDINGS = 10;
/** The most files read in one review. */
export const MAX_REVIEW_FILES = 20;
/** Characters of diff and code put to the model in one review (about 15,000 tokens) at most. */
export const REVIEW_BUDGET_CHARS = 30_000;
/** Characters the role's instructions, the data rules and the task take from the model's window. */
export const FIXED_OVERHEAD_CHARS = 4_000;
/** Characters each file's fence and path line take. */
export const PER_FILE_OVERHEAD_CHARS = 150;
/** The highest severity a finding keeps when a second look did not confirm it. */
export const UNCONFIRMED_SEVERITY: (typeof SEVERITIES)[number] = 'medium';
/** The most of one file's diff shown; the rest of that file is not reviewed. */
export const MAX_PATCH_CHARS = 8_000;

const answerSchema = z.object({ findings: z.array(z.unknown()).max(50) });

/**
 * The second version: a problem may be named only on a line the change added (the first allowed
 * unchanged lines too, and a model reported things about code the change did not touch).
 */
export const REPO_REVIEWER_V2 = definePrompt(
  'repo-reviewer',
  2,
  [
    'You review a pull request for the people who own the repository, against criteria they wrote.',
    'You are given the changes of some files of the pull request. Each added or unchanged line carries its line number in the new version of the file. Lines that start with "+" were added by this pull request, a space means unchanged, and "-" means removed.',
    'Report a problem only when it is in a line that starts with "+" and shows a line number, and only when the code shown supports it. Never report a problem in an unchanged or a removed line. Do not report style preferences the criteria do not ask for, and do not guess about code you were not shown.',
    `Give each problem a category: ${REPO_REVIEW_CATEGORIES.join(', ')} (static: bugs and maintainability; security; unit_test: missing or weak tests; integration: how this part works with others). Give a severity: ${SEVERITIES.join(', ')}.`,
    'Give a title of one short line, the path and line number, and a reason of one or two sentences that points at the code. Report at most ten problems, the worst first. If there are none, report none.',
    'Reply with JSON only, in this form: {"findings":[{"category":"security","severity":"high","title":"…","path":"src/a.ts","line":12,"reason":"…"}]}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: REPO_REVIEWER_V2,
  providerRole: 'reasoning',
  schema: answerSchema,
};

const itemSchema = z
  .object({
    category: z.enum(REPO_REVIEW_CATEGORIES),
    severity: z.enum(SEVERITIES),
    title: z.string().min(1).max(200),
    path: z.string().min(1).max(1_000),
    line: z.number().int().min(1),
    reason: z.string().min(1).max(2_000),
  })
  .strict();

/** A file chosen for the review, as the model is shown it. */
export interface FileToReview {
  path: string;
  /** The diff, cut at `MAX_PATCH_CHARS`, with new-file line numbers. */
  shown: string;
  /** The added lines of the new file that `shown` carries a number for: the only lines a finding may name. */
  lines: ReadonlySet<number>;
}

const NOISE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$|\.(min\.js|map|svg|png|jpe?g|gif|ico|woff2?)$/i;

/** The files that can be read at all: with a diff, and not a lock file or a built asset. Smaller diffs first. */
export function candidateFiles(files: readonly ChangedFile[]): FileToReview[] {
  return files
    .filter((f) => f.patch !== undefined && f.patch !== '' && !NOISE.test(f.path))
    .map((f) => numbered(f.path, f.patch ?? ''))
    .sort((a, b) => a.shown.length - b.shown.length);
}

/**
 * How many characters of files one review may send: the most we ever send, or what the provider's
 * window leaves after the instructions and the criteria, if that is less. `room` is `undefined`
 * when no provider may be used; the review then asks nobody, so the usual limit does.
 */
export function reviewBudget(room: number | undefined, criteriaChars: number): number {
  if (room === undefined) return REVIEW_BUDGET_CHARS;
  return Math.max(0, Math.min(REVIEW_BUDGET_CHARS, room - FIXED_OVERHEAD_CHARS - criteriaChars));
}

/**
 * Picks the files to read within the budget. The files in `first` (paths, in order; the planner's
 * choice) are tried first, then the others, the smaller diffs first, so that as many files as
 * possible are covered. A file that no longer fits is passed over. The caller says how many were
 * left out.
 */
export function selectFiles(
  candidates: readonly FileToReview[],
  first: readonly string[] = [],
  budget: number = REVIEW_BUDGET_CHARS,
): FileToReview[] {
  const byPath = new Map(candidates.map((c) => [c.path, c]));
  const planned = [...new Set(first)].flatMap((path) => {
    const file = byPath.get(path);
    return file === undefined ? [] : [file];
  });
  const ordered = [...planned, ...candidates.filter((c) => !planned.includes(c))];
  const chosen: FileToReview[] = [];
  let used = 0;
  for (const file of ordered) {
    if (chosen.length >= MAX_REVIEW_FILES) break;
    const size = file.shown.length + PER_FILE_OVERHEAD_CHARS;
    if (used + size > budget) continue;
    chosen.push(file);
    used += size;
  }
  return chosen;
}

/** Puts the new-file line number in front of every added or kept line, and cuts the diff at the limit. */
export function numbered(path: string, patch: string): FileToReview {
  const lines = new Set<number>();
  const out: string[] = [];
  let size = 0;
  let next = 0;
  for (const text of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    let row: string;
    if (hunk !== null) {
      next = Number(hunk[1]);
      row = text;
    } else if (text.startsWith('+') || text.startsWith(' ')) {
      if (text.startsWith('+')) lines.add(next);
      row = `${String(next).padStart(5)} | ${text.slice(0, 300)}`;
      next += 1;
    } else if (text.startsWith('-')) {
      row = `      | ${text.slice(0, 300)}`;
    } else continue;
    if (size + row.length + 1 > MAX_PATCH_CHARS) {
      out.push('… (the rest of this file is not shown)');
      break;
    }
    out.push(row);
    size += row.length + 1;
  }
  // Only lines the diff really holds can be named, whatever the numbering above did.
  const real = commentableLines(patch).head;
  for (const n of lines) if (!real.has(n)) lines.delete(n);
  return { path, shown: out.join('\n'), lines };
}

export interface RepoReview {
  findings: AgentFinding[];
  calls: ModelCall[];
  /** Why some answers were not kept, for the log. */
  dropped: string[];
  /** What the second look made of the findings the model gave. */
  checks: { confirmed: number; unconfirmed: number; withdrawn: number };
}

export type RepoReviewOutcome =
  | ({ kind: 'ran' } & RepoReview)
  | { kind: 'no-model'; reason: string; calls: ModelCall[] }
  | { kind: 'failed'; code: string; calls: ModelCall[] };

/**
 * The repo reviewer (architecture: Review agent, Repo reviewer): the PR's own changes read against
 * the repo's review prompt. The prompt is the instructions; the diff is data. What comes back is
 * kept only if code can tie it to a line the PR really changed or kept in view, at most
 * `MAX_REPO_FINDINGS` of them, worst first. The findings are advice: none changes a verdict.
 */
export async function reviewRepo(
  runner: RoleRunner,
  input: {
    repoId: string;
    criteria: string;
    files: readonly FileToReview[];
    localOnly: boolean;
    /** What one call to the provider can take; the second look is sized by it. */
    room?: number;
  },
  signal?: AbortSignal,
): Promise<RepoReviewOutcome> {
  const outcome = await runner.run(
    spec,
    {
      task: 'Review the changes below against the criteria. Name only lines that carry a number.',
      criteria: input.criteria,
      data: input.files.map((f, i) => ({
        label: `changed file ${String(i + 1)}`,
        text: `path: ${f.path}\n${f.shown}`,
      })),
    },
    { localOnly: input.localOnly },
    signal,
  );
  if (outcome.kind === 'no-model')
    return { kind: 'no-model', reason: outcome.reason, calls: outcome.calls };
  if (outcome.kind === 'failed')
    return { kind: 'failed', code: outcome.code, calls: outcome.calls };

  const byPath = new Map(input.files.map((f) => [f.path, f]));
  const kept: AgentFinding[] = [];
  const dropped: string[] = [];
  outcome.value.findings.forEach((raw, index) => {
    const item = itemSchema.safeParse(raw);
    if (!item.success) return void dropped.push(`finding ${String(index)}: not in the form asked`);
    const f = item.data;
    if (hasControlCharacters(f.title)) return void dropped.push(`finding ${String(index)}: title`);
    if (byPath.get(f.path)?.lines.has(f.line) !== true)
      return void dropped.push(`finding ${String(index)}: not on a line that was shown`);
    const built = agentFindingSchema.safeParse({
      category: f.category,
      severity: f.severity,
      title: f.title,
      provider: { repo: input.repoId, path: f.path, line: f.line, side: 'head' },
      consumers: [],
      reason: f.reason,
      fixes: [],
    });
    if (!built.success) return void dropped.push(`finding ${String(index)}: not a valid finding`);
    kept.push(built.data);
  });
  const rank = (s: AgentFinding['severity']) => SEVERITIES.indexOf(s);
  const unique = new Map<string, AgentFinding>();
  for (const f of kept.sort((a, b) => rank(a.severity) - rank(b.severity))) {
    const key = `${f.category}\u0000${f.provider.path}\u0000${f.title.toLowerCase()}`;
    // The worst of the same finding given twice stays: they are sorted worst first.
    if (!unique.has(key)) unique.set(key, f);
  }
  const top = [...unique.values()].slice(0, MAX_REPO_FINDINGS);
  if (unique.size > top.length)
    dropped.push(`only the first ${String(MAX_REPO_FINDINGS)} are kept`);

  // A second look, in a context of its own: a model that reads code wrongly once would mostly
  // repeat itself if asked again, so the checker is asked to find what contradicts the report.
  // Code applies the outcome and can only weaken a finding: refuted is removed, and one that is not
  // confirmed (unclear, unchecked, or the checker unavailable) keeps its place but not a high severity.
  const calls = [...outcome.calls];
  const reports = top.flatMap((f, i) => {
    const file = byPath.get(f.provider.path);
    return file === undefined
      ? []
      : [
          {
            id: `r${String(i + 1)}`,
            title: f.title,
            reason: f.reason,
            path: f.provider.path,
            line: f.provider.line,
            context: contextOf(file, f.provider.line),
          },
        ];
  });
  const looked = await checkRepoReports(
    runner,
    { reports, localOnly: input.localOnly, ...(input.room !== undefined && { room: input.room }) },
    signal,
  );
  calls.push(...looked.calls);
  const checks = { confirmed: 0, unconfirmed: 0, withdrawn: 0 };
  const final: AgentFinding[] = [];
  top.forEach((f, i) => {
    const verdict = looked.checked.get(`r${String(i + 1)}`);
    if (verdict?.check === 'refuted') {
      checks.withdrawn += 1;
      dropped.push(`finding ${f.title}: withdrawn after a second look`);
    } else if (verdict?.check === 'supported') {
      checks.confirmed += 1;
      final.push({ ...f, check: 'confirmed' });
    } else {
      checks.unconfirmed += 1;
      const capped =
        rank(f.severity) < rank(UNCONFIRMED_SEVERITY) ? UNCONFIRMED_SEVERITY : f.severity;
      final.push({ ...f, severity: capped, check: 'unconfirmed' });
    }
  });
  return { kind: 'ran', findings: final, calls, dropped, checks };
}

/** The numbered lines of the diff around a line, for the second look. */
export function contextOf(file: FileToReview, line: number, radius = 8): string {
  const rows = file.shown.split('\n');
  const at = rows.findIndex((r) => r.startsWith(`${String(line).padStart(5)} |`));
  if (at === -1) return rows.slice(0, 2 * radius + 1).join('\n');
  return rows.slice(Math.max(0, at - radius), at + radius + 1).join('\n');
}
