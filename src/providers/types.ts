import { z } from 'zod';
import { AppError } from '../lib/errors.js';

export const PROVIDER_TYPES = ['openai-compatible', 'anthropic', 'agent-cli'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

/**
 * What the platform team fills in for one provider (architecture: Model providers, Fields).
 * `credential` is the resolved secret, held in memory only; storing it encrypted comes with the
 * provider settings. `dataLocation` decides whether code may be sent: `external` needs the admin
 * acknowledgement, which the caller checks before it builds a provider.
 */
export const providerConfigSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  type: z.enum(PROVIDER_TYPES),
  baseUrl: z.url().optional(),
  /** For `agent-cli`: the executable to run (default `claude`). Never run through a shell. */
  command: z.string().min(1).optional(),
  /** Anthropic's `anthropic-version` header; the adapter has a default. */
  apiVersion: z.string().min(1).optional(),
  model: z.string().min(1),
  credential: z.string().min(1).optional(),
  contextWindow: z.number().int().min(1),
  maxOutputTokens: z.number().int().min(1),
  supportsJsonOutput: z.boolean().default(false),
  temperature: z.number().min(0).max(2).default(0),
  timeoutMs: z.number().int().min(1).default(120_000),
  maxConcurrency: z.number().int().min(1).default(1),
  dataLocation: z.enum(['local', 'external']),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface CompletionRequest {
  system?: string;
  messages: readonly ChatMessage[];
  /** Ask for a JSON object; a provider that cannot enforce it is still told in the prompt by the caller. */
  json?: boolean;
  /** Lower than the provider's own limit, never higher. */
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

/** Tokens and time are counted on every call, for the cost estimator. */
export interface CompletionResult {
  text: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  durationMs: number;
}

export interface ConnectionCheck {
  name: string;
  ok: boolean;
  /** A short, secret-free reason when `ok` is false. */
  detail?: string;
}

export interface ConnectionReport {
  ok: boolean;
  checks: ConnectionCheck[];
  /** Measured on the round trip; absent when it did not get that far. */
  tokensPerSecond?: number;
}

/** One model endpoint (architecture: Model providers). Providers hold no state between calls. */
export interface ModelProvider {
  readonly name: string;
  readonly type: ProviderType;
  readonly dataLocation: ProviderConfig['dataLocation'];
  complete(request: CompletionRequest): Promise<CompletionResult>;
  /** Checks auth, that the model exists and a JSON round trip. Never throws for a provider fault. */
  testConnection(signal?: AbortSignal): Promise<ConnectionReport>;
}

/** The provider answered with an error status, or could not be reached. `retryable` for 429 and 5xx. */
export class ProviderRequestError extends AppError {
  constructor(
    provider: string,
    detail: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super('PROVIDER_REQUEST_FAILED', `Provider ${provider}: ${detail}`, 502, options);
  }
}

/** The answer was not in the shape the provider's API promises. */
export class ProviderResponseError extends AppError {
  constructor(provider: string, detail: string) {
    super('PROVIDER_RESPONSE_INVALID', `Provider ${provider}: ${detail}`, 502);
  }
}

/** The model's text was not valid against the schema, also after one retry. The caller falls back. */
export class ProviderOutputInvalidError extends AppError {
  constructor(provider: string, detail: string) {
    super('PROVIDER_OUTPUT_INVALID', `Provider ${provider}: ${detail}`, 502);
  }
}

/** The config cannot work for its provider type (a missing credential, say). Fix it in Setup. */
export class ProviderConfigError extends AppError {
  constructor(provider: string, detail: string) {
    super('PROVIDER_CONFIG_INVALID', `Provider ${provider}: ${detail}`, 422);
  }
}
