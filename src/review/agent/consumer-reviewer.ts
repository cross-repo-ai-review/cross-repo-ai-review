import { z } from 'zod';
import type { ModelCall } from './calls.js';
import { askInChunks, consentChunks, type Stopped } from './chunks.js';
import { definePrompt } from './prompt.js';
import type { RoleOutcome, RoleRunner, RoleSpec } from './runner.js';
import { verifyClaims } from './verifier.js';

/** Windows of other repos' files per call: a few, so a small model keeps them in view. */
const WINDOWS_PER_CALL = 3;
const MAX_FINDINGS_PER_CALL = 20;
/** The diff a call carries, at most; the rest is left out and the model is told so. */
const MAX_DIFF_CHARS = 12_000;

const answerSchema = z.object({
  findings: z
    .array(
      z.object({
        window: z.string().min(1).max(20),
        line: z.number().int().min(1),
        quote: z.string().max(400),
        reason: z.string().min(1).max(400),
      }),
    )
    .max(MAX_FINDINGS_PER_CALL),
});

/** The first version. A change to the text is a new version, never an edit of this one. */
export const CONSUMER_REVIEWER_V1 = definePrompt(
  'consumer-reviewer',
  1,
  [
    'You review a pull request against code in other repositories that may depend on what it changes.',
    "You are given the pull request's diff and windows of files from other repositories, each line with its number.",
    'Find the lines in those windows that will fail or behave wrongly because of this change: a field, header, path, topic, prop, parameter, value or type that the change removes, renames or changes, and that the line still uses in the old way.',
    'Report only lines inside the windows you were shown, by the window\'s id and the line number, and copy the text of that line exactly, character for character, as "quote".',
    'Do not report a line that only might be affected, a line that does not use what changed, or anything about style. If nothing breaks, give an empty list.',
    'Give a reason of one sentence that names what changed and how the line uses it.',
    'Reply with JSON only, in this form: {"findings":[{"window":"c1","line":42,"quote":"…","reason":"…"}]}',
  ].join('\n'),
);

const spec: RoleSpec<z.infer<typeof answerSchema>> = {
  prompt: CONSUMER_REVIEWER_V1,
  providerRole: 'reasoning',
  schema: answerSchema,
};

/** A window of another repo's file, as the model is shown it. */
export interface ConsumerWindow {
  /** Stable within the review; the model answers by this. */
  id: string;
  repo: string;
  path: string;
  /** The lines shown, first to last, with their text. */
  lines: { line: number; text: string }[];
  /** The repo is marked local-only, so its code may only go to a local provider. */
  consumerLocalOnly: boolean;
}

/** A line of another repo that a model said breaks, whose quote matched and that a second look supported. */
export interface ConsumerBreak {
  repo: string;
  path: string;
  line: number;
  text: string;
  reason: string;
}

export interface ConsumerReview {
  breaks: ConsumerBreak[];
  calls: ModelCall[];
  stopped: Stopped[];
  /** What happened to the model's answers, for the run and the analysis. */
  counts: { windows: number; proposed: number; grounded: number; supported: number };
}

/**
 * Reads the PR's diff with windows of other repos' files. Code checks every answer:
 * a line outside the windows the call showed, or whose quote is not that line's text, is dropped.
 * A second look in a context of its own (the verifier) must then support it. Calls carry code only
 * where the consent gate allows: a local-only repo's windows go in calls of their own.
 */
