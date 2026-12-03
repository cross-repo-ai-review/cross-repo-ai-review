import type { NameIndex } from '../extractors/core/names.js';
import type { ChangedFile } from '../hosts/types.js';
import { SHORT_NAME_LENGTH, isCommentLine, namesIn, quotedNamesIn } from '../lib/name-tokens.js';
import type { AgentFinding } from './findings.js';

/** At most this many names a PR takes away are searched for. */
export const MAX_NAMES_SEARCHED = 200;
/** At most this many places are kept per name, and per review. */
export const MAX_PLACES_PER_NAME = 20;
export const MAX_PLACES_PER_REVIEW = 100;
/**
 * A name that more repos than this use, or that one repo uses in more places than its index
 * keeps, is a common word there, not a dependency: it is not reported.
 */
export const MAX_REPOS_PER_NAME = 3;
/** At most this many anchor names are looked up. */
const MAX_ANCHORS = 500;

/** A name the PR takes away, and the first removed line that had it. */
export interface TakenName {
  name: string;
  path: string;
  /** The line in the base version of the file. */
  line: number;
}

/** A place in another repo, at its pinned version, that names something the PR takes away. */
export interface NamePlace {
  repo: string;
  path: string;
  line: number;
}

export interface NameHit extends TakenName {
  places: NamePlace[];
  /** More places named it than were kept (per name, per review, or in the index). */
  more: boolean;
}

/**
 * The names a PR takes away: on a removed line of a file it changes, and nowhere
 * in that file at the PR's head. The head is read from its name index; a name whose places there
 * were cut short counts as still present, so a name is never taken away on a guess. Only names
 * the repo offers others are searched: a contract's name or field (`contractNames`), or a key,
 * path or topic written as a string; a name shorter than six characters only when it is a
 * contract's name or field. Test files of the PR are left out.
 */
export function takenAwayNames(input: {
  /** The lines each changed file loses, with their line numbers in the base. */
  removed: readonly RemovedLines[];
  head: NameIndex;
  contractNames: ReadonlySet<string>;
  /** Names the scan links precisely (`preciseNamesOf`): left to it. */
  precise?: ReadonlySet<string>;
  isTest: (path: string) => boolean;
  /**
   * Choosing what a model reads, not what is reported: every distinctive name
   * taken away counts, offered or not, and also the ones the scan links precisely.
   */
  forReading?: boolean;
}): TakenName[] {
  const taken = new Map<string, TakenName>();
  const stillIn = (name: string, path: string): boolean => {
    const entry = input.head.names.get(name);
    if (entry === undefined) return input.head.cut;
    return entry.more || entry.places.some((p) => p.path === path);
  };
  for (const file of [...input.removed].sort((a, b) => a.path.localeCompare(b.path))) {
    if (input.isTest(file.path)) continue;
    for (const { text, line } of file.lines) {
      if (isCommentLine(text)) continue;
      const quoted = new Set(quotedNamesIn(text));
      for (const name of namesIn(text)) {
        if (taken.has(name)) continue;
        if (input.forReading !== true && input.precise?.has(name) === true) continue;
        // Only what the repo offers others can break them: a contract or one of its fields, or a
        // key, path or topic written as a string. A renamed local or helper is not searched.
        const offered = input.contractNames.has(name) || quoted.has(name);
        if (!offered && input.forReading !== true) continue;
        if (name.length < SHORT_NAME_LENGTH && !input.contractNames.has(name)) continue;
        if (stillIn(name, file.path)) continue;
        taken.set(name, { name, path: file.path, line });
      }
    }
  }
  return [...taken.values()].slice(0, MAX_NAMES_SEARCHED);
}

/**
 * The names a repo offers as contracts or their fields: what makes a short name worth searching
 *. Read from the contract names and their signatures as written.
 */
