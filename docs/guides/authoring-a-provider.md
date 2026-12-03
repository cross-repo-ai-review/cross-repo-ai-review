# Guide: adding a model provider

For someone whose model is not reached by the three adapters that exist: an OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, a gateway), the Anthropic API, or a coding-agent CLI run headless. If your model speaks the OpenAI chat API, you do not need code: add it as an `openai-compatible` provider with its base URL. This guide is for an API of a different shape.

The design is in the architecture's "Model providers" section ([Model providers](../architecture/model-providers.md)) and the "Model providers" rules of [`CLAUDE.md`](../../CLAUDE.md). The example below is real code, in [`test/providers/authoring/`](../../test/providers/authoring/example-provider.ts), with tests against a small fake of its API. `pnpm test` runs them, and a test fails if this page stops showing the file.

## What a provider is

A provider is one model endpoint. It holds no state between calls and answers three questions:

| Method | What it does |
| --- | --- |
| `complete(request)` | Sends a system prompt and messages, and returns the text, the model's name, the **tokens used** and the time taken. It may be asked for JSON. |
| `testConnection(signal?)` | Checks the credential, that the model exists and a JSON round trip, and returns named checks with a short reason for each failure. It **never throws** for a fault of the provider. |
| `name`, `type`, `dataLocation` | Who it is, and whether it is `local` or `external`. |

Everything else is done for you around it: the review roles and their prompts, the data fences, parsing the answer against a schema (one retry, then the deterministic findings stand), the token budget of a run, the choice of provider per role, and the rule that code goes only where the admin allowed it.

## Rules that are enforced

- **Code never leaves the network without consent.** Every provider is `local` or `external`. Adding an external one asks an admin to acknowledge it, and a repo marked local-only is never sent to one. The decision is made in one place, `src/providers/gate.ts`, before a provider is built: an adapter does not decide who may be given code and must not try.
- **Output is validated by the caller.** The adapter returns text. The roles parse it against a schema with `completeStructured` and fall back to the scan's own findings. Do not try to repair the text in the adapter.
- **Tools given to a model are read-only**, and a provider here is given none: it only completes text.
- **Count tokens and time on every call**, also when it fails part way. They feed the budget of a run and the cost estimate.
- **Never put a key, a prompt or code in an error or a log.** Use `jsonCall`: it strips the secrets you pass it from every message it makes, and puts only a status and a short reason in them.
- **The credential is held in memory only.** It is stored encrypted, write-only, and never returned by the API or written to the audit log. Your adapter receives it in `config.credential`.
- **No redirects, a time limit and a size limit** on every request. `jsonCall` does this. A provider that does not use it must do the same.

## A worked example: the Acme text API

An imaginary API: `POST /v1/generate` takes one prompt and answers `{ "text": "...", "input_tokens": 9, "output_tokens": 4 }`, and `GET /v1/health` checks the key. The whole adapter:

```ts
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
```

What each part does:

- **The factory takes a `ProviderConfig` and an optional `fetch`.** The config is already validated by `providerConfigSchema` (name, type, base URL, model, context window, maximum output tokens, temperature, time limit, concurrency, data location). The `fetch` argument is how tests give it a fake; production passes nothing.
- **A config that cannot work is refused when the provider is built**, with a `ProviderConfigError` and a sentence an admin can act on ("needs a credential"). Do not wait for the first call to find out.
- **`jsonCall`** makes the request. Pass it the provider's name, the URL, the headers, the body, the time limit and **`secrets`**: every string in that list is replaced by `***` in any error message. A 5xx or 429 becomes a `ProviderRequestError` with `retryable: true`, any other status `retryable: false`, an answer that is not JSON a `ProviderResponseError`.
- **`complete`** maps the request to the API and the answer back. It caps `max_tokens` at the provider's own limit whatever the caller asks, validates the answer with a zod schema (a surprise is a `ProviderResponseError`, never an `undefined` text), and fills `usage` and `durationMs`.
- **`testConnection`** uses `startConnectionTest`: each `run(name, step)` becomes a check that passes or fails with a secret-free reason, and `finish(complete)` adds the JSON round trip that also measures tokens per second. It never throws.

## Wiring it in

Once the adapter works on its own, a provider **type** is added in four places, so the admin can choose it:

1. **`PROVIDER_TYPES`** in `src/providers/types.ts`. The API schemas and the stored views read this list, so nothing else names the types.
2. **The factory `createProvider`** in `src/providers/index.ts`. It is a `switch` with no default, so the compiler tells you where you forgot.
3. **The configuration rules** in the adapter: what it needs (a credential, a base URL, a command) and what a `ProviderConfigError` says.
4. **The docs and the contract:** `pnpm openapi` regenerates `openapi.json` (the type list is part of it), the `providers` row of [the data model](../architecture/data-model-mongodb.md) lists the type, and the README's "Bring your own AI" table gets a row. The admin UI repository lists the types in its Add Provider form and its labels (`add-provider-form.tsx`, `use-providers.ts`): regenerate its API client from the new `openapi.json` and add the label there, in its own pull request.

## Testing it

- **Against a fake of the service**, as the example does: a small `node:http` server that records each request and answers what you tell it. The repo has `test/helpers/fake-llm.ts` (OpenAI-compatible), `fake-anthropic.ts` and `fake-cli.ts` to copy.
- **Cover the failures**, not only the good answer: a refused key (401), a server error (5xx, retryable), a body that is not the API's, a timeout, an answer that is too large, and a key that must not appear in any error message. The example's tests do each of the first four and the last.
- **The connection test** passes with a good key, and fails with named checks, and no throw, with a bad one.
- **The whole path with real services**, if you want it, is in `test/api/providers-flow.test.ts` (the add, test and acknowledge flow with the encrypted store and the audit log).

## Before you open the pull request

1. `pnpm typecheck`, `pnpm lint`, `pnpm format:check` and `pnpm test` pass, and `openapi.json` is regenerated.
2. A new dependency is not needed: HTTP is `fetch` through `jsonCall`. If you think one is, ask in an issue first.
3. `CHANGELOG.md` has a short entry, and the description says what you did **not** test, such as a model you had no account for.
4. If you ran real reviews through it, say on what and with which model, and how the answers compared with another provider on the golden set (`pnpm eval:golden`).
