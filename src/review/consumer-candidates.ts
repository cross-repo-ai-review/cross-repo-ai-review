/**
 * Which files of other repos a model reads with a PR's diff: the files
 * that talk to the PR's repo, chosen and ranked by code. Pure: every lookup is passed in, so the
 * review and the benchmark replay choose the same way.
 */

/** Why a file is read, most telling first. */
export const CANDIDATE_REASONS = [
  'changed-use',
  'taken-name',
  'linked-use',
  'anchor',
  'shares-diff',
] as const;
export type CandidateReason = (typeof CANDIDATE_REASONS)[number];
const WEIGHT: Record<CandidateReason, number> = {
  'changed-use': 8,
  'taken-name': 4,
  'linked-use': 2,
  anchor: 1,
  // Its weight is how much of the diff the file shares (`diffPlaces`), added below.
  'shares-diff': 0,
};

export const MAX_CANDIDATE_FILES = 8;
/** A file must share at least this much of the diff (summed rarity) to count for that alone. */
const MIN_SHARED = 2;

/**
 * How rare each name is across the repos that use it: `log(1 + repos / reposWithName)`, so a name
 * one repo of ten uses weighs about 2.4 and one all ten use about 0.7.
 */
export function diffNameWeights(
  reposWithName: ReadonlyMap<string, number>,
  repos: number,
): Map<string, number> {
  return new Map(
    [...reposWithName].map(([name, n]) => [name, Math.log(1 + repos / Math.max(1, n))]),
  );
}

/** At most this many lines of one file make it a candidate; the window is built around them. */
const MAX_LINES_PER_FILE = 12;

export interface CandidateFile {
  repo: string;
  path: string;
  /** The lines that made it a candidate, sorted. */
  lines: number[];
  reasons: CandidateReason[];
}

/** A place, as a lookup gives it. */
interface Place {
  repo: string;
  path: string;
  line: number;
}

export function selectCandidates(input: {
  myRepo: string;
  /** Linked uses of contracts the PR changes (breaking or risky), in other repos. */
  changedUses: readonly Place[];
  /** Places in other repos that name something the PR takes away. */
  takenNamePlaces: readonly Place[];
  /** Linked uses of any contract of the PR's repo, in other repos. */
  linkedUses: readonly Place[];
  /** Places in other repos that name one of the PR repo's anchors. */
  anchorPlaces: readonly Place[];
  /**
   * Places in other repos of the distinctive names on the PR's changed lines, each with the
   * name's rarity (`diffNameWeights`). A file's share of the diff orders the files whose other
   * reasons weigh the same, and can bring in a file that shares much and names no anchor.
   */
  diffPlaces?: readonly (Place & { token: string; weight: number })[];
  isTest: (repo: string, path: string) => boolean;
  max?: number;
}): CandidateFile[] {
  const files = new Map<string, { file: CandidateFile; score: number; lines: Set<number> }>();
  const add = (p: Place, reason: CandidateReason) => {
    if (p.repo === input.myRepo || input.isTest(p.repo, p.path)) return;
    const key = `${p.repo}\u0000${p.path}`;
    let entry = files.get(key);
    if (entry === undefined) {
      entry = {
        file: { repo: p.repo, path: p.path, lines: [], reasons: [] },
        score: 0,
        lines: new Set(),
      };
      files.set(key, entry);
    }
    if (!entry.file.reasons.includes(reason)) {
      entry.file.reasons.push(reason);
      entry.score += WEIGHT[reason];
    }
    // The lines of the most telling reasons come first, so the cap keeps those.
    if (entry.lines.size < MAX_LINES_PER_FILE) entry.lines.add(p.line);
  };
  for (const p of input.changedUses) add(p, 'changed-use');
  for (const p of input.takenNamePlaces) add(p, 'taken-name');
  for (const p of input.linkedUses) add(p, 'linked-use');
  for (const p of input.anchorPlaces) add(p, 'anchor');
  // How much of the diff each file shares: the weights of the distinct names it has, counted once.
  const shared = new Map<string, Map<string, number>>();
  for (const p of input.diffPlaces ?? []) {
    if (p.repo === input.myRepo || input.isTest(p.repo, p.path)) continue;
    const key = `${p.repo}\u0000${p.path}`;
    const tokens = shared.get(key) ?? new Map<string, number>();
    tokens.set(p.token, p.weight);
    shared.set(key, tokens);
  }
  const overlap = new Map(
    [...shared].map(([key, tokens]) => [key, [...tokens.values()].reduce((a, b) => a + b, 0)]),
  );
  for (const p of input.diffPlaces ?? [])
    if ((overlap.get(`${p.repo}\u0000${p.path}`) ?? 0) >= MIN_SHARED) add(p, 'shares-diff');

  // A file that only names an anchor says the repo talks to the PR's repo, nothing about the
  // change: it is read only when nothing better fills the budget.
  const shareOf = (f: CandidateFile) => overlap.get(`${f.repo}\u0000${f.path}`) ?? 0;
  return [...files.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        shareOf(b.file) - shareOf(a.file) ||
        b.lines.size - a.lines.size ||
        a.file.repo.localeCompare(b.file.repo) ||
        a.file.path.localeCompare(b.file.path),
    )
    .slice(0, input.max ?? MAX_CANDIDATE_FILES)
    .map(({ file, lines }) => ({
      ...file,
      lines: [...lines].sort((x, y) => x - y),
      reasons: CANDIDATE_REASONS.filter((r) => file.reasons.includes(r)),
    }));
}

/** Lines each side of a line that chose a file: the model reads 2 × this + 1 lines around it. */
export const WINDOW_RADIUS = 20;

/**
 * The windows of a candidate file the model reads: `WINDOW_RADIUS` lines each
 * side of every line that chose it, merged where they touch, within the file.
 */
export function windowsOf(
  lines: readonly number[],
  fileLength: number,
): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const line of [...lines].sort((a, b) => a - b)) {
    const from = Math.max(1, line - WINDOW_RADIUS);
    const to = Math.min(fileLength, line + WINDOW_RADIUS);
    const last = out.at(-1);
    if (last !== undefined && from <= last.to + 1) last.to = Math.max(last.to, to);
    else if (from <= to) out.push({ from, to });
  }
  return out;
}
