import { z } from 'zod';
import { startConnectionTest } from './connection-test.js';
import { jsonCall, type Fetch } from './http.js';
import {
  ProviderConfigError,
  ProviderRequestError,
  ProviderResponseError,
  type CompletionRequest,
  type CompletionResult,
  type ModelProvider,
  type ProviderConfig,
} from './types.js';

const completionSchema = z.object({
  model: z.string().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
  usage: z
    .object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() })
    .optional(),
});
const modelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
/** Ollama's native chat answer (`/api/chat`, `stream: false`). */
const ollamaChatSchema = z.object({
  model: z.string().optional(),
  message: z.object({ content: z.string().nullable() }),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});
const ollamaVersionSchema = z.object({ version: z.string() });
/** How long the one-time check for Ollama may take. */
const DETECT_TIMEOUT_MS = 5_000;

/**
 * Ollama, vLLM, LM Studio, LiteLLM, OpenAI and anything else that speaks `/chat/completions`
 * (architecture: Model providers, first row). The base URL ends in `/v1`.
 *
 * Ollama is asked through its native `/api/chat` instead. Its OpenAI-compatible endpoint cannot
 * take a context size, so every request would get the server's default (4,096 tokens) and a longer
 * prompt would be cut without an error. Natively, `num_ctx` is the configured context window.
 * Whether the server is Ollama is asked once (`/api/version`).
 */
export function createOpenAiCompatibleProvider(
  config: ProviderConfig,
  doFetch: Fetch = fetch,
): ModelProvider {
  if (config.baseUrl === undefined)
    throw new ProviderConfigError(config.name, 'openai-compatible needs a baseUrl');
  const base = config.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> =
    config.credential === undefined ? {} : { authorization: `Bearer ${config.credential}` };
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

  // Whether the server is Ollama: settled by its answer to `/api/version`. A server that cannot be
  // reached settles nothing, so the next call asks again.
  const root = base.replace(/\/v1$/, '');
  let ollama: boolean | undefined;
  const isOllama = async (signal?: AbortSignal): Promise<boolean> => {
    if (ollama !== undefined) return ollama;
    try {
      const raw = await jsonCall({
        provider: config.name,
        url: `${root}/api/version`,
        method: 'GET',
        headers,
        timeoutMs: Math.min(DETECT_TIMEOUT_MS, config.timeoutMs),
        ...(signal && { signal }),
        fetch: doFetch,
        secrets: [config.credential],
      });
      ollama = ollamaVersionSchema.safeParse(raw).success;
      return ollama;
    } catch (error) {
      // A server that answered, with a 4xx (vLLM's 404, say) or with something that is not JSON,
      // is not Ollama. A timeout, a refused connection or a 5xx settles nothing.
      if (
        error instanceof ProviderResponseError ||
        (error instanceof ProviderRequestError && /: HTTP 4\d\d\b/.test(error.message))
      )
        ollama = false;
      return false;
    }
  };
  const maxTokens = (request: CompletionRequest) =>
    Math.min(request.maxOutputTokens ?? config.maxOutputTokens, config.maxOutputTokens);
  const messagesOf = (request: CompletionRequest) => [
    ...(request.system === undefined ? [] : [{ role: 'system', content: request.system }]),
    ...request.messages,
  ];

  const completeOllama = async (request: CompletionRequest): Promise<CompletionResult> => {
    const started = Date.now();
    const raw = await jsonCall({
      provider: config.name,
      url: `${root}/api/chat`,
      method: 'POST',
      headers,
      body: {
        model: config.model,
        messages: messagesOf(request),
        stream: false,
        options: {
          num_ctx: config.contextWindow,
          num_predict: maxTokens(request),
          temperature: config.temperature,
        },
        ...(request.json === true && config.supportsJsonOutput ? { format: 'json' } : {}),
      },
      timeoutMs: config.timeoutMs,
      ...(request.signal && { signal: request.signal }),
      fetch: doFetch,
      secrets: [config.credential],
    });
    const parsed = ollamaChatSchema.safeParse(raw);
    const text = parsed.success ? parsed.data.message.content : undefined;
    if (!parsed.success || text === null || text === undefined)
      throw new ProviderResponseError(config.name, 'the answer has no message content');
    return {
      text,
      model: parsed.data.model ?? config.model,
      usage: {
        inputTokens: parsed.data.prompt_eval_count ?? 0,
        outputTokens: parsed.data.eval_count ?? 0,
      },
      durationMs: Date.now() - started,
    };
  };

  const complete = async (request: CompletionRequest): Promise<CompletionResult> => {
    if (await isOllama(request.signal)) return completeOllama(request);
    const started = Date.now();
    const raw = await call(
      '/chat/completions',
      'POST',
      {
        model: config.model,
        temperature: config.temperature,
        max_tokens: maxTokens(request),
        messages: messagesOf(request),
        ...(request.json === true && config.supportsJsonOutput
          ? { response_format: { type: 'json_object' } }
          : {}),
      },
      request.signal,
    );
    const parsed = completionSchema.safeParse(raw);
    const text = parsed.success ? parsed.data.choices[0]?.message.content : undefined;
    if (!parsed.success || text === null || text === undefined)
      throw new ProviderResponseError(config.name, 'the answer has no message content');
    return {
      text,
      model: parsed.data.model ?? config.model,
      usage: {
        inputTokens: parsed.data.usage?.prompt_tokens ?? 0,
        outputTokens: parsed.data.usage?.completion_tokens ?? 0,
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
      let models: string[] = [];
      const listed = await test.run('auth', async () => {
        const parsed = modelsSchema.safeParse(await call('/models', 'GET', undefined, signal));
        if (!parsed.success) throw new ProviderResponseError(config.name, 'no model list');
        models = parsed.data.data.map((m) => m.id);
      });
      // Some gateways do not list models; only a list that lacks the model is a failure.
      if (listed)
        await test.run('model', () =>
          models.includes(config.model)
            ? Promise.resolve()
            : Promise.reject(
                new ProviderResponseError(config.name, `model ${config.model} is not listed`),
              ),
        );
      return test.finish(complete, signal);
    },
  };
}
