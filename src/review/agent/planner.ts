import { z } from 'zod';
import type { ModelCall } from './calls.js';
import { definePrompt } from './prompt.js';
import type { RoleRunner, RoleSpec } from './runner.js';

/** The most files listed to the planner; a PR with more is listed smallest diffs first. */
export const MAX_PLANNED_LISTING = 200;
/** Characters kept free in the window for the instructions, the data rules and the task. */
const OVERHEAD_CHARS = 3_000;
/** The most files the planner may put first. */
export const MAX_PLANNED_FILES = 20;

const answerSchema = z.object({ order: z.array(z.string().max(20)).max(MAX_PLANNED_LISTING) });

/** The first version. A change to the text is a new version, never an edit of this one. */
export const PLANNER_V1 = definePrompt(
  'planner',
  1,
  [
    'You help plan the review of a pull request that is too large to read in full.',
    'You are given the review criteria of the repository and a list of the files the pull request changes, each with an id, how many lines changed, and whether it declares something that other repositories use.',
    `Choose up to ${String(MAX_PLANNED_FILES)} files that are the most worth reading against the criteria, the most important first. Prefer files where the criteria are most likely to matter and files that declare something other repositories use. Skip files that are unlikely to matter, such as generated files and plain data.`,
    'You see only names and sizes, not code. Judge by them and do not guess more. Use only the ids listed, each at most once.',
    'Reply with JSON only, in this form: {"order":["f3","f1"]}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: PLANNER_V1,
  providerRole: 'reasoning',
  schema: answerSchema,
};

export interface PlanFile {
  path: string;
  /** Characters of the diff that would be shown, as a measure of size. */
  size: number;
  /** The file declares a contract this PR changed. */
  holdsContract: boolean;
}

export interface Plan {
  /** Paths, most important first; empty when the planner could not help. */
  order: string[];
  calls: ModelCall[];
}

/**
 * Picks which files of a large PR the repo reviewer reads first (architecture: Review agent,
 * Planner). Only called when not every file fits the reviewer's budget. It sees names and sizes,
 * never code, and its answer is a list of ids that code maps back to files: an id it was not given
 * and a repeated id are ignored. Any failure or refusal is an empty plan, and the reviewer falls
 * back to the smaller diffs first, so the planner can only improve the choice, never block it.
 */
export async function planReview(
  runner: RoleRunner,
  input: {
    criteria: string;
    files: readonly PlanFile[];
    localOnly: boolean;
    /** What one call to the provider can take; the listing is cut to fit. */
    room?: number;
  },
  signal?: AbortSignal,
): Promise<Plan> {
  const listed: PlanFile[] = [];
  let used = OVERHEAD_CHARS + input.criteria.length;
  for (const file of input.files.slice(0, MAX_PLANNED_LISTING)) {
    const size = file.path.length + 80;
    if (input.room !== undefined && used + size > input.room) break;
    listed.push(file);
    used += size;
  }
  if (listed.length === 0) return { order: [], calls: [] };
  const outcome = await runner.run(
    spec,
    {
      task: 'Choose the files to read first.',
      criteria: input.criteria,
      data: [
        {
          label: 'changed files',
          text: listed
            .map(
              (f, i) =>
                `f${String(i + 1)} | ${f.path} | ${String(f.size)} characters of diff${f.holdsContract ? ' | declares something other repositories use' : ''}`,
            )
            .join('\n'),
        },
      ],
    },
    { localOnly: input.localOnly },
    signal,
  );
  if (outcome.kind !== 'ok') return { order: [], calls: outcome.calls };

  const order: string[] = [];
  const seen = new Set<string>();
  for (const id of outcome.value.order) {
    const index = /^f([1-9]\d*)$/.exec(id.trim())?.[1];
    const file = index === undefined ? undefined : listed[Number(index) - 1];
    if (file === undefined || seen.has(file.path)) continue;
    seen.add(file.path);
    order.push(file.path);
    if (order.length >= MAX_PLANNED_FILES) break;
  }
  return { order, calls: outcome.calls };
}
