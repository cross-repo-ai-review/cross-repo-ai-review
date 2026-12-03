import { z } from 'zod';
import { startConnectionTest } from './connection-test.js';
import { jsonCall, type Fetch } from './http.js';
import {
  ProviderConfigError,
  ProviderResponseError,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
  type ProviderConfig,
} from './types.js';

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

const messageSchema = z.object({
  model: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).optional(),
});

/** Models have no JSON mode here, so the request says it; `completeStructured` checks the result. */
const JSON_ONLY = 'Reply with a single JSON value and nothing else: no prose and no code fence.';

/**
 * The Anthropic Messages API (architecture: Model providers, second row), over plain `fetch`.
 * `baseUrl` defaults to the public API; set it for a gateway or proxy that speaks the same API.
 */
export function createAnthropicProvider(
  config: ProviderConfig,
  doFetch: Fetch = fetch,
): ModelProvider {
  if (config.credential === undefined)
    throw new ProviderConfigError(config.name, 'the Anthropic API needs a credential');
  const base = (config.baseUrl ?? ANTHROPIC_BASE_URL).replace(/\/+$/, '');
  const headers = {
    'x-api-key': config.credential,
    'anthropic-version': config.apiVersion ?? DEFAULT_ANTHROPIC_VERSION,
  };
  const call = (path: string, method: 'GET' | 'POST', body: unknown, signal?: AbortSignal) =>
    jsonCall({
      provider: config.name,
      url: `${base}${path}`,
      method,
      headers,
      body,
      timeoutMs: config.timeoutMs,
      ...(signal && { signal }),
      fetch: doFetch,
      secrets: [config.credential],
    });

  const complete = async (request: CompletionRequest): Promise<CompletionResult> => {
    const started = Date.now();
    const system = [request.system, request.json === true ? JSON_ONLY : undefined]
      .filter((part) => part !== undefined)
      .join('\n\n');
    const raw = await call(
      '/v1/messages',
      'POST',
      {
        model: config.model,
        temperature: config.temperature,
        max_tokens: Math.min(
          request.maxOutputTokens ?? config.maxOutputTokens,
          config.maxOutputTokens,
        ),
        ...(system !== '' && { system }),
        messages: request.messages,
      },
      request.signal,
    );
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success) throw new ProviderResponseError(config.name, 'not a message answer');
    const text = parsed.data.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    if (text === '') throw new ProviderResponseError(config.name, 'the answer has no text');
    return {
      text,
      model: parsed.data.model ?? config.model,
      usage: {
        inputTokens: parsed.data.usage?.input_tokens ?? 0,
        outputTokens: parsed.data.usage?.output_tokens ?? 0,
      },
      durationMs: Date.now() - started,
    };
  };

  return {
    name: config.name,
    type: config.type,
    dataLocation: config.dataLocation,
    complete,
    async testConnection(signal) {
      const test = startConnectionTest();
      const authenticated = await test.run('auth', async () => {
        await call('/v1/models?limit=1', 'GET', undefined, signal);
      });
      if (authenticated)
        await test.run('model', async () => {
          await call(`/v1/models/${encodeURIComponent(config.model)}`, 'GET', undefined, signal);
        });
      return test.finish(complete, signal);
    },
  };
}
