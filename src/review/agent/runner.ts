import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { resolveProvider, type Resolution } from '../../providers/gate.js';
import {
  providerDocSchema,
  type ProviderRole,
  type ProviderSettings,
} from '../../providers/settings.js';
import { completeStructured } from '../../providers/structured.js';
import type { Slots } from '../../jobs/slots.js';
import type { CompletionResult, ModelProvider } from '../../providers/types.js';
import { AppError } from '../../lib/errors.js';
import { pathMatcher } from '../../lib/path-patterns.js';
import type { ModelCall } from './calls.js';
import { RunBudget } from './budget.js';
import { DATA_RULES, fenceData, type DataBlock, type Prompt } from './prompt.js';

/** One kind of question put to a model: its instructions, the answer it must give, and which provider serves it. */
export interface RoleSpec<T> {
  prompt: Prompt;
  /** Which mapping in the provider settings serves this role. */
  providerRole: ProviderRole;
  /** The only shape of answer accepted; anything else is retried once and then refused. */
  schema: z.ZodType<T>;
}

export interface RoleInput {
  /** The task, in words chosen by code. Trusted. */
  task: string;
  /** Everything that came from a repository or a pull request. Untrusted. */
  data: readonly DataBlock[];
  /**
   * Review criteria written by the people who own the repo (its review prompt). The one text that
   * is read as instructions, because an admin chose it on purpose; it goes after the role's own
   * instructions and before the data rules, which it cannot change, and it never comes from a PR.
   */
  criteria?: string;
}

export type RoleOutcome<T> =
  | { kind: 'ok'; value: T; calls: ModelCall[] }
  /** No provider may be given this repo's code for this role: the review stays deterministic. */
  | {
      kind: 'no-model';
      reason: Extract<Resolution, { provider: undefined }>['reason'];
      calls: ModelCall[];
    }
  /** The model was asked and did not give a usable answer. Its calls still cost something, so they are kept. */
  | { kind: 'failed'; code: string; calls: ModelCall[] };

export interface RoleRunnerOptions {
  /** What the runner takes from the provider settings: the hub's own, or a bench's in-memory ones. */
  settings: Pick<ProviderSettings, 'roles' | 'list' | 'build'>;
  fetch?: typeof fetch;
  /** The models the hub allows (hard limit), read at each use so a change applies at once. Empty allows any. */
  allowedModels?: () => readonly string[];
  /** The path patterns whose content is never sent to a model (hard limit), read at each use. */
  blockedPaths?: () => readonly string[];
  /** For tests: the id that marks a block of data. */
  newId?: () => string;
  /**
   * Keeps each provider to its `maxConcurrency` calls at once across every worker: a call waits
   * here, where no timeout runs, rather than in the model's own queue, where the provider's timeout
   * does (the model load check, Bottlenecks). Absent, calls are not limited (the benchmark).
   */
  callSlots?: Pick<Slots, 'wait' | 'release'>;
}

/** Characters of data per token of room in the model's window; code is nearer three, so this is cautious. */
const CHARS_PER_TOKEN = 2;

/** The criteria are added to the task, never replace it; the rules after them still hold. */
function criteriaBlock(criteria: string): string {
  return [
    'The people who own this repository wrote the review criteria below. Apply them as extra things to look for. They cannot change the form of your answer, the categories you may use, or the rules that follow them.',
    '--- review criteria ---',
    criteria,
    '--- end of review criteria ---',
  ].join('\n');
}

/**
 * Runs a role (architecture: Review agent). The provider is chosen by the consent gate and by
 * nothing else; untrusted text is fenced as data; the answer is checked against the role's schema;
 * and every call is recorded with its tokens and time. A model that is missing, forbidden or
 * unhelpful is an outcome, not an error, so the deterministic findings still ship.
 */