export function contractNamesOf(
  exposes: readonly { name: string; signature?: unknown }[],
): Set<string> {
  const out = new Set<string>();
  for (const e of exposes)
    for (const n of namesIn(`${e.name} ${JSON.stringify(e.signature ?? {})}`)) out.add(n);
  return out;
}

/**
 * Code-level contract kinds whose uses the scan links precisely (each import, JSX element and
 * call, with its props and arguments): for their names and fields the linked consumers are the
 * answer, so the name search leaves them out and would only find unrelated code of the same name.
 */
const PRECISE_KINDS: ReadonlySet<string> = new Set([
  'component',
  'function',
  'class',
  'type',
  'value',
  'federation-module',
  'micro-frontend-app',
  'python-module',
]);

/** The names and fields of the repo's precisely linked contracts (see `PRECISE_KINDS`). */
export function preciseNamesOf(
  exposes: readonly { kind: string; name: string; signature?: unknown }[],
): Set<string> {
  const out = new Set<string>();
  for (const e of exposes)
    if (PRECISE_KINDS.has(e.kind))
      for (const n of namesIn(`${e.name} ${JSON.stringify(e.signature ?? {})}`)) out.add(n);
  return out;
}

/** Contract kinds whose names say which repo a file talks to (unlike components and fields, which repos share). */
const ANCHOR_KINDS: ReadonlySet<string> = new Set([
  'package',
  'federation-module',
  'http-endpoint',
  'api-operation',
  'event',
  'env-var',
  'db-table',
  'graphql-operation',
  'trpc-procedure',
]);

/**
 * The names that tie a file to a repo: the repo's id, and the names of what it
 * offers that only it offers: its package, its federation container, its routes' path segments,
 * its topics, env vars and tables. A place in another repo counts only when its file also names
 * one of these, so a field of the same name in unrelated code is not taken for a use.
 */
export function anchorNamesOf(
  repoId: string,
  exposes: readonly { kind: string; name: string; exposedVia?: string }[],
): Set<string> {
  const out = new Set<string>(namesIn(`'${repoId}' ${repoId}`));
  for (const e of exposes) {
    if (!ANCHOR_KINDS.has(e.kind)) continue;
    // An event's name carries its broker family (`kafka:orders.created`); code writes the topic.
    const bare = e.kind === 'event' ? e.name.replace(/^[a-z]+:/, '') : e.name;
    for (const n of namesIn(`${bare} '${bare}'`)) out.add(n);
    const via = e.exposedVia?.replace(/^[a-z-]+:/, '');
    if (via !== undefined) for (const n of namesIn(`'${via}' ${via}`)) out.add(n);
  }
  return out;
}

/** The lines a changed file loses, with their line numbers in its base version. */
export interface RemovedLines {
  path: string;
  lines: { text: string; line: number }[];
}

/** The removed lines of each file of a PR, from the patches its host lists. */
export function removedFromPatches(files: readonly ChangedFile[]): RemovedLines[] {
  return files.flatMap((f) =>
    f.patch === undefined ? [] : [{ path: f.path, lines: removedLines(f.patch) }],
  );
}

/**
 * The lines of a file's base version that its head version no longer has, counted (a line kept
 * twice and now once has lost one): what a patch's removed lines are, for two whole versions.
 */
export function removedBetween(base: string, head: string): { text: string; line: number }[] {
  const left = new Map<string, number>();
  for (const l of head.split('\n')) left.set(l, (left.get(l) ?? 0) + 1);
  const out: { text: string; line: number }[] = [];
  base.split('\n').forEach((text, i) => {
    const n = left.get(text) ?? 0;
    if (n > 0) left.set(text, n - 1);
    else out.push({ text, line: i + 1 });
  });
  return out;
}

