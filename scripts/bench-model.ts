import {
  createProvider,
  providerConfigSchema,
  ProviderRequestError,
  type ModelProvider,
} from '../src/providers/index.js';
import type { ProviderDoc, ProviderSettings } from '../src/providers/settings.js';
import { createRoleRunner, type RoleRunner } from '../src/review/agent/runner.js';

// The model side of `pnpm bench:run` (plan M6, the release benchmark). It builds the product's own
// role runner over ONE provider, held in memory, so a benchmark run asks the model exactly as a
// review does: the same prompts, the same consent gate, the same second look. Nothing is stored,
// and the hub's database and secrets are not used.

export const BENCH_PROVIDERS = ['ollama', 'anthropic', 'groq', 'claude-cli'] as const;
export type BenchProvider = (typeof BENCH_PROVIDERS)[number];

export interface BenchModelOptions {
  provider: BenchProvider;
  model: string;
  /** Ollama's address (default `http://localhost:11434/v1`). */
  baseUrl?: string;
  /** The credential for Anthropic or Groq, read from the environment by the caller and never printed. */
  credential?: string;
  /** Required for a provider that sends code off the machine: the person running it agrees to that. */
  allowExternal?: boolean;
  /** For tests. */
  fetch?: typeof fetch;
  /** For tests: how a 429's wait is spent. */
  sleep?: (ms: number) => Promise<void>;
  /** For tests: the executable `claude-cli` runs (default `claude`). */
  command?: string;
}

export interface BenchModel {
  runner: RoleRunner;
  /** What `run.json` records: never a credential. */
  describe: { provider: BenchProvider; model: string; dataLocation: 'local' | 'external' };
  /** The calls that failed for good (after any waits), and the first few distinct reasons. */
  failures: () => { count: number; reasons: string[] };
}

const NAME = 'bench';

const GROQ_URL = 'https://api.groq.com/openai/v1';
/**
 * Groq's free plan allows 8,000 tokens a minute, and a single request larger than that is refused.
 * A window of 8,000 makes the runner size every call to fit, as it does for a small local model.
 */
const GROQ_WINDOW = 8_000;
/** How often one call waits out a 429 before the error goes to the runner. */
/**
 * A 429 is waited out for as long as the service says, also its daily token limit, which can mean
 * hours: one wait at most `MAX_RATE_WAIT_MS`, and all of one call's waits at most
 * `MAX_RATE_WAIT_TOTAL_MS`. After that the 429 goes to the runner.
 */
const MAX_RATE_WAIT_MS = 3 * 3_600_000;
const MAX_RATE_WAIT_TOTAL_MS = 24 * 3_600_000;
/** Without a `retry-after`: 1, 2, 4 … seconds, at most this. */
const MAX_BACKOFF_MS = 300_000;
/** Each attempt of a call to an outside service may take this long; the waits between do not count. */
const ATTEMPT_TIMEOUT_MS = 120_000;
/** The provider's own timeout for a paced service: longer than every wait, so only the attempt's applies. */
const PACED_TIMEOUT_MS = MAX_RATE_WAIT_TOTAL_MS + 3_600_000;

/** The service each provider stands for: an outside one needs a credential and consent. */
const SHAPE = {
  ollama: { external: false, type: 'openai-compatible', window: 32_768, output: 2_048 },
  anthropic: { external: true, type: 'anthropic', window: 200_000, output: 4_096 },
  groq: { external: true, type: 'openai-compatible', window: GROQ_WINDOW, output: 2_048 },
  // Claude Code headless with the person's own login (a subscription): no key. The product's
  // agent-cli provider, so every tool, hook, setting and MCP server is off and nothing of the
  // machine is in the call; each call is a fresh process with no memory of another.
  'claude-cli': { external: true, type: 'agent-cli', window: 200_000, output: 4_096 },
} as const;
const KEY = { anthropic: 'ANTHROPIC_API_KEY', groq: 'GROQ_API_KEY' } as const;
const needsKey = (p: BenchProvider): p is keyof typeof KEY => p in KEY;

/** Waits after a failed CLI call: 1, 2, 4 … minutes, at most 30 a wait and 12 hours for one call. */
const LIMIT_FIRST_WAIT_MS = 60_000;
const LIMIT_MAX_WAIT_MS = 30 * 60_000;
const LIMIT_MAX_TOTAL_MS = 12 * 3_600_000;
/** One CLI call may take this long: it starts a process and the model may write at length. */
const CLI_TIMEOUT_MS = 600_000;

/**
 * Waits out a 429 for as long as the service says (`retry-after`, in seconds), then asks again, so a
 * per-minute or per-day limit slows the run instead of failing its calls. Each attempt has its own
 * time limit. A wait over a minute is logged, so a long pause is visible. Only the benchmark does
 * this: the review's own retries are the job queue's.
 */
