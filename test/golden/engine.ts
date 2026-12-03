import type { Db } from 'mongodb';
import { BrainStore } from '../../src/brain/store.js';
import type { Verdict } from '../../src/brain/impact.js';
import { emptyDatabase } from '../helpers/mongo.js';
import type { Checkout } from '../../src/git/clone.js';
import { createLogger } from '../../src/lib/logger.js';
import { GitHosts } from '../../src/hosts/registry.js';
import type { GitHostAdapter, InlineCommentInput } from '../../src/hosts/types.js';
import { createReviewExecutor } from '../../src/review/executor.js';
import { Findings } from '../../src/review/findings-store.js';
import type { FindingCategory } from '../../src/review/findings.js';
import { createPrDiffService } from '../../src/review/pr-diff.js';
import { rerunAfterScan } from '../../src/review/rerun.js';
import { ReviewRuns, type ReviewKey } from '../../src/review/runs.js';
import { pinForRun } from '../../src/review/snapshot.js';
import { writeTree } from '../helpers/fixture-dir.js';
import { scanFiles } from '../helpers/scan.js';

export type Files = Record<string, string>;

/** What a reviewed PR is known to be, and what the review must say about it. */
export interface Expectation {
  /** What the PR really is: a break that must be caught, or a change that must not be blocked. */
  kind: 'breaks' | 'safe';
  /** The verdict the review must reach. Only `breaks-now` blocks under the default blocking policy. */
  verdict: Verdict;
  /** Every one must be flagged: `repo:path` of a consumer, or of the line a finding is on. */
  sites?: readonly string[];
  /** The finding categories that must appear, and no others. */
  findings?: readonly FindingCategory[];
}

export interface GoldenPr {
  repo: string;
  pr: number;
  /** The whole tree of the PR's head commit. */
  head: Files;
  /** For a PR stacked on another: the tree of its base commit (the head of the PR below). */
  base?: Files;
  stackedOn?: number;
  expect: Expectation;
}

export type Step =
  | { review: number }
  /** The PR's head becomes a new version of its repo's tracked branch, and the PR closes. */
  | { merge: number };

export interface GoldenCase {
  id: string;
  title: string;
  /**
   * The reviewer is known to get this case wrong, and why. It is still run and reported, but does not
   * fail the test; the test fails when it starts to pass, so the note is taken off.
   */
  knownGap?: string;
  /** Each tracked repo's tree on its tracked branch, before any PR. */
  repos: Record<string, Files>;
  prs: readonly GoldenPr[];
  /** What happens, in order; by default every PR is reviewed once, in order. */
  steps?: readonly Step[];
}

export interface PrOutcome {
  verdict: Verdict;
  /** `repo:path` of every consumer of a cross-repo finding, and of the line of every other finding. */
  flagged: string[];
  categories: FindingCategory[];
  reviews: number;
}

export interface Scored {
  repo: string;
  pr: number;
  kind: Expectation['kind'];
  wantVerdict: Verdict;
  outcome: PrOutcome;
  /** Verdict, sites and finding categories are exactly as expected. */
  matches: boolean;
  /** For a break: flagged (not safe) with every expected site named. */
  caught: boolean;
  /** The default blocking policy (breaks-now) would fail a PR that breaks nobody now. */
  falseBlock: boolean;
  /** For a safe change: anything other than safe, or any finding. */
  falseAlarm: boolean;
  problems: string[];
}

const sha = (n: number) => n.toString(16).padStart(40, '0');
const HEAD = (pr: number) => sha(1_000 + pr);
const BASE = (pr: number) => sha(2_000 + pr);
const TRACKED = (repo: string) =>
  sha(100 + Array.from(repo, (c) => c.charCodeAt(0)).reduce((n, c) => n + c, 0));

/** Runs the cases through the real review pipeline: nothing is faked but GitHub and the model. */
export async function runGolden(
  db: Db,
  cases: readonly GoldenCase[],
): Promise<Map<string, Scored[]>> {
  const out = new Map<string, Scored[]>();
  for (const [i, c] of cases.entries())
    out.set(c.id, await runCase(db.client.db(`golden-${String(i)}`), c));
  return out;
}