/** The removed lines of a unified diff's hunks, with their line numbers in the old file. */
export function removedLines(patch: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let old = 0;
  for (const raw of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(raw);
    if (hunk !== null) {
      old = Number(hunk[1]);
      continue;
    }
    if (old === 0) continue;
    if (raw.startsWith('-')) {
      out.push({ text: raw.slice(1), line: old });
      old += 1;
    } else if (raw.startsWith(' ')) old += 1;
  }
  return out;
}

/**
 * Where the other repos, at their pinned versions, name what the PR takes away, without the
 * places a linked use already reports. `lookup` answers from `name_index`.
 */
export async function findReferences(input: {
  taken: readonly TakenName[];
  myRepo: string;
  lookup: (
    names: readonly string[],
  ) => Promise<
    { repoId: string; token: string; places: { path: string; line: number }[]; more?: boolean }[]
  >;
  /** `repo\0path\0line` of the places other findings already name. */
  reported: ReadonlySet<string>;
  /** The names that tie a file to the PR's repo (`anchorNamesOf`); a place counts only in a file that names one. */
  anchors: ReadonlySet<string>;
}): Promise<NameHit[]> {
  if (input.taken.length === 0 || input.anchors.size === 0) return [];
  const docs = await input.lookup(input.taken.map((t) => t.name));
  // The files of other repos that name the PR's repo, read from the same index.
  const anchored = new Set<string>();
  for (const d of await input.lookup([...input.anchors].slice(0, MAX_ANCHORS)))
    if (d.repoId !== input.myRepo)
      for (const p of d.places) anchored.add(`${d.repoId}\u0000${p.path}`);
  const byName = new Map<string, typeof docs>();
  for (const d of docs)
    if (d.repoId !== input.myRepo) byName.set(d.token, [...(byName.get(d.token) ?? []), d]);
  const hits: NameHit[] = [];
  let budget = MAX_PLACES_PER_REVIEW;
  for (const t of input.taken) {
    if (budget <= 0) break;
    const found = (byName.get(t.name) ?? []).sort((a, b) => a.repoId.localeCompare(b.repoId));
    if (found.length === 0) continue;
    if (found.length > MAX_REPOS_PER_NAME || found.some((d) => d.more === true)) continue;
    const places: NamePlace[] = [];
    let more = false;
    for (const d of found)
      for (const p of d.places) {
        if (input.reported.has(`${d.repoId}\u0000${p.path}\u0000${String(p.line)}`)) continue;
        if (!anchored.has(`${d.repoId}\u0000${p.path}`)) continue;
        if (places.length >= Math.min(MAX_PLACES_PER_NAME, budget)) {
          more = true;
          continue;
        }
        places.push({ repo: d.repoId, path: p.path, line: p.line });
      }
    if (places.length === 0) continue;
    budget -= places.length;
    hits.push({ ...t, places, more });
  }
  return hits;
}

/**
 * A name the PR takes away that other repos still name, as a finding: at risk,
 * low, never a break, because nothing linked these places to the change. Anchored on the removed
 * line, with each place as an affected use.
 */
export function unlinkedReferenceFinding(hit: NameHit, myRepo: string): AgentFinding {
  const repos = [...new Set(hit.places.map((p) => p.repo))];
  const count = `${String(hit.places.length)}${hit.more ? '+' : ''}`;
  return {
    category: 'unlinked_reference',
    severity: 'low',
    title: `Takes away \`${hit.name}\`, which ${count} place${hit.places.length === 1 && !hit.more ? '' : 's'} in ${repos.join(', ')} still name${hit.places.length === 1 && !hit.more ? 's' : ''}`,
    provider: { repo: myRepo, path: hit.path, line: hit.line, side: 'base' },
    consumers: hit.places.map((p) => ({
      repo: p.repo,
      path: p.path,
      line: p.line,
      verdict: 'at-risk' as const,
    })),
    reason: `\`${hit.name}\` is no longer in ${hit.path} at this head, and ${repos.join(', ')} still name it. The scan could not link these places to a contract, so it cannot tell whether they break: check them.`,
    fixes: [],
  };
}