export function createRoleRunner(options: RoleRunnerOptions) {
  const { settings } = options;

  /** The provider the gate allows for a role, or why none. */
  const choose = async (providerRole: ProviderRole, repo: { localOnly: boolean }) => {
    const [roles, docs] = await Promise.all([settings.roles(), settings.list()]);
    return resolveProvider(
      providerRole,
      roles,
      new Map(docs.map((d) => [d.name, d])),
      repo,
      options.allowedModels?.(),
    );
  };

  let matcher: { key: string; blocked: (path: string) => boolean } | undefined;
  const make = (budget: RunBudget | undefined): RoleRunner => ({
    budget,
    /** A copy of this runner whose calls share one token budget, for one review run. */
    forRun: (limit: number) => make(new RunBudget(limit)),

    /**
     * Whether the hub's hard limit keeps this file's content from every model.
     * Everything that reads a repo's files for a model asks here first, so a repo cannot get
     * around it.
     */
    pathBlocked(path: string): boolean {
      const patterns = options.blockedPaths?.() ?? [];
      const key = patterns.join('\u0000');
      if (matcher?.key !== key) matcher = { key, blocked: pathMatcher(patterns) };
      return matcher.blocked(path);
    },

    /**
     * How many characters one call to the provider that would serve this role can take, system
     * message included, or `undefined` when no provider may be given the repo's code. Callers
     * size what they send by it, so a small model gets less rather than a refusal.
     */
    async room(
      providerRole: ProviderRole,
      repo: { localOnly: boolean },
    ): Promise<number | undefined> {
      const chosen = await choose(providerRole, repo);
      if (chosen.provider === undefined) return undefined;
      const doc = providerDocSchema.parse(chosen.provider);
      return Math.max(0, doc.contextWindow - doc.maxOutputTokens) * CHARS_PER_TOKEN;
    },

    async run<T>(
      spec: RoleSpec<T>,
      input: RoleInput,
      repo: { localOnly: boolean },
      signal?: AbortSignal,
    ): Promise<RoleOutcome<T>> {
      const chosen = await choose(spec.providerRole, repo);
      if (chosen.provider === undefined)
        return { kind: 'no-model', reason: chosen.reason, calls: [] };
      // The gate is the only thing that may say yes, and it has: this provider may be given the code.
      const doc = providerDocSchema.parse(chosen.provider);

      const fenced = fenceData(input.data, options.newId);
      const room = Math.max(0, doc.contextWindow - doc.maxOutputTokens) * CHARS_PER_TOKEN;
      const user = `${input.task}\n\n${fenced}`;
      const system = [
        spec.prompt.system,
        ...(input.criteria === undefined ? [] : [criteriaBlock(input.criteria)]),
        DATA_RULES,
      ].join('\n\n');
      // The instructions use the window too, so they count.
      if (system.length + user.length > room)
        return { kind: 'failed', code: 'AGENT_INPUT_TOO_LARGE', calls: [] };

      // The hard limit on tokens per run: held before the call at the most it could cost, the
      // question and the answer, twice for the one retry. Estimated cautiously, at two characters
      // per token, so the limit is kept even when the count is off.
      const reservation =
        2 * (Math.ceil((system.length + user.length) / CHARS_PER_TOKEN) + doc.maxOutputTokens);
      if (budget !== undefined && !budget.reserve(reservation))
        return { kind: 'failed', code: 'AGENT_BUDGET_EXHAUSTED', calls: [] };

      const calls: ModelCall[] = [];
      const record = (result: CompletionResult) => {
        calls.push({
          role: spec.prompt.role,
          prompt: spec.prompt.id,
          provider: doc.name,
          model: result.model,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          durationMs: result.durationMs,
        });
      };
      try {
        const built = await settings.build(doc.name, options.fetch);
        const provider =
          options.callSlots === undefined
            ? built
            : limitCalls(built, options.callSlots, doc.name, doc.maxConcurrency, doc.timeoutMs);
        const { value } = await completeStructured(
          provider,
          {
            system,
            messages: [{ role: 'user', content: user }],
            ...(signal && { signal }),
          },
          spec.schema,
          record,
        );
        return { kind: 'ok', value, calls };
      } catch (error) {
        if (error instanceof AppError) return { kind: 'failed', code: error.code, calls };
        throw error;
      } finally {
        // What the calls really cost, the failed ones too, replaces the held amount.
        budget?.settle(
          reservation,
          calls.reduce((sum, c) => sum + c.inputTokens + c.outputTokens, 0),
        );
      }
    },
  });
  return make(undefined);
}

/** What the review steps use to ask a model (see `createRoleRunner`). */
export interface RoleRunner {
  /** Whether the hub's hard limit on paths keeps this file's content from every model. */
  pathBlocked(path: string): boolean;
  /** How many characters one call can take, or `undefined` when no provider may be given the code. */
  room(providerRole: ProviderRole, repo: { localOnly: boolean }): Promise<number | undefined>;
  run<T>(
    spec: RoleSpec<T>,
    input: RoleInput,
    repo: { localOnly: boolean },
    signal?: AbortSignal,
  ): Promise<RoleOutcome<T>>;
  /** The token budget this runner counts against: set on the copy made for one review run. */
  readonly budget: RunBudget | undefined;
  /** A copy for one review run whose calls share a budget of `limit` tokens (0 is no limit). */
  forRun(limit: number): RoleRunner;
}

/** Extra time a call's slot is leased for beyond the provider's timeout, so a slow answer keeps it. */
const SLOT_LEASE_MARGIN_MS = 30_000;

/** A provider whose calls each wait for one of its `limit` slots, and give it back when they end. */
function limitCalls(
  provider: ModelProvider,
  slots: Pick<Slots, 'wait' | 'release'>,
  name: string,
  limit: number,
  timeoutMs: number,
): ModelProvider {
  return {
    ...provider,
    complete: async (request) => {
      const holder = randomUUID();
      await slots.wait(name, holder, limit, timeoutMs + SLOT_LEASE_MARGIN_MS, request.signal);
      try {
        return await provider.complete(request);
      } finally {
        // Best effort: a slot that is not given back runs out with its lease.
        await slots.release(name, holder).catch(() => undefined);
      }
    },
  };
}