export function pacedFetch(
  doFetch: typeof fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): typeof fetch {
  return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let waited = 0;
    for (let waits = 0; ; waits += 1) {
      const response = await doFetch(input, {
        ...init,
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      if (response.status !== 429) return response;
      const seconds = Number(response.headers.get('retry-after'));
      const ms = Math.min(
        Number.isFinite(seconds) && seconds > 0
          ? seconds * 1000
          : Math.min(2 ** waits * 1000, MAX_BACKOFF_MS),
        MAX_RATE_WAIT_MS,
      );
      if (waited + ms > MAX_RATE_WAIT_TOTAL_MS) return response;
      await response.body?.cancel();
      if (ms > 60_000)
        log(
          `rate limited: waiting ${String(Math.round(ms / 60_000))} min (${new Date(Date.now() + ms).toISOString()})`,
        );
      await sleep(ms);
      waited += ms;
    }
  };
}

/** The settings of one provider mapped to every role, in memory, shaped as the runner reads them. */
export function createBenchModel(options: BenchModelOptions): BenchModel {
  const shape = SHAPE[options.provider];
  const external = shape.external;
  if (external && options.allowExternal !== true)
    throw new Error(
      `The ${options.provider} provider sends code to an outside service. Pass --allow-external to say that is fine for this run.`,
    );
  if (needsKey(options.provider) && options.credential === undefined)
    throw new Error(
      `The ${options.provider} provider needs ${KEY[options.provider]} in the environment.`,
    );
  const doFetch =
    options.provider === 'groq' ? pacedFetch(options.fetch ?? fetch, options.sleep) : options.fetch;

  const config = providerConfigSchema.parse({
    name: NAME,
    type: shape.type,
    ...(shape.type === 'openai-compatible' && {
      baseUrl:
        options.baseUrl ?? (options.provider === 'groq' ? GROQ_URL : 'http://localhost:11434/v1'),
    }),
    model: options.model,
    ...(shape.type === 'agent-cli' &&
      options.command !== undefined && { command: options.command }),
    // The CLI uses its own login; a key in the environment is never handed to it.
    ...(options.credential !== undefined &&
      needsKey(options.provider) && { credential: options.credential }),
    contextWindow: shape.window,
    maxOutputTokens: shape.output,
    supportsJsonOutput: shape.type === 'openai-compatible',
    timeoutMs:
      options.provider === 'groq'
        ? PACED_TIMEOUT_MS
        : options.provider === 'claude-cli'
          ? CLI_TIMEOUT_MS
          : external
            ? 120_000
            : 600_000,
    dataLocation: external ? 'external' : 'local',
  });
  const now = new Date(0);
  const doc: ProviderDoc = {
    schemaVersion: 1,
    name: NAME,
    type: config.type,
    ...(config.baseUrl !== undefined && { baseUrl: config.baseUrl }),
    model: config.model,
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,
    supportsJsonOutput: config.supportsJsonOutput,
    temperature: config.temperature,
    timeoutMs: config.timeoutMs,
    maxConcurrency: config.maxConcurrency,
    dataLocation: config.dataLocation,
    enabled: true,
    ...(external && { acknowledgedBy: 'bench-run --allow-external', acknowledgedAt: now }),
    createdAt: now,
    updatedAt: now,
  };
  const made = createProvider(config, doFetch);
  const counted = countFailures(
    options.provider === 'claude-cli' ? pacedProvider(made, options.sleep) : made,
  );
  const provider: ModelProvider = counted.provider;
  const settings: Pick<ProviderSettings, 'roles' | 'list' | 'build'> = {
    roles: () => Promise.resolve({ reasoning: NAME, summary: NAME, extraction: NAME }),
    list: () => Promise.resolve([doc]),
    build: () => Promise.resolve(provider),
  };
  return {
    runner: createRoleRunner({ settings, ...(doFetch && { fetch: doFetch }) }),
    describe: { provider: options.provider, model: options.model, dataLocation: doc.dataLocation },
    failures: counted.failures,
  };
}

/** Distinct failure reasons a run keeps, so a run that fails throughout does not list each call. */
const MAX_REASONS = 5;

/** Counts the calls that fail for good, keeping the first few distinct reasons (the errors carry no key). */
export function countFailures(provider: ModelProvider): {
  provider: ModelProvider;
  failures: () => { count: number; reasons: string[] };
} {
  let count = 0;
  const reasons: string[] = [];
  return {
    provider: {
      ...provider,
      async complete(request) {
        try {
          return await provider.complete(request);
        } catch (error) {
          count += 1;
          const reason = error instanceof Error ? error.message : String(error);
          if (reasons.length < MAX_REASONS && !reasons.includes(reason)) reasons.push(reason);
          throw error;
        }
      },
    },
    failures: () => ({ count, reasons: [...reasons] }),
  };
}

/**
 * Waits after a call the CLI could not answer, then asks again, so a plan's usage limit (whatever
 * words the CLI uses for it) slows a run instead of failing its calls: 1, 2, 4 … minutes, at most 30
 * a wait and 12 hours in one call. Each wait is logged with the CLI's reason. A CLI that cannot be
 * started is not waited for. Once one call has used up its waits, later calls are not waited for
 * either: the run ends, with the failures counted, instead of waiting 12 hours a call.
 */
export function pacedProvider(
  provider: ModelProvider,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): ModelProvider {
  let gaveUp = false;
  return {
    ...provider,
    async complete(request) {
      let waited = 0;
      for (let waits = 0; ; waits += 1) {
        try {
          return await provider.complete(request);
        } catch (error) {
          const retryable =
            error instanceof ProviderRequestError &&
            !/not found|could not start/.test(error.message);
          const ms = Math.min(LIMIT_FIRST_WAIT_MS * 2 ** waits, LIMIT_MAX_WAIT_MS);
          if (!retryable || gaveUp) throw error;
          if (waited + ms > LIMIT_MAX_TOTAL_MS) {
            gaveUp = true;
            throw error;
          }
          log(
            `model call failed (${error.message}); waiting ${String(Math.round(ms / 60_000))} min (${new Date(Date.now() + ms).toISOString()})`,
          );
          await sleep(ms);
          waited += ms;
        }
      }
    },
  };
}
