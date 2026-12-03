import type { ChangeImpact } from '../brain/impact.js';
import type { BrainStore } from '../brain/store.js';
import type { RepoClassifier } from '../brain/file-classes.js';
import type { NameIndex } from '../extractors/core/names.js';
import type { ChangedFile } from '../hosts/types.js';
import { namesIn } from '../lib/name-tokens.js';
import type { ModelCall } from './agent/calls.js';
import { reviewConsumers, type ConsumerBreak } from './agent/consumer-reviewer.js';
import type { RoleRunner } from './agent/runner.js';
import { chooseConsumerFiles, consumerDiffText, consumerWindows } from './consumer-files.js';
import type { AgentFinding } from './findings.js';

/** What the summary says about the step. */
export interface ConsumerReviewSummary {
  /** Files of other repos read, and in how many repos. */
  files: number;
  repos: number;
  /** Lines kept: the quote matched and the second look supported them. */
  found: number;
  /** Repos marked local-only whose files were left out: no local provider may read them. */
  leftOut: string[];
  /** The model could not answer every call (budget, refusal, error). */
  incomplete?: boolean;
}

export interface ConsumerStepInput {
  runner: RoleRunner;
  /** The PR's repo, and whether it is marked local-only. */
  repo: string;
  providerLocalOnly: boolean;
  /** The brain versions the run pinned: what is read, and what the name index is asked at. */
  pins: readonly { repoId: string; version: number }[];
  /** The impact of the PR's contract changes. */
  changes: readonly Pick<ChangeImpact, 'consumers'>[];
  names: {
    head: NameIndex;
    contractNames: readonly string[];
    anchors: readonly string[];
  };
  /** The PR's changed files with their patches. */
  patches: readonly ChangedFile[];
  classify: RepoClassifier;
  store: Pick<BrainStore, 'namesAt' | 'consumersOfProvider' | 'getRepo'>;
  /** Files of other repos at the pinned versions (`PrDiffService.readPinned`), keyed by `key`. */
  read: (files: readonly { repo: string; path: string }[]) => Promise<Map<string, string>>;
  key: (repo: string, path: string) => string;
  /** Places the review already reports (`repo NUL path NUL line`): not repeated. */
  reported: ReadonlySet<string>;
  signal?: AbortSignal;
}

/**
 * The consumer review in a review: code chooses files of the repos that talk to the
 * PR's repo, a model reads windows of them with the diff, and each line it keeps (quote checked,
 * second look supported) becomes a finding marked as the model's, *at risk* at most.
 */
export async function consumerStep(
  input: ConsumerStepInput,
): Promise<{ findings: AgentFinding[]; calls: ModelCall[]; summary: ConsumerReviewSummary }> {
  const isTest = (repo: string, p: string) => input.classify(repo, p) !== 'production';
  const diff = consumerDiffText(input.patches, (p) => isTest(input.repo, p));
  // Nothing of production changed (tests, docs only): there is nothing to read other code against.
  if (diff === '')
    return { findings: [], calls: [], summary: { files: 0, repos: 0, found: 0, leftOut: [] } };
  const linked = await input.store.consumersOfProvider(input.repo);
  const chosen = await chooseConsumerFiles({
    myRepo: input.repo,
    changes: input.changes,
    linkedUses: linked.flatMap((entry) =>
      entry.consumers.flatMap((c) =>
        c.usages.map((u) => ({ repo: c.repo, path: u.location.path, line: u.location.line })),
      ),
    ),
    patches: input.patches,
    head: input.names.head,
    contractNames: new Set(input.names.contractNames),
    anchors: new Set(input.names.anchors),
    isTest,
    lookup: async (tokens) =>
      (await input.store.namesAt(tokens, input.pins)).sort(
        (a, b) =>
          a.repoId.localeCompare(b.repoId) || tokens.indexOf(a.token) - tokens.indexOf(b.token),
      ),
    repos: input.pins.length,
  });

  // Consent per consumer repo: a local-only repo's code goes only to a
  // local provider. When none may take it, its files are not read at all, and the summary says so.
  const localOnly = new Map<string, boolean>();
  for (const repo of new Set(chosen.map((c) => c.repo)))
    localOnly.set(repo, (await input.store.getRepo(repo))?.localOnly === true);
  const localAllowed = (await input.runner.room('reasoning', { localOnly: true })) !== undefined;
  const leftOut = [...localOnly].filter(([, only]) => only && !localAllowed).map(([r]) => r);
  const readable = chosen.filter((c) => !leftOut.includes(c.repo));

  const empty = { files: 0, repos: 0, found: 0, leftOut };
  if (readable.length === 0) return { findings: [], calls: [], summary: empty };
  const texts = await input.read(readable.map((c) => ({ repo: c.repo, path: c.path })));
  const windows = await consumerWindows(
    readable,
    (repo, p) => Promise.resolve(texts.get(input.key(repo, p))),
    (repo) => localOnly.get(repo) === true,
  );
  if (windows.length === 0) return { findings: [], calls: [], summary: empty };

  const review = await reviewConsumers(
    input.runner,
    {
      diff,
      providerLocalOnly: input.providerLocalOnly,
      windows,
    },
    input.signal,
  );
  const fresh = review.breaks.filter(
    (b) => !input.reported.has(`${b.repo}\u0000${b.path}\u0000${String(b.line)}`),
  );
  const read = new Set(windows.map((w) => `${w.repo}\u0000${w.path}`));
  return {
    findings: fresh.map((b) => consumerFinding(b, input.repo, input.patches, isTest)),
    calls: review.calls,
    summary: {
      files: read.size,
      repos: new Set(windows.map((w) => w.repo)).size,
      found: fresh.length,
      leftOut,
      ...(review.stopped.length > 0 && { incomplete: true }),
    },
  };
}

