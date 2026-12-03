import type { ChangeImpact } from '../brain/impact.js';
import type { NameIndex } from '../extractors/core/names.js';
import type { ChangedFile } from '../hosts/types.js';
import { isCommentLine, namesIn } from '../lib/name-tokens.js';
import type { ConsumerWindow } from './agent/consumer-reviewer.js';
import {
  diffNameWeights,
  selectCandidates,
  windowsOf,
  type CandidateFile,
} from './consumer-candidates.js';
import { removedFromPatches, takenAwayNames } from './name-search.js';

/** At most this many distinct names of the PR's changed lines are looked up. */
const MAX_DIFF_TOKENS = 300;

type Place = { repo: string; path: string; line: number };

/**
 * The name index of other repos at the versions the review pinned: for each name asked, its
 * places in each repo, in a stable order (`BrainStore.namesAt`, or the benchmark's own index).
 */
export type NameLookup = (
  tokens: readonly string[],
) => Promise<
  { repoId: string; token: string; places: { path: string; line: number }[]; more?: boolean }[]
>;

/**
 * Which files of other repos the consumer review reads with a PR, from what the
 * scan and the name index know: the shared code of the review and the benchmark replay.
 */
export async function chooseConsumerFiles(input: {
  myRepo: string;
  /** The impact of the PR's contract changes: their linked uses. */
  changes: readonly Pick<ChangeImpact, 'consumers'>[];
  /** Linked uses of any contract of the PR's repo. */
  linkedUses: readonly Place[];
  /** The PR's changed files with their patches. */
  patches: readonly ChangedFile[];
  /** The PR repo's name index at the head (absent: no name counts as taken away), and the names it offers and is known by. */
  head: NameIndex | undefined;
  contractNames: ReadonlySet<string>;
  anchors: ReadonlySet<string>;
  isTest: (repo: string, path: string) => boolean;
  lookup: NameLookup;
  /** How many repos the brain tracks, for the rarity of a name. */
  repos: number;
  max?: number;
}): Promise<CandidateFile[]> {
  const others = (places: readonly Place[]) => places.filter((p) => p.repo !== input.myRepo);
  const placesOf = async (tokens: readonly string[]) =>
    (await input.lookup(tokens)).flatMap((e) =>
      e.places.map((p) => ({ repo: e.repoId, path: p.path, line: p.line })),
    );
  const changedUses = others(
    input.changes.flatMap((c) =>
      c.consumers.flatMap((k) =>
        k.usages.map((u) => ({ repo: k.repo, path: u.path, line: u.line })),
      ),
    ),
  );
  const taken =
    input.head === undefined
      ? []
      : takenAwayNames({
          removed: removedFromPatches(input.patches),
          head: input.head,
          contractNames: input.contractNames,
          isTest: (p) => input.isTest(input.myRepo, p),
          forReading: true,
        }).map((t) => t.name);

  // The distinctive names on the PR's changed lines (removed and added, no tests or comments),
  // weighted by how few repos use them; a name that crowds a repo's index is left out.
  const diffTokens = new Set<string>();
  for (const file of input.patches) {
    if (file.patch === undefined || input.isTest(input.myRepo, file.path)) continue;
    for (const raw of file.patch.split('\n'))
      if ((raw.startsWith('+') || raw.startsWith('-')) && !isCommentLine(raw.slice(1)))
        for (const n of namesIn(raw.slice(1))) diffTokens.add(n);
  }
  const reposWith = new Map<string, number>();
  const diffRaw: (Place & { token: string })[] = [];
  for (const e of await input.lookup([...diffTokens].slice(0, MAX_DIFF_TOKENS))) {
    if (e.repoId === input.myRepo || e.places.length === 0) continue;
    reposWith.set(e.token, (reposWith.get(e.token) ?? 0) + 1);
    if (e.more === true) continue;
    for (const p of e.places) diffRaw.push({ repo: e.repoId, ...p, token: e.token });
  }
  const weights = diffNameWeights(reposWith, input.repos);

  return selectCandidates({
    diffPlaces: diffRaw.map((p) => ({ ...p, weight: weights.get(p.token) ?? 0 })),
    myRepo: input.myRepo,
    changedUses,
    takenNamePlaces: others(await placesOf(taken)),
    linkedUses: others(input.linkedUses),
    anchorPlaces: others(await placesOf([...input.anchors])),
    isTest: input.isTest,
    ...(input.max !== undefined && { max: input.max }),
  });
}

/** The PR's diff as the consumer review reads it: production files only, one header per file. */
export function consumerDiffText(
  patches: readonly ChangedFile[],
  isTest: (path: string) => boolean,
): string {
  return patches
    .filter((f) => f.patch !== undefined && !isTest(f.path))
    .map((f) => `--- ${f.path}\n${f.patch ?? ''}`)
    .join('\n');
}

/**
 * The windows of the chosen files, read by `read` (the file's text at the pinned version, or
 * nothing when it cannot be read). Ids are stable within the review: `w1`, `w2`, …
 */
export async function consumerWindows(
  chosen: readonly CandidateFile[],
  read: (repo: string, path: string) => Promise<string | undefined>,
  localOnly: (repo: string) => boolean,
): Promise<ConsumerWindow[]> {
  const windows: ConsumerWindow[] = [];
  for (const c of chosen) {
    const text = await read(c.repo, c.path);
    if (text === undefined) continue;
    const all = text.split('\n');
    for (const w of windowsOf(c.lines, all.length))
      windows.push({
        id: `w${String(windows.length + 1)}`,
        repo: c.repo,
        path: c.path,
        lines: all.slice(w.from - 1, w.to).map((t, k) => ({ line: w.from + k, text: t })),
        consumerLocalOnly: localOnly(c.repo),
      });
  }
  return windows;
}