async function runCase(db: Db, c: GoldenCase): Promise<Scored[]> {
  await emptyDatabase(db);
  const store = await BrainStore.open(db);
  const runs = new ReviewRuns(db);
  const findings = new Findings(db);

  for (const [repoId, files] of Object.entries(c.repos)) {
    await store.registerRepo({
      repoId,
      host: 'github',
      gitUrl: `https://github.com/golden/${repoId}.git`,
      trackedBranch: 'main',
    });
    const { profile, result } = await scanFiles(repoId, files);
    await store.saveVersion({ repoId, commitSha: TRACKED(repoId), stack: profile, result });
  }
  await store.requestIndexUpdate();

  // Each commit a PR names has its own tree, as a clone of it would.
  const trees = new Map<string, string>();
  for (const pr of c.prs) {
    trees.set(HEAD(pr.pr), await writeTree(pr.head));
    if (pr.base !== undefined) trees.set(BASE(pr.pr), await writeTree(pr.base));
  }
  const summaries = new Map<number, string>();
  /** The fingerprints of the findings the last review of each PR posted: what a reader of the PR sees. */
  const posted = new Map<number, Set<string>>();
  const publisher = {
    upsertSummary: (target: { pr: number }, _m: string, body: string) => {
      summaries.set(target.pr, body);
      return Promise.resolve({ commentId: 1, action: 'created' as const });
    },
    publishInline: (
      target: { pr: number },
      _s: string,
      comments: readonly InlineCommentInput[],
    ) => {
      posted.set(target.pr, new Set(comments.map((x) => x.key)));
      return Promise.resolve(
        comments.map((x, n) => ({ key: x.key, action: 'created' as const, commentId: n + 1 })),
      );
    },
    setCheck: () => Promise.resolve({ checkId: 1, action: 'created' as const }),
  };
  const adapter: GitHostAdapter = {
    id: 'github',
    assertRepoUrl: () => undefined,
    cloneAccess: (repo) => Promise.resolve({ url: repo.gitUrl }),
    headOf: () => Promise.resolve(sha(7)),
    publisher,
  };
  const hosts = new GitHosts([adapter]);
  const policy = { allowedGitHosts: ['github.com'] };
  const executor = createReviewExecutor({
    store,
    findings,
    hosts,
    policy,
    logger: createLogger('silent'),
    peers: (exclude) => runs.peers(exclude),
    prDiff: createPrDiffService(() => Promise.resolve(store), {
      policy,
      hosts,
      clone: (options): Promise<Checkout> => {
        const dir = trees.get(options.ref ?? '');
        if (dir === undefined) return Promise.reject(new Error(`no tree for ${options.ref ?? ''}`));
        return Promise.resolve({
          dir,
          sha: options.ref ?? '',
          url: options.url,
          dispose: () => Promise.resolve(),
        });
      },
    }),
  });

  const byNumber = new Map(c.prs.map((p) => [p.pr, p]));
  const keyOf = (n: number): ReviewKey => ({
    repo: (byNumber.get(n) as GoldenPr).repo,
    pr: n,
    headSha: HEAD(n),
  });
  const last = new Map<number, PrOutcome>();
  const reviews = new Map<number, number>();

  /** One review the way the worker runs it: pin, run, store, then run again whoever is out of date. */
  async function review(n: number, first: boolean): Promise<void> {
    const pr = byNumber.get(n) as GoldenPr;
    const key = keyOf(n);
    if (first)
      await runs.claim(key, {
        baseSha: pr.stackedOn === undefined ? TRACKED(pr.repo) : BASE(n),
        headRef: `pr-${String(n)}`,
        baseRef: pr.stackedOn === undefined ? 'main' : `pr-${String(pr.stackedOn)}`,
        ...(pr.stackedOn !== undefined && { stackedOn: pr.stackedOn }),
      });
    const before = await runs.get(key);
    if (before === undefined) return;
    const running = await runs.advance(key, 'running', {
      brainVersions: await pinForRun(store, before),
    });
    if (running === undefined) return;
    const result = await executor({ run: running, signal: new AbortController().signal });
    await runs.advance(key, result.status, {
      verdict: result.verdict,
      delta: result.delta,
      conflictsWith: result.conflictsWith,
      dependsOn: result.dependsOn,
    });
    reviews.set(n, (reviews.get(n) ?? 0) + 1);
    // The store keeps every finding ever reported for this head; the PR shows the last review's.
    const shown = posted.get(n) ?? new Set<string>();
    const stored = (await findings.listForRun(key)).filter((f) => shown.has(f.fingerprint));
    last.set(n, {
      verdict: result.verdict ?? 'safe',
      flagged: [
        ...new Set(
          stored.flatMap((f) =>
            f.category === 'cross_repo_breaking'
              ? f.consumers.map((u) => `${u.repo}:${u.path}`)
              : [`${f.provider.repo}:${f.provider.path}`],
          ),
        ),
      ].sort(),
      categories: [...new Set(stored.map((f) => f.category))].sort(),
      reviews: 0,
    });
    await sendBack((result.rerun ?? []).map((r) => r.pr));
  }

  /** The reviews put back on the queue run again; each is run at most a few times. */
  async function sendBack(prs: readonly number[]): Promise<void> {
    for (const n of prs) {
      if ((reviews.get(n) ?? 0) >= 6) continue;
      if ((await runs.requeue(keyOf(n))) !== undefined) await review(n, false);
    }
  }

  for (const step of c.steps ?? c.prs.map((p) => ({ review: p.pr }))) {
    if ('review' in step) await review(step.review, true);
    else {
      const pr = byNumber.get(step.merge) as GoldenPr;
      await runs.cancel(pr.repo, pr.pr);
      const { profile, result } = await scanFiles(pr.repo, pr.head);
      const saved = await store.saveVersion({
        repoId: pr.repo,
        commitSha: sha(5_000 + pr.pr),
        stack: profile,
        result,
      });
      await store.requestIndexUpdate();
      const open = await runs.openRuns();
      const stale: number[] = [];
      await rerunAfterScan({
        store,
        runs: {
          openRuns: () => Promise.resolve(open),
          skippedForBaseline: () => Promise.resolve([]),
        },
        requeue: (key) => {
          stale.push(key.pr);
          return Promise.resolve(true);
        },
        repoId: pr.repo,
        version: saved.version,
        log: { info: () => undefined },
      });
      await sendBack(stale);
    }
  }

  return c.prs.map((pr) => score(pr, last.get(pr.pr), reviews.get(pr.pr) ?? 0));
}

