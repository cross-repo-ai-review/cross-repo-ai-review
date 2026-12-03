import { z } from 'zod';
import { startConnectionTest } from '../../../src/providers/connection-test.js';
import { jsonCall, type Fetch } from '../../../src/providers/http.js';
import {
  ProviderConfigError,
  ProviderResponseError,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
  type ProviderConfig,
} from '../../../src/providers/types.js';

/** What the imaginary "Acme" text API answers to `POST /v1/generate`. */
const generated = z.object({
  text: z.string().min(1),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
});

/**
 * An adapter for an imaginary API that takes one prompt and answers with text. A real one is
 * `anthropic.ts` or `openai-compatible.ts`; this shows the same parts in the fewest lines.
 */
export function createAcmeProvider(config: ProviderConfig, doFetch: Fetch = fetch): ModelProvider {
  // Refuse a configuration that cannot work, at build time, with a message an admin can act on.
  if (config.credential === undefined)
    throw new ProviderConfigError(config.name, 'the Acme API needs a credential');
  const base = (config.baseUrl ?? 'https://api.acme.example').replace(/\/+$/, '');

  // Every request goes through `jsonCall`: a time limit, a size limit, no redirects, and the
  // secret taken out of any error message it makes.
  const call = (path: string, method: 'GET' | 'POST', body?: unknown, signal?: AbortSignal) =>
    jsonCall({
      provider: config.name,
      url: `${base}${path}`,
      method,
      headers: { authorization: `Bearer ${config.credential}` },
      body,
      timeoutMs: config.timeoutMs,
      ...(signal && { signal }),
      fetch: doFetch,
      secrets: [config.credential],
    });

  const complete = async (request: CompletionRequest): Promise<CompletionResult> => {
    const started = Date.now();
    const raw = await call(
      '/v1/generate',
      'POST',
      {
        model: config.model,
        system: request.system,
        // This API takes one prompt, so the conversation is flattened.
        prompt: request.messages.map((m) => `${m.role}: ${m.content}`).join('\n'),
        // Never above the provider's own limit, whatever the caller asks for.
        max_tokens: Math.min(
          request.maxOutputTokens ?? config.maxOutputTokens,
          config.maxOutputTokens,
        ),
      },
      request.signal,
    );
    const parsed = generated.safeParse(raw);
    if (!parsed.success) throw new ProviderResponseError(config.name, 'not a generate answer');
    return {
      text: parsed.data.text,
      model: config.model,
      // Tokens and time are counted on every call: they feed the cost estimate.
      usage: {
        inputTokens: parsed.data.input_tokens ?? 0,
        outputTokens: parsed.data.output_tokens ?? 0,
      },
      durationMs: Date.now() - started,
    };
  };

  return {
    name: config.name,
    type: config.type,
    dataLocation: config.dataLocation,
    complete,
    // A fault of the provider is a failed check with a short reason, never a throw.
    async testConnection(signal) {
      const test = startConnectionTest();
      await test.run('auth', async () => {
        await call('/v1/health', 'GET', undefined, signal);
      });
      return test.finish(complete, signal);
    },
  };
}
