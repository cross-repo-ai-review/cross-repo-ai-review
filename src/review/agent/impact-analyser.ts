import { z } from 'zod';
import type { ModelCall } from './calls.js';
import { askInChunks, consentChunks, MAX_USES_PER_CALL, type Stopped } from './chunks.js';
import { definePrompt } from './prompt.js';
import type { RoleOutcome, RoleRunner, RoleSpec } from './runner.js';

/** The most uses judged in one review, so a PR that breaks hundreds cannot run up a bill. */
export const MAX_USES_PER_REVIEW = 20;

export { MAX_USES_PER_CALL };
export const ASSESSMENTS = ['breaks', 'safe', 'unsure'] as const;
export type Assessment = (typeof ASSESSMENTS)[number];

const answerSchema = z.object({
  assessments: z
    .array(
      z.object({
        id: z.string().min(1).max(20),
        assessment: z.enum(ASSESSMENTS),
        reason: z.string().min(1).max(400),
      }),
    )
    .max(MAX_USES_PER_CALL),
});

/** The first version. A change to the text is a new version, never an edit of this one. */
export const IMPACT_ANALYSER_V1 = definePrompt(
  'impact-analyser',
  1,
  [
    'You help review a pull request that changes something other repositories use.',
    'You are given a description of the change and, for each use, the code around it.',
    'For each use decide whether the change breaks it: "breaks" (it will fail or behave wrongly), "safe" (it will keep working), or "unsure" (the code shown does not settle it).',
    'Judge only the uses listed, by their ids. Never add a use that was not listed. Give each id exactly once.',
    'Give a reason of one sentence that points at the code you were shown, not at anything else.',
    'Reply with JSON only, in this form: {"assessments":[{"id":"u1","assessment":"breaks","reason":"…"}]}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: IMPACT_ANALYSER_V1,
  providerRole: 'reasoning',
  schema: answerSchema,
};

/** One use the scan could not judge, with the code around it. */
export interface UseToJudge {
  /** Stable within the review; the model answers by this. */
  id: string;
  repo: string;
  path: string;
  line: number;
  /** Why the scan was unsure. */
  reasons: readonly string[];
  /** The code around the use, with line numbers. */
  snippet: string;
  /** The consumer repo is marked local-only, so its code may only go to a local provider. */
  consumerLocalOnly: boolean;
}

export interface ImpactAnalysis {
  /** The judgement of each use the model answered for, by use id. */
  judged: Map<string, { assessment: Assessment; reason: string }>;
  calls: ModelCall[];
  /** What happened to the calls that could not be made or did not answer. */
  stopped: Stopped[];
}

export interface ImpactInput {
  /** What changed, in words made from the scan. Untrusted: it holds names from the repository. */
  change: string;
  /** The PR repo is marked local-only. */
  providerLocalOnly: boolean;
  uses: readonly UseToJudge[];
}

/**
 * Asks the model to judge uses the scan could not (architecture: Review agent, Impact analyser).
 * It only ever judges the uses it is given: an answer about an id it was not given is dropped, and
 * an id it left out stays unjudged. Uses from local-only repos go in calls of their own, because
 * a call may go only to a provider that may receive the code of every repo in it.
 */
export async function analyseImpact(
  runner: RoleRunner,
  input: ImpactInput,
  signal?: AbortSignal,
): Promise<ImpactAnalysis> {
  const judged: ImpactAnalysis['judged'] = new Map();
  const chunks = consentChunks(input.uses.slice(0, MAX_USES_PER_REVIEW), input.providerLocalOnly);
  const { calls, stopped } = await askInChunks(
    chunks,
    (chunk) => ask(runner, input.change, chunk.items, chunk.localOnly, signal),
    (chunk, value) => {
      const sent = new Set(chunk.items.map((u) => u.id));
      for (const a of value.assessments)
        if (sent.has(a.id) && !judged.has(a.id))
          judged.set(a.id, { assessment: a.assessment, reason: a.reason });
    },
  );
  return { judged, calls, stopped };
}

function ask(
  runner: RoleRunner,
  change: string,
  uses: readonly UseToJudge[],
  localOnly: boolean,
  signal?: AbortSignal,
): Promise<RoleOutcome<z.infer<typeof answerSchema>>> {
  return runner.run(
    spec,
    {
      task: `Judge each of these uses: ${uses.map((u) => u.id).join(', ')}.`,
      data: [
        { label: 'changed contract', text: change },
        ...uses.map((u) => ({
          label: `use ${u.id}`,
          text: [
            `Repository ${u.repo}, file ${u.path}, line ${String(u.line)} (marked >).`,
            ...(u.reasons.length > 0
              ? [`The scan was unsure because: ${u.reasons.join('; ')}`]
              : []),
            u.snippet,
          ].join('\n'),
        })),
      ],
    },
    { localOnly },
    signal,
  );
}
