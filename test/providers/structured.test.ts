import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { completeStructured } from '../../src/providers/structured.js';
import type {
  CompletionRequest,
  CompletionResult,
  ModelProvider,
} from '../../src/providers/types.js';

const schema = z.object({ verdict: z.enum(['safe', 'breaks']), reason: z.string() });

/** Answers from a script, and remembers what it was asked. */
function scripted(texts: string[]) {
  const asked: CompletionRequest[] = [];
  const provider: ModelProvider = {
    name: 'scripted',
    type: 'openai-compatible',
    dataLocation: 'local',
    complete: (request) => {
      asked.push(request);
      const result: CompletionResult = {
        text: texts[asked.length - 1] ?? '',
        model: 'm',
        usage: { inputTokens: 10, outputTokens: 3 },
        durationMs: 1,
      };
      return Promise.resolve(result);
    },
    testConnection: () => Promise.resolve({ ok: true, checks: [] }),
  };
  return { provider, asked };
}

const request: CompletionRequest = { messages: [{ role: 'user', content: 'judge' }] };

describe('completeStructured', () => {
  it('returns the validated value from one call', async () => {
    const { provider, asked } = scripted(['{"verdict":"safe","reason":"unused"}']);
    const { value, calls } = await completeStructured(provider, request, schema);
    expect(value).toEqual({ verdict: 'safe', reason: 'unused' });
    expect(calls).toHaveLength(1);
    expect(asked[0]?.json).toBe(true);
  });

  it('accepts JSON wrapped in a code fence', async () => {
    const { provider } = scripted(['```json\n{"verdict":"breaks","reason":"x"}\n```']);
    expect((await completeStructured(provider, request, schema)).value.verdict).toBe('breaks');
  });

  it('retries once with the problem shown, and counts both calls', async () => {
    const { provider, asked } = scripted([
      '{"verdict":"maybe"}',
      '{"verdict":"safe","reason":"ok"}',
    ]);
    const { value, calls } = await completeStructured(provider, request, schema);
    expect(value.verdict).toBe('safe');
    expect(calls).toHaveLength(2);
    const retry = asked[1]?.messages ?? [];
    expect(retry.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(retry[2]?.content).toContain('verdict');
  });

  it('gives up after the retry so the caller can fall back', async () => {
    const { provider, asked } = scripted(['nonsense', '{"verdict":"safe"}', 'never asked']);
    await expect(completeStructured(provider, request, schema)).rejects.toMatchObject({
      code: 'PROVIDER_OUTPUT_INVALID',
    });
    expect(asked).toHaveLength(2);
  });

  it('tells the caller of each call as it returns, so a failure after a call still counts its cost', async () => {
    const { provider } = scripted(['nonsense', 'still nonsense']);
    const seen: number[] = [];
    await expect(
      completeStructured(provider, request, schema, (call) => seen.push(call.usage.inputTokens)),
    ).rejects.toMatchObject({ code: 'PROVIDER_OUTPUT_INVALID' });
    expect(seen).toEqual([10, 10]);
  });

  it('does not retry a transport error', async () => {
    const { provider } = scripted([]);
    provider.complete = () => Promise.reject(new Error('down'));
    await expect(completeStructured(provider, request, schema)).rejects.toThrow('down');
  });
});