export async function reviewConsumers(
  runner: RoleRunner,
  input: { diff: string; providerLocalOnly: boolean; windows: readonly ConsumerWindow[] },
  signal?: AbortSignal,
): Promise<ConsumerReview> {
  const diff =
    input.diff.length <= MAX_DIFF_CHARS
      ? input.diff
      : `${input.diff.slice(0, MAX_DIFF_CHARS)}\n… (the rest of the diff is left out)`;
  const proposed: { window: ConsumerWindow; line: number; text: string; reason: string }[] = [];
  let answered = 0;
  const chunks = consentChunks(input.windows, input.providerLocalOnly, WINDOWS_PER_CALL);
  const first = await askInChunks(
    chunks,
    (chunk) => ask(runner, diff, chunk.items, chunk.localOnly, signal),
    (chunk, value) => {
      const shown = new Map(chunk.items.map((w) => [w.id, w]));
      for (const f of value.findings) {
        answered += 1;
        const window = shown.get(f.window);
        const at = window?.lines.find((l) => l.line === f.line);
        // The quote must come from the line as shown: a model cannot cite a line it did not see.
        if (window === undefined || at === undefined || !quotesLine(at.text, f.quote)) continue;
        if (proposed.some((p) => p.window.id === window.id && p.line === f.line)) continue;
        proposed.push({ window, line: f.line, text: at.text, reason: f.reason });
      }
    },
  );
  if (proposed.length === 0)
    return {
      breaks: [],
      calls: first.calls,
      stopped: first.stopped,
      counts: { windows: input.windows.length, proposed: answered, grounded: 0, supported: 0 },
    };

  // A second look, in a context of its own, at each line and what was claimed about it.
  const claims = proposed.map((p, i) => ({
    use: {
      id: `b${String(i + 1)}`,
      repo: p.window.repo,
      path: p.window.path,
      line: p.line,
      reasons: [],
      snippet: around(p.window, p.line),
      consumerLocalOnly: p.window.consumerLocalOnly,
    },
    claim: { assessment: 'breaks' as const, reason: p.reason },
  }));
  const second = await verifyClaims(
    runner,
    { change: diff, providerLocalOnly: input.providerLocalOnly, claims },
    signal,
  );
  const breaks = proposed
    .filter((_, i) => second.checked.get(`b${String(i + 1)}`)?.check === 'supported')
    .map((p) => ({
      repo: p.window.repo,
      path: p.window.path,
      line: p.line,
      text: p.text,
      reason: p.reason,
    }));
  return {
    breaks,
    calls: [...first.calls, ...second.calls],
    stopped: [...first.stopped, ...second.stopped],
    counts: {
      windows: input.windows.length,
      proposed: answered,
      grounded: proposed.length,
      supported: breaks.length,
    },
  };
}

/** The fewest characters a quote of part of a line needs, so that `)` or `{` cannot pass. */
const MIN_PART_CHARS = 12;

/**
 * Whether a model's quote comes from the line, once spaces are evened out: the whole line, or a
 * part of it with a name in it that is at least 12 characters or half the line. Models often quote
 * the expression that breaks (`toast(msg, 'error')`) rather than the line it sits on
 * (`.catch((err) => toast(msg, 'error'))`); the line number must still match, and the second look
 * is shown the whole line.
 */
export function quotesLine(line: string, quote: string): boolean {
  const even = (s: string) => s.replace(/\s+/g, ' ').trim();
  const l = even(line);
  const q = even(quote);
  if (q === '' || !l.includes(q)) return false;
  if (q === l) return true;
  return /[A-Za-z_$]\w*/.test(q) && q.length >= Math.min(MIN_PART_CHARS, Math.ceil(l.length / 2));
}

/** Five lines each side of `line` from the window, with the line marked, for the second look. */
function around(window: ConsumerWindow, line: number): string {
  return window.lines
    .filter((l) => Math.abs(l.line - line) <= 5)
    .map((l) => `${l.line === line ? '>' : ' '} ${String(l.line).padStart(5)} | ${l.text}`)
    .join('\n');
}

function ask(
  runner: RoleRunner,
  diff: string,
  windows: readonly ConsumerWindow[],
  localOnly: boolean,
  signal?: AbortSignal,
): Promise<RoleOutcome<z.infer<typeof answerSchema>>> {
  return runner.run(
    spec,
    {
      task: `Find the lines that break in these windows: ${windows.map((w) => w.id).join(', ')}.`,
      data: [
        { label: 'pull request diff', text: diff },
        ...windows.map((w) => ({
          label: `window ${w.id}`,
          text: [
            `Repository ${w.repo}, file ${w.path}, lines ${String(w.lines[0]?.line ?? 0)} to ${String(w.lines.at(-1)?.line ?? 0)}.`,
            ...w.lines.map((l) => `${String(l.line).padStart(5)} | ${l.text}`),
          ].join('\n'),
        })),
      ],
    },
    { localOnly },
    signal,
  );
}