function score(pr: GoldenPr, got: PrOutcome | undefined, reviews: number): Scored {
  const outcome: PrOutcome = {
    ...(got ?? { verdict: 'safe', flagged: [], categories: [] }),
    reviews,
  };
  const want = pr.expect;
  const problems: string[] = [];
  if (got === undefined) problems.push('was never reviewed');
  if (outcome.verdict !== want.verdict)
    problems.push(`verdict ${outcome.verdict}, expected ${want.verdict}`);
  const missing = (want.sites ?? []).filter((s) => !outcome.flagged.includes(s));
  if (missing.length > 0) problems.push(`did not flag ${missing.join(', ')}`);
  const expectedCategories = [...(want.findings ?? [])].sort();
  if (outcome.categories.join() !== expectedCategories.join())
    problems.push(
      `findings [${outcome.categories.join(', ')}], expected [${expectedCategories.join(', ')}]`,
    );
  const flaggedAll = missing.length === 0 && outcome.verdict !== 'safe';
  return {
    repo: pr.repo,
    pr: pr.pr,
    kind: want.kind,
    wantVerdict: want.verdict,
    outcome,
    matches: problems.length === 0,
    caught: want.kind === 'breaks' && flaggedAll,
    falseBlock: want.verdict !== 'breaks-now' && outcome.verdict === 'breaks-now',
    falseAlarm:
      want.kind === 'safe' && (outcome.verdict !== 'safe' || outcome.categories.length > 0),
    problems,
  };
}

export interface Rates {
  breaks: number;
  caught: number;
  /** PRs that must not be blocked: the expected verdict is anything but breaks-now. */
  unblocked: number;
  falseBlocks: number;
  safe: number;
  falseAlarms: number;
  catchRate: number;
  falseBlockRate: number;
  falseAlarmRate: number;
}

export function rates(scored: readonly Scored[]): Rates {
  const breaks = scored.filter((s) => s.kind === 'breaks');
  const safe = scored.filter((s) => s.kind === 'safe');
  const unblocked = scored.filter((s) => s.wantVerdict !== 'breaks-now');
  const caught = breaks.filter((s) => s.caught).length;
  const falseBlocks = unblocked.filter((s) => s.falseBlock).length;
  const falseAlarms = safe.filter((s) => s.falseAlarm).length;
  return {
    breaks: breaks.length,
    caught,
    unblocked: unblocked.length,
    falseBlocks,
    safe: safe.length,
    falseAlarms,
    catchRate: breaks.length === 0 ? 1 : caught / breaks.length,
    falseBlockRate: unblocked.length === 0 ? 0 : falseBlocks / unblocked.length,
    falseAlarmRate: safe.length === 0 ? 0 : falseAlarms / safe.length,
  };
}

/** The table and the three rates, as the script and the test print them. */
export function report(
  results: ReadonlyMap<string, Scored[]>,
  titles: ReadonlyMap<string, string>,
  gaps: ReadonlyMap<string, string> = new Map(),
): string {
  const all = [...results.values()].flat();
  const lines = ['Golden set', ''];
  for (const [id, scored] of results)
    for (const s of scored)
      lines.push(
        `${s.matches ? 'ok  ' : gaps.has(id) ? 'GAP ' : 'FAIL'} ${id}  ${s.repo}#${String(s.pr)}  ${s.kind.padEnd(6)} ${s.outcome.verdict.padEnd(17)} ` +
          `${titles.get(id) ?? ''}${s.problems.length > 0 ? `  <- ${s.problems.join('; ')}` : ''}${gaps.has(id) ? `  [known gap: ${gaps.get(id) ?? ''}]` : ''}`,
      );
  const r = rates(all);
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  lines.push(
    '',
    `PRs: ${String(all.length)} (${String(r.breaks)} breaks, ${String(r.safe)} safe)`,
    `Catch rate:       ${pct(r.catchRate)} (${String(r.caught)} of ${String(r.breaks)} breaks flagged with every site named)`,
    `False-block rate: ${pct(r.falseBlockRate)} (${String(r.falseBlocks)} of ${String(r.unblocked)} PRs that break nobody now would fail the default blocking policy)`,
    `False-alarm rate: ${pct(r.falseAlarmRate)} (${String(r.falseAlarms)} of ${String(r.safe)} safe changes got any finding or a verdict other than safe)`,
  );
  return lines.join('\n');
}
