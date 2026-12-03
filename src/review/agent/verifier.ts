import { z } from 'zod';
import { askInChunks, consentChunks, MAX_USES_PER_CALL, type Stopped } from './chunks.js';
import type { ModelCall } from './calls.js';
import type { Assessment, UseToJudge } from './impact-analyser.js';
import { definePrompt } from './prompt.js';
import type { RoleOutcome, RoleRunner, RoleSpec } from './runner.js';

export const CHECKS = ['supported', 'refuted', 'unclear'] as const;
export type Check = (typeof CHECKS)[number];

const answerSchema = z.object({
  checks: z
    .array(
      z.object({
        id: z.string().min(1).max(20),
        check: z.enum(CHECKS),
        reason: z.string().min(1).max(400),
      }),
    )
    .max(MAX_USES_PER_CALL),
});

/**
 * The first version. The verifier is asked to look for what contradicts a claim, not to judge the
 * use afresh: asked the same question again, a model would mostly repeat itself.
 */
export const VERIFIER_V1 = definePrompt(
  'verifier',
  1,
  [
    'You check claims that someone else made about code, and you work against the claim: you look for what in the code shown contradicts it.',
    'Each claim is about one use of something a pull request changed. You are given the code around the use and the claim with its reason.',
    'Answer "supported" only if the code shown itself proves the claim. Answer "refuted" if the code shown contradicts it. Answer "unclear" if the code shown does not settle it. Do not use anything that is not shown.',
    'A claim that "breaks" means the use will fail or behave wrongly after the change; "safe" means it will keep working.',
    'Check only the claims listed, by their ids, each exactly once. Give a reason of one sentence that points at the code.',
    'Reply with JSON only, in this form: {"checks":[{"id":"u1","check":"supported","reason":"…"}]}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: VERIFIER_V1,
  providerRole: 'reasoning',
  schema: answerSchema,
};

/** A claim to check: the use with its code, and what the analyser said about it. */
export interface ClaimToCheck {
  use: UseToJudge;
  claim: { assessment: Exclude<Assessment, 'unsure'>; reason: string };
}

export interface Verification {
  /** The outcome of each claim the verifier answered for, by use id. */
  checked: Map<string, { check: Check; reason: string }>;
  calls: ModelCall[];
  stopped: Stopped[];
}

export interface VerifyInput {
  /** What changed, in words made from the scan. Untrusted. */
  change: string;
  providerLocalOnly: boolean;
  claims: readonly ClaimToCheck[];
}

/**
 * Checks claims in a context of its own (architecture: Review agent, Verifier): it sees the code
 * and the claim, and nothing of how the claim was reached. It can only answer for the claims it
 * is given; an answer about another id is dropped, and a claim it leaves out stays unchecked. What
 * to do with the outcome is decided by code, not here. Consent is as for the impact analyser: a
 * call goes only to a provider that may receive the code of every repo in it.
 */
export async function verifyClaims(
  runner: RoleRunner,
  input: VerifyInput,
  signal?: AbortSignal,
): Promise<Verification> {
  const checked: Verification['checked'] = new Map();
  const chunks = consentChunks(
    input.claims.map((c) => ({ ...c, consumerLocalOnly: c.use.consumerLocalOnly })),
    input.providerLocalOnly,
  );
  const { calls, stopped } = await askInChunks(
    chunks,
    (chunk) => ask(runner, input.change, chunk.items, chunk.localOnly, signal),
    (chunk, value) => {
      const sent = new Set(chunk.items.map((c) => c.use.id));
      for (const a of value.checks)
        if (sent.has(a.id) && !checked.has(a.id))
          checked.set(a.id, { check: a.check, reason: a.reason });
    },
  );
  return { checked, calls, stopped };
}

function ask(
  runner: RoleRunner,
  change: string,
  claims: readonly ClaimToCheck[],
  localOnly: boolean,
  signal?: AbortSignal,
): Promise<RoleOutcome<z.infer<typeof answerSchema>>> {
  return runner.run(
    spec,
    {
      task: `Check each of these claims: ${claims.map((c) => c.use.id).join(', ')}.`,
      data: [
        { label: 'changed contract', text: change },
        ...claims.map(({ use, claim }) => ({
          label: `claim ${use.id}`,
          text: [
            `Repository ${use.repo}, file ${use.path}, line ${String(use.line)} (marked >).`,
            `Claim: this use ${claim.assessment === 'breaks' ? 'breaks' : 'is safe'}.`,
            `Reason given: ${claim.reason}`,
            use.snippet,
          ].join('\n'),
        })),
      ],
    },
    { localOnly },
    signal,
  );
}