/**
 * One kept line as a finding: a cross-repo break that no contract links, so it names none. The use
 * is *at risk* (a model said it, code did not prove it), with the model's checked note on it.
 */
export function consumerFinding(
  b: ConsumerBreak,
  myRepo: string,
  patches: readonly ChangedFile[],
  isTest: (repo: string, path: string) => boolean,
): AgentFinding {
  return {
    category: 'cross_repo_breaking',
    severity: 'medium',
    title: `${b.repo} may break: a model that read ${b.path} with this change says so`,
    provider: { repo: myRepo, ...providerSpot(patches, b.text, (p) => isTest(myRepo, p)) },
    consumers: [
      {
        repo: b.repo,
        path: b.path,
        line: b.line,
        verdict: 'at-risk',
        ai: { assessment: 'breaks', reason: b.reason, check: 'confirmed' },
      },
    ],
    reason: `A model read ${b.path} in ${b.repo} with this pull request's diff and found that line ${String(b.line)} still uses what the change alters: ${b.reason} A second check supported it. The scan has no link for this use, so it is not proven: check it.`,
    fixes: [],
  };
}

/**
 * Where in the PR a consumer-review finding points: the changed production file that shares most
 * names with the consumer's line, at its first changed line (the head side, or the base side for a
 * file that only loses lines). The model says what breaks, not which change causes it.
 */
export function providerSpot(
  patches: readonly ChangedFile[],
  consumerText: string,
  isTest: (path: string) => boolean,
): { path: string; line: number; side: 'base' | 'head' } {
  const wanted = new Set(namesIn(consumerText));
  let best: { path: string; line: number; side: 'base' | 'head'; score: number } | undefined;
  for (const f of patches) {
    if (f.patch === undefined || isTest(f.path)) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/m.exec(f.patch);
    if (hunk === null) continue;
    const added = f.patch.split('\n').some((l) => l.startsWith('+') && !l.startsWith('+++'));
    const side = added && hunk[3] !== '0' ? 'head' : 'base';
    const line = Math.max(1, Number(side === 'head' ? hunk[2] : hunk[1]));
    let score = 0;
    for (const raw of f.patch.split('\n'))
      if (raw.startsWith('+') || raw.startsWith('-'))
        for (const n of namesIn(raw.slice(1))) if (wanted.has(n)) score += 1;
    if (best === undefined || score > best.score) best = { path: f.path, line, side, score };
  }
  return best === undefined
    ? { path: patches[0]?.path ?? '.', line: 1, side: 'head' }
    : { path: best.path, line: best.line, side: best.side };
}
