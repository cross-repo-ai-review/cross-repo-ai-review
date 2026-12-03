import type { z } from 'zod';
import {
  ProviderOutputInvalidError,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
} from './types.js';

export interface StructuredResult<T> {
  value: T;
  /** Every call made, retry included, so the cost estimator sees all of them. */
  calls: CompletionResult[];
}

/**
 * Asks for JSON and validates it against `schema` (CLAUDE.md: Model providers). On a schema
 * failure it asks once more, showing the model what was wrong, and then gives up with
 * `PROVIDER_OUTPUT_INVALID` so the caller falls back to the deterministic findings. Transport
 * errors are not retried here; the job's own retries handle them.
 */
export async function completeStructured<T>(
  provider: ModelProvider,
  request: CompletionRequest,
  schema: z.ZodType<T>,
  /** Told of each call as soon as it returns, so one that is followed by a failure is still counted. */
  onCall?: (call: CompletionResult) => void,
): Promise<StructuredResult<T>> {
  const calls: CompletionResult[] = [];
  let current = { ...request, json: true };
  let problem = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await provider.complete(current);
    calls.push(result);
    onCall?.(result);
    const parsed = parse(result.text, schema);
    if (parsed.ok) return { value: parsed.value, calls };
    problem = parsed.problem;
    current = {
      ...request,
      json: true,
      messages: [
        ...request.messages,
        { role: 'assistant', content: result.text },
        {
          role: 'user',
          content: `That answer was not valid: ${problem}. Reply again with only the corrected JSON.`,
        },
      ],
    };
  }
  throw new ProviderOutputInvalidError(provider.name, problem);
}

function parse<T>(
  text: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; problem: string } {
  let json: unknown;
  try {
    json = JSON.parse(stripFence(text));
  } catch {
    return { ok: false, problem: 'it is not JSON' };
  }
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    problem: result.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'value'}: ${i.message}`)
      .join('; '),
  };
}

/** Models often wrap JSON in a code fence even when told not to. */
const stripFence = (text: string): string =>
  text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
