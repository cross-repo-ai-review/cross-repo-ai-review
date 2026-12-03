import type { StackProfile } from '../../extractors/contracts/profile.js';
import { REVIEW_BUDGET_CHARS, FIXED_OVERHEAD_CHARS } from '../agent/repo-reviewer.js';
import { BLOCK_CATEGORIES, type Block, type BlockCategory } from './block.js';

/**
 * The most characters a recommended prompt may have. The text of a repo's review prompt is taken out of
 * the room the review has for the diff (`reviewBudget`), so a long prompt means less of the change is
 * read. Measured on 24 November 2026: with a model window of 8,192 tokens a prompt of 2,500 characters
 * leaves 7,836 characters of diff against 10,336 with none (a quarter less), and with 16,384 tokens it
 * leaves 24,220 against 26,720; from 32,768 tokens up the diff is capped at 30,000 either way.
 */
export const MAX_RECOMMENDED_PROMPT_CHARS = 2_500;

/** The diff a review should still be able to read after the prompt, in characters (about 2,000 tokens). */
const MIN_DIFF_CHARS = 8_000;

/**
 * The limit for a given model: the general one, lowered so that at least `MIN_DIFF_CHARS` of diff
 * stay, and `0` (no recommendation) for a window too small to hold any prompt and that much diff.
 * `room` is what `RoleRunner.room` answers, in characters, or `undefined` when it is not known.
 */
export function promptLimitFor(room: number | undefined): number {
  if (room === undefined) return MAX_RECOMMENDED_PROMPT_CHARS;
  const spare = Math.min(
    room,
    REVIEW_BUDGET_CHARS + FIXED_OVERHEAD_CHARS + MAX_RECOMMENDED_PROMPT_CHARS,
  );
  return Math.max(
    0,
    Math.min(MAX_RECOMMENDED_PROMPT_CHARS, spare - FIXED_OVERHEAD_CHARS - MIN_DIFF_CHARS),
  );
}

const MARKER_PREFIX = '<!-- cross-repo-ai-review recommended-prompt:';
const MARKER = /^<!-- cross-repo-ai-review recommended-prompt: ([A-Za-z0-9@,. -]+) -->$/;

const HEADINGS: Record<BlockCategory, string> = {
  static: 'Code quality and bugs',
  security: 'Security',
  unit_test: 'Unit tests',
  integration: 'Integration',
};

const PREFACE =
  'Review the added lines of this pull request against the criteria below. Report a problem only when the code shown supports it.';

/** The first line of a recommended prompt: what it was built from, so a later change can say a newer version exists. */
export function markerOf(blocks: readonly Pick<Block, 'id' | 'version'>[]): string {
  return `${MARKER_PREFIX} ${blocks.map((b) => `${b.id}@${String(b.version)}`).join(',')} -->`;
}

/**
 * What a first line says the prompt was built from: the blocks with their versions. `undefined`
 * when the line is not a marker.
 */
export function parseMarker(
  firstLine: string,
): { blocks: { id: string; version: number }[] } | undefined {
  const match = MARKER.exec(firstLine.trim());
  const list = match?.[1];
  if (list === undefined) return undefined;
  const blocks: { id: string; version: number }[] = [];
  for (const entry of list.split(',')) {
    const [id, version] = entry.trim().split('@');
    if (id === undefined || version === undefined || !/^\d+$/.test(version)) return undefined;
    blocks.push({ id, version: Number(version) });
  }
  return { blocks };
}

/** The signals a repo's stack gives: every package's languages, frameworks (with no version), runtimes and extractors. */
export function signalsOf(stack: StackProfile): Set<string> {
  const signals = new Set<string>(['*']);
  for (const pkg of stack.packages) {
    for (const language of pkg.languages) signals.add(`language:${language}`);
    for (const runtime of pkg.runtimes) signals.add(`runtime:${runtime}`);
    for (const extractor of pkg.extractors) signals.add(`extractor:${extractor}`);
    for (const framework of pkg.frameworks) {
      const at = framework.lastIndexOf('@');
      signals.add(`framework:${at > 0 ? framework.slice(0, at) : framework}`);
    }
  }
  return signals;
}

export interface AssembledPrompt {
  /** The marker line, then the criteria under their categories. Plain text. */
  text: string;
  blocks: Pick<Block, 'id' | 'version' | 'category' | 'sources'>[];
  /** The ids of the blocks that matched but did not fit the limit, lowest priority first dropped. */
  leftOut: string[];
  /** Only blocks for every repo matched: nothing in them is about this stack. */
  onlyGeneral: boolean;
}

/**
 * Builds the recommended prompt for a stack, with no model and no network. The blocks whose signals
 * match are grouped under the four categories, the lowest priority is dropped until the text fits
 * `maxChars`, and the first line says what was used. The same stack and the same blocks always give
 * the same text. `undefined` when no block matches or none fits.
 */
export function assembleRecommendedPrompt(
  stack: StackProfile,
  blocks: readonly Block[],
  maxChars: number = MAX_RECOMMENDED_PROMPT_CHARS,
): AssembledPrompt | undefined {
  const signals = signalsOf(stack);
  const matched = blocks
    .filter((b) => b.appliesTo.some((s) => signals.has(s)))
    // Most important first, so dropping from the end drops the least important; ids break ties.
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (matched.length === 0) return undefined;

  const kept = [...matched];
  const leftOut: string[] = [];
  while (kept.length > 0 && render(kept).length > maxChars) {
    const dropped = kept.pop();
    if (dropped !== undefined) leftOut.push(dropped.id);
  }
  if (kept.length === 0) return undefined;
  return {
    text: render(kept),
    blocks: kept.map(({ id, version, category, sources }) => ({ id, version, category, sources })),
    leftOut,
    onlyGeneral: kept.every((b) => b.appliesTo.every((s) => s === '*')),
  };
}

function render(blocks: readonly Block[]): string {
  const sections = BLOCK_CATEGORIES.flatMap((category) => {
    const inCategory = blocks.filter((b) => b.category === category);
    return inCategory.length === 0
      ? []
      : [`## ${HEADINGS[category]}\n${inCategory.map((b) => b.body).join('\n')}`];
  });
  return [markerOf(blocks), PREFACE, ...sections].join('\n\n');
}
