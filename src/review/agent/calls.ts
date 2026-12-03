import { z } from 'zod';

/** One call to a model, as kept on the run: what it cost and how long it took (architecture: Scale, reliability and cost). */
export const modelCallSchema = z.object({
  role: z.string().min(1).max(64),
  /** The prompt and its version, such as `impact-analyser@1`, so a change in findings can be traced to a change in the prompt. */
  prompt: z.string().min(1).max(100),
  provider: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  durationMs: z.number().int().min(0),
});
export type ModelCall = z.infer<typeof modelCallSchema>;

/** A run keeps at most this many calls; the totals still count every one. */
export const MAX_MODEL_CALLS = 200;

export function totalsOf(calls: readonly ModelCall[]): { input: number; output: number } {
  return calls.reduce(
    (sum, c) => ({ input: sum.input + c.inputTokens, output: sum.output + c.outputTokens }),
    { input: 0, output: 0 },
  );
}
