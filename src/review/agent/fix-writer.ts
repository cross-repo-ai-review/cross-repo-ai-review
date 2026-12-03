import { z } from 'zod';
import { askInChunks, consentChunks, type Stopped } from './chunks.js';
import type { ModelCall } from './calls.js';
import { definePrompt } from './prompt.js';
import { isGroundedFix } from './grounding.js';
import type { RoleOutcome, RoleRunner, RoleSpec } from './runner.js';

/** The most uses of a finding shown to the fix writer, so one break cannot use up the model's window. */
export const MAX_FIX_USES = 3;
/** The most findings a review asks fixes for. */
export const MAX_FIX_FINDINGS = 3;

export const FIX_KINDS = ['backward-compatible', 'consumer-update'] as const;

const answerSchema = z.object({
  fixes: z
    .array(
      z.object({
        kind: z.enum(FIX_KINDS),
        repo: z.string().min(1).max(100),
        snippet: z.string().min(1).max(4_000),
      }),
    )
    .max(MAX_FIX_USES + 1),
});

export const FIX_WRITER_V1 = definePrompt(
  'fix-writer',
  1,
  [
    'You suggest how to fix a break that a pull request causes in other repositories.',
    'You are given a description of the change, the code of the repository that makes it, and the code of some of the places that use it.',
    'A "backward-compatible" fix changes the repository that makes the change so that existing users keep working, for example by keeping the old name as a deprecated alias. At most one, and only for the repository that makes the change.',
    'A "consumer-update" fix changes a user\'s code to the new form. At most one for each user repository shown, and only for the repositories shown.',
    'Write only the code of each fix, at most twenty lines, with no explanation. Use only the repository names you were given, exactly. Suggest nothing you cannot base on the code shown.',
    'Reply with JSON only, in this form: {"fixes":[{"kind":"backward-compatible","repo":"…","snippet":"…"},{"kind":"consumer-update","repo":"…","snippet":"…"}]}. Use {"fixes":[]} if you cannot tell.',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: FIX_WRITER_V1,
  providerRole: 'reasoning',
  schema: answerSchema,
};

export interface FixSite {
  repo: string;
  path: string;
  line: number;
  snippet: string;
  consumerLocalOnly: boolean;
}

export interface FixInput {
  /** What changed, in words made from the scan. Untrusted. */
  change: string;
  provider: {
    repo: string;
    path: string;
    line: number;
    /** Which version of the file the snippet is. */
    version: 'before the change' | 'after the change';
    snippet: string;
  };
  uses: readonly FixSite[];
  /** The names the change touches (`symbolsOf`): a fix that mentions none of them is dropped. */
  symbols?: readonly string[];
  providerLocalOnly: boolean;
}

export interface Fix {
  kind: (typeof FIX_KINDS)[number];
  repo: string;
  snippet: string;
}

export interface FixResult {
  fixes: Fix[];
  calls: ModelCall[];
  stopped: Stopped[];
}

/**
 * Asks for fixes to one break (architecture: Review agent, Fix writer). Code decides which of the
 * answers to keep: a fix for a repo the model was not shown, of the wrong kind for its repo, or
 * a second of its kind, is dropped. Nothing here is applied to anything: the fixes are text for a
 * person to read. Consent is as for the other roles: a call carries the provider's code and some
 * consumers' code, and goes only to a provider that may receive all of it.
 */
export async function writeFixes(
  runner: RoleRunner,
  input: FixInput,
  signal?: AbortSignal,
): Promise<FixResult> {
  const fixes: Fix[] = [];
  const chunks = consentChunks(
    input.uses.slice(0, MAX_FIX_USES),
    input.providerLocalOnly,
    MAX_FIX_USES,
  );
  const { calls, stopped } = await askInChunks(
    chunks,
    (chunk) => ask(runner, input, chunk.items, chunk.localOnly, signal),
    (chunk, value) => {
      const shown = new Set(chunk.items.map((u) => u.repo));
      for (const fix of value.fixes) {
        const allowed =
          fix.kind === 'backward-compatible'
            ? fix.repo === input.provider.repo
            : shown.has(fix.repo);
        const taken = fixes.some(
          (f) => f.kind === fix.kind && (fix.kind === 'backward-compatible' || f.repo === fix.repo),
        );
        // The model was shown the change and the code of its chunk: nothing else can ground a fix.
        const seen = [
          input.change,
          input.provider.snippet,
          ...chunk.items.map((u) => u.snippet),
        ].join('\n');
        const grounded = isGroundedFix(fix.snippet, { shown: seen, symbols: input.symbols ?? [] });
        if (allowed && !taken && grounded) fixes.push(fix);
      }
    },
  );
  return { fixes, calls, stopped };
}

function ask(
  runner: RoleRunner,
  input: FixInput,
  uses: readonly FixSite[],
  localOnly: boolean,
  signal?: AbortSignal,
): Promise<RoleOutcome<z.infer<typeof answerSchema>>> {
  const { provider } = input;
  return runner.run(
    spec,
    {
      task: `Suggest fixes. The repository that makes the change is ${provider.repo}; the repositories that use it are ${[...new Set(uses.map((u) => u.repo))].join(', ')}.`,
      data: [
        { label: 'change', text: input.change },
        {
          label: 'provider code',
          text: `Repository ${provider.repo}, file ${provider.path}, around line ${String(provider.line)}, ${provider.version}.\n${provider.snippet}`,
        },
        ...uses.map((u, i) => ({
          label: `consumer code ${String(i + 1)}`,
          text: `Repository ${u.repo}, file ${u.path}, line ${String(u.line)} (marked >).\n${u.snippet}`,
        })),
      ],
    },
    { localOnly },
    signal,
  );
}
