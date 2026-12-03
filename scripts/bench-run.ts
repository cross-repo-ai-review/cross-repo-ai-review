import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { diffContracts } from '../src/brain/diff.js';
import { assessImpact, type Verdict } from '../src/brain/impact.js';
import { assembleEntries } from '../src/brain/index-entries.js';
import { repoClassifier } from '../src/brain/file-classes.js';
import { satisfies } from '../src/brain/linker.js';
import { buildReverseIndex } from '../src/brain/reverse-index.js';
import type { BrainVersionDoc, ReverseIndexConsumer } from '../src/brain/documents.js';
import { installToolchains } from '../src/extractors/toolchains/index.js';
import { prDelta } from '../src/review/delta.js';
import { findMissingUses } from '../src/review/missing-uses.js';
import { checkChangedUses } from '../src/review/use-checks.js';
import {
  anchorNamesOf,
  contractNamesOf,
  preciseNamesOf,
  findReferences,
  removedFromPatches,
  takenAwayNames,
} from '../src/review/name-search.js';
import type { NameIndex } from '../src/extractors/core/names.js';
import { splitPatch } from './bench-repo-review.js';
import { windowsOf } from '../src/review/consumer-candidates.js';
import {
  chooseConsumerFiles,
  consumerDiffText,
  consumerWindows,
  type NameLookup,
} from '../src/review/consumer-files.js';
import { reviewConsumers, type ConsumerReview } from '../src/review/agent/consumer-reviewer.js';
import { scanDirectory } from '../src/services/scan-directory.js';
import type { ModelCall } from '../src/review/agent/calls.js';
import { contractFilesOf } from '../src/review/executor.js';
import { loadBlocks } from '../src/review/recommended-prompts/library.js';
import { aiStep, siteId } from './bench-ai.js';
import { benchRepoReview } from './bench-repo-review.js';
import {
  BENCH_PROVIDERS,
  createBenchModel,
  type BenchModel,
  type BenchProvider,
} from './bench-model.js';

// The offline replay of the ShopLab benchmark (design: Running and reporting, mode 1; contract:
// the benchmark's RUNNING.md). It reads ONLY the work directory that `npm run materialize` wrote
// (`repos/<repo>/` at the pinned baseline, `prs/<id>/request.json` and `diff.patch`), scans every
// repo into a fresh in-memory brain, replays each PR as a review, and writes one result file per PR.
// It never reads the answer keys, never touches GitHub, and posts nothing anywhere.
//
//   pnpm bench:run --work <dir> --out <results-dir> [--only A-01,B-02] [--benchmark-version 1.0] [--name-search] [--candidates [--candidate-files <n>] [--whole-files <lines>]] [--consumer-at-risk]
//
// The review is the deterministic part of the real PR review, step for step as `review/pr-diff.ts`
// and `review/executor.ts` do it: the PR repo's head is scanned from the baseline with the PR's
// patch applied (by the same scanner the hub uses, so the repo's identity is read too), its
// contracts are diffed against the baseline, the impact of every change is judged against the
// reverse index of the other repos, and the uses the PR adds are linked against the other repos'
// exposes, so a use of something the provider does not expose is found (`review/delta.ts`,
// `review/missing-uses.ts`). Such a use also makes the verdict at least `at-risk`, as in the real
// review. No other PRs are open in the replay, so there are no conflicts and no dependencies on
// other PRs. Without `--provider` no model is called: cost.tokens is 0.
//
// With `--provider ollama|anthropic|groq --model <name>` the product's own AI review also runs on the
// uses the scan was unsure about (`review/ai-review.ts`: judge, then a second look). A note that
// the second look supports changes the result: an at-risk use judged breaking is a break, and one
// judged safe is dropped. The deterministic run and the product's own verdicts are unchanged.
// The product's repo reviewer runs too, with the recommended prompt for the PR repo's detected
// stack (`bench-repo-review.ts`); its findings are sites in the PR's own repo and leave the verdict
// as it is, as in the product.
// `--provider anthropic` and `--provider groq` send code to an outside service and need
// `--allow-external` and ANTHROPIC_API_KEY or GROQ_API_KEY in the environment. Groq's calls are
// sized to its 8,000 tokens a minute, and a 429 waits as long as Groq says.
// `--provider claude-cli` asks Claude Code headless with the runner's own login (no key; e.g.
// `--model claude-sonnet-5-5`). It is an outside service too, so it needs `--allow-external`; a
// call the CLI cannot answer (a plan's usage limit, whatever its words) is waited for and asked
// again. A model call that still fails is a warning in run.json for its PR, and the run exits with
// code 3 (results are still written), so a run with failed calls is never taken for a clean one.

export type BenchVerdict = 'break' | 'at-risk' | 'safe';

/** The exit code of a run whose results were written but some model calls failed for good. */
export const EXIT_MODEL_CALLS_FAILED = 3;

interface Request {
  id: string;
  repo: string;
  baseSha: string;
  headSha: string;
  commitSubject: string;
}

export interface Site {
  consumer: string;
  file: string;
  line: number;
  snippet: string;
}

export interface PrResult {
  id: string;
  verdict: BenchVerdict;
  sites: Site[];
  coverageGaps: string[];
  cost: { tokens: number; toolCalls: number; seconds: number };
}

/** Where each site of a result came from, for the analysis; the result file itself does not say. */
export interface Provenance {
  /** Consumer call sites hit by a changed contract. */
  impact: number;
  /** New uses of something the provider does not expose, at the PR's own lines. */
  missingUse: number;
  /** New or changed uses that do not fit what their provider offers, at the PR's own lines. */
  useMismatch: number;
  /** Places in other repos that name what the PR takes away. */
  nameSearch?: number;
  /** With `--candidates`: lines that chose a file for a model to read. */
  candidates?: number;
  /** With a model: lines of other repos the consumer review found breaking. */
  consumerReview?: number;
  /** Findings of the repo reviewer in the PR's own repo (model runs only). */
  repoReview?: number;
}

type Worst = Exclude<Verdict, 'safe'> | undefined;

const RANK = new Map<Verdict, number>([
  ['breaks-now', 0],
  ['breaks-on-upgrade', 1],
  ['at-risk', 2],
]);

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

/**
 * The verdict a benchmark result carries. `worst` is the worst production verdict of the consumer
 * sites; a use of something the provider does not expose makes it at least `at-risk`, as the real
 * review does (`worseVerdict(report.verdict, 'at-risk')`).
 */
export function benchVerdict(worst: Worst, missingUses = 0): BenchVerdict {
  if (worst === 'breaks-now' || worst === 'breaks-on-upgrade') return 'break';
  if (worst === 'at-risk' || missingUses > 0) return 'at-risk';
  return 'safe';
}

/** The worst verdict among a PR's sites, for the model's overview. */
function benchToVerdict(siteVerdicts: ReadonlyMap<string, Verdict>): Verdict {
  let worst: Verdict = 'safe';
  for (const v of siteVerdicts.values()) if ((RANK.get(v) ?? 9) < (RANK.get(worst) ?? 9)) worst = v;
  return worst;
}

/** The version each contract's package has after the change (the same rule as `review/pr-diff.ts`). */
function packageVersions(base: BrainVersionDoc, head: BrainVersionDoc): Map<string, string> {
  const versions = new Map<string, string>();
  for (const c of head.exposes) {
    const sig = c.signature;
    const version =
      c.kind === 'package' && typeof sig === 'object' && sig !== null
        ? (sig as { version?: unknown }).version
        : undefined;
    if (typeof version === 'string') versions.set(c.packagePath, version);
  }
  const out = new Map<string, string>();
  for (const c of [...base.exposes, ...head.exposes]) {
    const version = versions.get(c.packagePath);
    if (version !== undefined) out.set(c.contractId, version);
  }
  return out;
}

function judgedAt(entry: ReverseIndexConsumer, version: string | undefined): ReverseIndexConsumer {
  if (version === undefined || entry.range === undefined) return entry;
  const inRange = satisfies(version, entry.range);
  return inRange === undefined ? entry : { ...entry, inRange };
}

/** The text on a line of a file, for the result's evidence. */
async function lineOf(repoDir: string, file: string, line: number): Promise<string> {
  try {
    const text = await readFile(path.join(repoDir, file), 'utf8');
    return (text.split('\n')[line - 1] ?? '').trim().slice(0, 300);
  } catch {
    return '';
  }
}

/**
 * Where a line of the PR's head is in the pinned baseline: the same text, nearest the same line
 * number. A site in the PR's own repo is reported there, quoting the baseline, because the scorer
 * checks evidence against the baseline. A line the PR adds has no baseline place: `undefined`, and
 * it is not reported (it cannot be a site of the pinned code).
 */
async function inBaseline(
  baseDir: string,
  headDir: string,
  file: string,
  line: number,
): Promise<{ line: number; snippet: string } | undefined> {
  const text = (await lineOf(headDir, file, line)).trim();
  if (text === '') return undefined;
  let base: string[];
  try {
    base = (await readFile(path.join(baseDir, file), 'utf8')).split('\n');
  } catch {
    return undefined;
  }
  let best: number | undefined;
  base.forEach((l, i) => {
    if (l.trim().slice(0, 300) !== text) return;
    if (best === undefined || Math.abs(i + 1 - line) < Math.abs(best - line)) best = i + 1;
  });
  return best === undefined ? undefined : { line: best, snippet: text };
}

/** A repo scanned the way the hub scans it, shaped like a stored brain version. */
/** The name index of each repo scanned, by repo (and of the PR heads), for the name search. */
const namesOf = new Map<string, NameIndex>();

async function scan(repoId: string, dir: string, commit: string): Promise<BrainVersionDoc> {
  const { profile, result } = await scanDirectory(repoId, dir);
  if (result.names !== undefined) namesOf.set(`${repoId}\u0000${commit}`, result.names);
  return {
    schemaVersion: 1,
    repoId,
    version: 1,
    commitSha: commit,
    stack: profile,
    exposes: result.exposes,
    consumes: result.consumes,
    problems: result.problems,
    extractorVersions: result.extractorVersions,
    parserVersions: result.parserVersions,
    fileClasses: result.fileClasses,
    scanCoverage: result.scanCoverage,
    ...(result.identity !== undefined && { identity: result.identity }),
    contentHash: '',
    scannedAt: new Date(0),
  };
}

/**
 * Where a PR's contract changes went, counted without any answer key: a breaking or risky change
 * with no linked use anywhere (`noConsumers`) was lost at linking or is truly unused; one with
 * linked uses that no impact rule judged hit (`linkedNotHit`) was lost at the rules or is truly safe.
 */
export interface Funnel {
  changes: { breaking: number; risky: number; safe: number };
  noConsumers: number;
  linkedNotHit: number;
  hit: number;
  /** `noConsumers` and `linkedNotHit` by contract kind. */
  byKind: Record<string, { noConsumers: number; linkedNotHit: number }>;
  /** The consumer side: uses the PR adds or changes, those linked to another repo, those that do not fit. */
  uses: { changed: number; linked: number; mismatched: number };
  notComparable: boolean;
}

const emptyFunnel = (): Funnel => ({
  changes: { breaking: 0, risky: 0, safe: 0 },
  noConsumers: 0,
  linkedNotHit: 0,
  hit: 0,
  byKind: {},
  uses: { changed: 0, linked: 0, mismatched: 0 },
  notComparable: false,
});

/** The funnels of every PR added up. */
export function totalFunnel(funnels: readonly Funnel[]): Funnel {
  const total = emptyFunnel();
  for (const f of funnels) {
    for (const s of ['breaking', 'risky', 'safe'] as const) total.changes[s] += f.changes[s];
    total.noConsumers += f.noConsumers;
    total.linkedNotHit += f.linkedNotHit;
    total.hit += f.hit;
    for (const k of ['changed', 'linked', 'mismatched'] as const) total.uses[k] += f.uses[k];
    for (const [kind, k] of Object.entries(f.byKind)) {
      const t = (total.byKind[kind] ??= { noConsumers: 0, linkedNotHit: 0 });
      t.noConsumers += k.noConsumers;
      t.linkedNotHit += k.linkedNotHit;
    }
  }
  total.notComparable = funnels.some((f) => f.notComparable);
  return total;
}

export interface Replay {
  /** Where each PR's contract changes went (see `Funnel`). */
  funnels: Record<string, Funnel>;
  /** With `candidates`: the files chosen for a model to read, per PR, and why. */
  candidates?: Record<string, { repo: string; path: string; reasons: string[] }[]>;
  /** With a model: what the consumer review did, per PR. */
  consumerReviews?: Record<string, ConsumerReview['counts']>;
  /** The model calls of the run, by PR, when a model was used. */
  calls?: Record<string, ModelCall[]>;
  /** What the notes changed, by PR: uses made breaks, and uses dropped as safe. */
  noteEffects?: Record<string, { toBreak: number; dropped: number }>;
  /** What the repo review did, by PR, and the blocks of the prompt it used (model runs only). */
  repoReviews?: Record<string, { state: string; reason?: string; blocks: string[] }>;
  results: PrResult[];
  provenance: Record<string, Provenance>;
  warnings: string[];
  extractorVersions: Record<string, string>;
}

/** Replays the PRs of a work directory as reviews. The caller installs the toolchains. */
export async function replay(
  work: string,
  only?: readonly string[],
  model?: BenchModel,
  /** Report the name search's places as sites too (off by default: in the product they are information only). */
  /** `candidates`: report every line that chose a file for the model to read, as a ceiling. */
  options: {
    nameSearch?: boolean;
    candidates?: boolean;
    /** Ceiling experiments: how many files are chosen, and files up to this many lines read whole. */
    candidateFiles?: number;
    wholeFilesUpTo?: number;
    /** Count the consumer review's breaks towards the verdict, as `at-risk`. */
    consumerAtRisk?: boolean;
  } = {},
): Promise<Replay> {
  const temps: string[] = [];
  try {
    // A fresh brain: every repo of the work directory scanned at its pinned baseline, in memory.
    const repoNames = (await readdir(path.join(work, 'repos'), { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const main: BrainVersionDoc[] = [];
    for (const name of repoNames) {
      const dir = path.join(work, 'repos', name);
      main.push(await scan(name, dir, git(dir, 'rev-parse', 'HEAD')));
    }
    const classify = repoClassifier(main);
    const index = new Map(
      assembleEntries(buildReverseIndex(main, new Date(0), classify).docs).map((e) => [
        e.contractId,
        e.consumers,
      ]),
    );
    const providers = main.map((v) => ({
      repoId: v.repoId,
      exposes: v.exposes,
      identity: v.identity,
    }));

    const ids = (await readdir(path.join(work, 'prs')))
      .filter((id) => only === undefined || only.includes(id))
      .sort();
    const commits = new Map(main.map((v) => [v.repoId, v.commitSha]));
    const calls: Record<string, ModelCall[]> = {};
    const noteEffects: Record<string, { toBreak: number; dropped: number }> = {};
    const repoReviews: NonNullable<Replay['repoReviews']> = {};
    const blocks = model === undefined ? [] : await loadBlocks();
    const results: PrResult[] = [];
    const provenance: Record<string, Provenance> = {};
    const funnels: Record<string, Funnel> = {};
    const candidates: Record<string, { repo: string; path: string; reasons: string[] }[]> = {};
    const consumerReviews: Record<string, ConsumerReview['counts']> = {};
    const warnings: string[] = [];
    for (const id of ids) {
      const started = Date.now();
      const failedBefore = model?.failures().count ?? 0;
      const request = JSON.parse(
        await readFile(path.join(work, 'prs', id, 'request.json'), 'utf8'),
      ) as Request;
      const base = main.find((v) => v.repoId === request.repo);
      if (base === undefined)
        throw new Error(`${id}: the repo ${request.repo} is not in the work directory`);

      // The PR's head: the baseline with the PR's own patch applied, in a copy so the baseline stays as it was.
      const tmp = await mkdtemp(path.join(os.tmpdir(), 'bench-run-'));
      temps.push(tmp);
      await cp(path.join(work, 'repos', request.repo), tmp, { recursive: true });
      git(tmp, 'apply', '--whitespace=nowarn', path.join(work, 'prs', id, 'diff.patch'));
      const head = await scan(request.repo, tmp, request.headSha);

      const sites = new Map<string, Site>();
      /** The production verdict of each consumer site found through a changed contract. */
      const siteVerdicts = new Map<string, Verdict>();
      let impactSites = 0;
      let missingSites = 0;
      let mismatchSites = 0;
      const mismatchKeys = new Set<string>();
      let nameSites = 0;
      const diff = diffContracts(base, head);
      let report: ReturnType<typeof assessImpact> | undefined;
      const funnel = emptyFunnel();
      funnels[id] = funnel;
      if (!diff.comparable) {
        funnel.notComparable = true;
        warnings.push(`${id}: not comparable (${diff.mismatches.join('; ')})`);
      } else {
        const versions = packageVersions(base, head);
        report = assessImpact(
          diff.changes,
          (contractId) =>
            (index.get(contractId) ?? []).map((e) => judgedAt(e, versions.get(contractId))),
          classify,
        );
        for (const change of diff.changes) {
          funnel.changes[change.severity] += 1;
          if (change.severity === 'safe') continue;
          const hitBy = report.changes.find((c) => c.contractId === change.contractId);
          const stage =
            (index.get(change.contractId) ?? []).length === 0
              ? 'noConsumers'
              : (hitBy?.consumers.length ?? 0) === 0
                ? 'linkedNotHit'
                : 'hit';
          funnel[stage] += 1;
          if (stage !== 'hit') {
            const k = (funnel.byKind[change.kind] ??= { noConsumers: 0, linkedNotHit: 0 });
            k[stage] += 1;
          }
        }
        for (const change of report.changes)
          for (const consumer of change.consumers)
            for (const usage of consumer.usages) {
              // Code that does not ship (tests, stories) is not a finding of a review.
              if (usage.scope !== undefined || usage.verdict === 'breaks-tests') continue;
              const key = siteId(consumer.repo, usage.path, usage.line);
              if (!sites.has(key)) {
                sites.set(key, {
                  consumer: consumer.repo,
                  file: usage.path,
                  line: usage.line,
                  snippet:
                    usage.snippet?.trim().slice(0, 300) ??
                    (await lineOf(path.join(work, 'repos', consumer.repo), usage.path, usage.line)),
                });
                impactSites += 1;
              }
              const was = siteVerdicts.get(key);
              if (was === undefined || (RANK.get(usage.verdict) ?? 9) < (RANK.get(was) ?? 9))
                siteVerdicts.set(key, usage.verdict);
            }

        // What the PR newly uses, linked against the other repos as they are now: a use of
        // something its provider does not expose is a finding at the PR's own line.
        const delta = await prDelta({
          repoId: request.repo,
          changes: report.changes,
          baseConsumes: base.consumes,
          headConsumes: head.consumes,
          headExposes: head.exposes,
          providers: () => Promise.resolve(providers),
        });
        for (const { use } of findMissingUses({ delta }, [])) {
          // Counted for the verdict, reported as a site only where the baseline has that line.
          missingSites += 1;
          const at = await inBaseline(
            path.join(work, 'repos', request.repo),
            tmp,
            use.path,
            use.line,
          );
          if (at === undefined) continue;
          const key = siteId(request.repo, use.path, at.line);
          if (sites.has(key)) continue;
          sites.set(key, { consumer: request.repo, file: use.path, ...at });
        }
        // What the PR's new or changed uses read, pass and send, against what their providers offer now.
        const checked = await checkChangedUses({
          repoId: request.repo,
          baseConsumes: base.consumes,
          headConsumes: head.consumes,
          headExposes: head.exposes,
          providers: () => Promise.resolve(providers),
          classify,
        });
        funnel.uses = checked.counts;
        // The name search: other repos that still name what the PR takes away.
        const headNames = namesOf.get(`${request.repo}\u0000${request.headSha}`);
        if (headNames !== undefined && options.nameSearch === true) {
          const taken = takenAwayNames({
            removed: removedFromPatches(
              splitPatch(await readFile(path.join(work, 'prs', id, 'diff.patch'), 'utf8')),
            ),
            head: headNames,
            contractNames: contractNamesOf(base.exposes),
            precise: preciseNamesOf(base.exposes),
            isTest: (p) => classify(request.repo, p) !== 'production',
          });
          const hits = await findReferences({
            taken,
            myRepo: request.repo,
            lookup: (tokens) =>
              Promise.resolve(
                main.flatMap((v) => {
                  const idx = namesOf.get(`${v.repoId}\u0000${v.commitSha}`);
                  return idx === undefined
                    ? []
                    : tokens.flatMap((t) => {
                        const e = idx.names.get(t);
                        return e === undefined || e.places.length === 0
                          ? []
                          : [
                              {
                                repoId: v.repoId,
                                token: t,
                                places: e.places,
                                ...(e.more ? { more: true } : {}),
                              },
                            ];
                      });
                }),
              ),
            reported: new Set(sites.keys()),
            anchors: anchorNamesOf(request.repo, base.exposes),
          });
          for (const h of hits)
            for (const p of h.places) {
              const key = siteId(p.repo, p.path, p.line);
              if (sites.has(key)) continue;
              sites.set(key, {
                consumer: p.repo,
                file: p.path,
                line: p.line,
                snippet: await lineOf(path.join(work, 'repos', p.repo), p.path, p.line),
              });
              nameSites += 1;
            }
        }
        for (const m of checked.mismatches) {
          if (m.verdict === 'breaks-tests') continue;
          // Counted, and judged for the verdict, whether or not the baseline has the line.
          const at = await inBaseline(path.join(work, 'repos', request.repo), tmp, m.path, m.line);
          const key = siteId(request.repo, m.path, at?.line ?? m.line);
          if (!mismatchKeys.has(key)) {
            mismatchKeys.add(key);
            mismatchSites += 1;
          }
          if (at !== undefined && !sites.has(key))
            sites.set(key, { consumer: request.repo, file: m.path, ...at });
          const was = siteVerdicts.get(key);
          if (was === undefined || (RANK.get(m.verdict) ?? 9) < (RANK.get(was) ?? 9))
            siteVerdicts.set(key, m.verdict);
        }
      }
      // The model's notes, when a model is used: only a note the second look supported counts.
      if (model !== undefined && report !== undefined) {
        const step = await aiStep({
          runner: model.runner,
          work,
          pr: {
            repo: request.repo,
            baseSha: request.baseSha,
            headSha: request.headSha,
            headDir: tmp,
          },
          commits,
          report,
          verdict: benchToVerdict(siteVerdicts),
        });
        calls[id] = step.calls;
        const effect = { toBreak: 0, dropped: 0 };
        for (const [key, note] of step.notes) {
          if (siteVerdicts.get(key) !== 'at-risk') continue;
          if (note.assessment === 'breaks') {
            siteVerdicts.set(key, 'breaks-now');
            effect.toBreak += 1;
          } else {
            siteVerdicts.delete(key);
            sites.delete(key);
            impactSites -= 1;
            effect.dropped += 1;
          }
        }
        noteEffects[id] = effect;
      }
      // The repo review: its findings are sites in the PR's own repo and leave the verdict alone.
      let repoReviewSites = 0;
      if (model !== undefined) {
        const own = await benchRepoReview({
          runner: model.runner,
          blocks,
          repo: request.repo,
          stack: head.stack,
          patch: await readFile(path.join(work, 'prs', id, 'diff.patch'), 'utf8'),
          // Sites go where the baseline has the line (`inBaseline`), the version the scorer checks.
          place: (file, line) =>
            inBaseline(path.join(work, 'repos', request.repo), tmp, file, line),
          contractFiles: contractFilesOf(report?.changes ?? []),
        });
        calls[id] = [...(calls[id] ?? []), ...own.calls];
        repoReviews[id] = {
          state: own.status.state,
          ...('reason' in own.status && { reason: own.status.reason }),
          ...('code' in own.status && { reason: own.status.code }),
          blocks: own.blocks,
        };
        for (const site of own.sites) {
          const key = siteId(site.consumer, site.file, site.line);
          if (sites.has(key)) continue;
          sites.set(key, site);
          repoReviewSites += 1;
        }
      }
      // The files a model would read with the diff, every line that chose them
      // reported as a site: the ceiling of what that step can find.
      let candidateSites = 0;
      let consumerSites = 0;
      // The files a model reads with the diff: chosen in ceiling mode, and for the
      // consumer review whenever a model is used.
      if ((options.candidates === true || model !== undefined) && report !== undefined) {
        const mine = new Set(base.exposes.map((e) => e.contractId));
        const patchText = await readFile(path.join(work, 'prs', id, 'diff.patch'), 'utf8');
        const patches = splitPatch(patchText);
        // The benchmark's own name index, in the order of the tracked versions, then of the names.
        const lookup: NameLookup = (tokens) =>
          Promise.resolve(
            main.flatMap((v) => {
              const idx = namesOf.get(`${v.repoId}\u0000${v.commitSha}`);
              if (idx === undefined) return [];
              return tokens.flatMap((t) => {
                const e = idx.names.get(t);
                return e === undefined
                  ? []
                  : [
                      {
                        repoId: v.repoId,
                        token: t,
                        places: e.places,
                        ...(e.more && { more: true }),
                      },
                    ];
              });
            }),
          );
        const chosen = await chooseConsumerFiles({
          myRepo: request.repo,
          changes: report.changes,
          linkedUses: [...index]
            .filter(([contractId]) => mine.has(contractId))
            .flatMap(([, consumers]) =>
              consumers.flatMap((k) =>
                k.usages.map((u) => ({
                  repo: k.repo,
                  path: u.location.path,
                  line: u.location.line,
                })),
              ),
            ),
          patches,
          head: namesOf.get(`${request.repo}\u0000${request.headSha}`),
          contractNames: contractNamesOf(base.exposes),
          anchors: anchorNamesOf(request.repo, base.exposes),
          isTest: (repo, p) => classify(repo, p) !== 'production',
          lookup,
          repos: main.length,
          ...(options.candidateFiles !== undefined && { max: options.candidateFiles }),
        });
        candidates[id] = chosen.map((c) => ({ repo: c.repo, path: c.path, reasons: c.reasons }));
        for (const c of options.candidates === true ? chosen : []) {
          // Points every 10 lines across each window the model would read: with the scorer's
          // ±5 lines, together they cover the whole window.
          let length = 0;
          try {
            length = (await readFile(path.join(work, 'repos', c.repo, c.path), 'utf8')).split(
              '\n',
            ).length;
          } catch {
            continue;
          }
          const windows =
            options.wholeFilesUpTo !== undefined && length <= options.wholeFilesUpTo
              ? [{ from: 1, to: length }]
              : windowsOf(c.lines, length);
          const points = windows.flatMap((w) => {
            const at: number[] = [];
            for (let l = w.from + 5; l < w.to + 5; l += 10) at.push(Math.min(l, w.to));
            return at;
          });
          for (const line of [...new Set(points)]) {
            const key = siteId(c.repo, c.path, line);
            if (sites.has(key)) continue;
            sites.set(key, {
              consumer: c.repo,
              file: c.path,
              line,
              snippet: await lineOf(path.join(work, 'repos', c.repo), c.path, line),
            });
            candidateSites += 1;
          }
        }
        // The consumer review: the model reads the diff with windows of the
        // chosen files at the pinned baseline. What it keeps passed the quote check and a second look.
        if (model !== undefined && options.candidates !== true) {
          const windows = await consumerWindows(
            chosen,
            (repo, p) => readFile(path.join(work, 'repos', repo, p), 'utf8').catch(() => undefined),
            () => false,
          );
          const diffText = consumerDiffText(
            patches,
            (p) => classify(request.repo, p) !== 'production',
          );
          const review = await reviewConsumers(model.runner, {
            diff: diffText,
            providerLocalOnly: false,
            windows,
          });
          calls[id] = [...(calls[id] ?? []), ...review.calls];
          consumerReviews[id] = review.counts;
          for (const b of review.breaks) {
            const key = siteId(b.repo, b.path, b.line);
            if (!sites.has(key)) {
              sites.set(key, {
                consumer: b.repo,
                file: b.path,
                line: b.line,
                snippet: b.text.trim().slice(0, 300),
              });
              consumerSites += 1;
            }
            // Counted towards the verdict only when asked: in the product it is an AI note for now.
            if (options.consumerAtRisk === true && !siteVerdicts.has(key))
              siteVerdicts.set(key, 'at-risk');
          }
        }
      }
      let worst: Worst;
      for (const v of siteVerdicts.values())
        if (worst === undefined || (RANK.get(v) ?? 9) < (RANK.get(worst) ?? 9)) worst = v as Worst;
      const ordered = [...sites.values()].sort(
        (a, b) =>
          a.consumer.localeCompare(b.consumer) || a.file.localeCompare(b.file) || a.line - b.line,
      );
      results.push({
        id,
        // The name search's places never change the verdict, as in the product.
        verdict: benchVerdict(worst, missingSites + candidateSites),
        sites: ordered,
        coverageGaps: [],
        cost: {
          tokens: (calls[id] ?? []).reduce((n, c) => n + c.inputTokens + c.outputTokens, 0),
          toolCalls: (calls[id] ?? []).length,
          seconds: (Date.now() - started) / 1000,
        },
      });
      // A model call that failed for good leaves the PR judged with less than the model's help:
      // the run says so, so such a run is never taken for a clean one.
      const failed = (model?.failures().count ?? 0) - failedBefore;
      if (failed > 0)
        warnings.push(
          `${id}: ${String(failed)} model call${failed === 1 ? '' : 's'} failed (${model?.failures().reasons.at(-1) ?? 'no reason'})`,
        );
      provenance[id] = {
        impact: impactSites,
        missingUse: missingSites,
        useMismatch: mismatchSites,
        nameSearch: nameSites,
        ...(options.candidates === true && { candidates: candidateSites }),
        ...(model !== undefined &&
          options.candidates !== true && { consumerReview: consumerSites }),
        ...(model !== undefined && { repoReview: repoReviewSites }),
      };
    }
    return {
      ...(model !== undefined && { calls, noteEffects, repoReviews }),
      results,
      provenance,
      funnels,
      ...(options.candidates === true && { candidates }),
      ...(model !== undefined && options.candidates !== true && { consumerReviews }),
      warnings,
      extractorVersions: Object.fromEntries(
        main.flatMap((v) => Object.entries(v.extractorVersions)).sort(),
      ),
    };
  } finally {
    await Promise.all(temps.map((t) => rm(t, { recursive: true, force: true })));
  }
}

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

async function main(): Promise<number> {
  const work = arg('--work');
  const out = arg('--out');
  if (work === undefined || out === undefined) {
    console.error(
      'usage: pnpm bench:run --work <dir> --out <results-dir> [--only A-01,B-02]\n' +
        '       [--provider ollama|anthropic|groq|claude-cli --model <name> [--base-url <url>] [--allow-external]]',
    );
    return 2;
  }
  const providerArg = arg('--provider');
  const modelArg = arg('--model');
  if ((providerArg === undefined) !== (modelArg === undefined)) {
    console.error('--provider and --model go together');
    return 2;
  }
  if (providerArg !== undefined && !BENCH_PROVIDERS.includes(providerArg as BenchProvider)) {
    console.error(`--provider is one of ${BENCH_PROVIDERS.join(', ')}`);
    return 2;
  }
  let model: BenchModel | undefined;
  if (providerArg !== undefined && modelArg !== undefined) {
    try {
      const credential =
        providerArg === 'claude-cli'
          ? undefined
          : process.env[providerArg === 'groq' ? 'GROQ_API_KEY' : 'ANTHROPIC_API_KEY'];
      const baseUrl = arg('--base-url');
      model = createBenchModel({
        provider: providerArg as BenchProvider,
        model: modelArg,
        ...(baseUrl !== undefined && { baseUrl }),
        ...(credential !== undefined && credential !== '' && { credential }),
        allowExternal: process.argv.includes('--allow-external'),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  const only = arg('--only')?.split(',').filter(Boolean);
  const runId = arg('--run-id') ?? `agent-${new Date().toISOString().slice(0, 10)}`;
  const resultsDir = path.join(path.resolve(out), runId);
  await mkdir(resultsDir, { recursive: true });

  const toolchains = installToolchains({
    python: { python: process.env['PYTHON_BIN'] ?? 'python3' },
  });
  try {
    const nameSearch = process.argv.includes('--name-search');
    const candidateMode = process.argv.includes('--candidates');
    const files = arg('--candidate-files');
    const whole = arg('--whole-files');
    const run = await replay(path.resolve(work), only, model, {
      nameSearch,
      candidates: candidateMode,
      ...(files !== undefined && { candidateFiles: Number(files) }),
      ...(whole !== undefined && { wholeFilesUpTo: Number(whole) }),
      consumerAtRisk: process.argv.includes('--consumer-at-risk'),
    });
    for (const r of run.results) {
      await writeFile(path.join(resultsDir, `${r.id}.json`), JSON.stringify(r, null, 2) + '\n');
      const p = run.provenance[r.id];
      console.info(
        `${r.id}  ${r.verdict.padEnd(8)} ${String(r.sites.length).padStart(3)} sites` +
          `  (impact ${String(p?.impact ?? 0)}, missing use ${String(p?.missingUse ?? 0)}` +
          `${p?.repoReview === undefined ? '' : `, repo review ${String(p.repoReview)}`})` +
          `  ${r.cost.seconds.toFixed(1)}s`,
      );
    }
    const agentDir = path.resolve(import.meta.dirname, '..');
    await writeFile(
      path.join(resultsDir, 'run.json'),
      JSON.stringify(
        {
          agent: 'cross-repo-ai-review',
          agentCommit: git(agentDir, 'rev-parse', 'HEAD'),
          agentDirty: git(agentDir, 'status', '--porcelain') !== '',
          mode:
            (model === undefined
              ? 'deterministic (no model)'
              : `model (${model.describe.provider}, ${model.describe.dataLocation}): notes the second look supported change the result`) +
            (nameSearch
              ? '; name search places reported as sites (they do not change the verdict)'
              : '; name search places not reported (information only in the product)') +
            (model !== undefined && !candidateMode
              ? `; consumer review on, ${files ?? '8'} files, its breaks ${process.argv.includes('--consumer-at-risk') ? 'count as at-risk' : 'do not change the verdict'}`
              : '') +
            (candidateMode
              ? `; CEILING MODE: every line the consumer review would show a model is a site, so precision means nothing here; files ${files ?? '8'}, ${whole === undefined ? 'windows of 20 lines each side' : `whole files up to ${whole} lines, else windows`}`
              : ''),
          model: model?.describe.model ?? 'none',
          promptVersion:
            model === undefined
              ? 'none'
              : "the product's role prompts, as shipped; the repo review with the recommended prompt for each repo's detected stack",
          ...(model !== undefined && {
            tokens: Object.values(run.calls ?? {})
              .flat()
              .reduce(
                (t, c) => ({
                  input: t.input + c.inputTokens,
                  output: t.output + c.outputTokens,
                }),
                { input: 0, output: 0 },
              ),
            noteEffects: run.noteEffects,
            repoReviews: run.repoReviews,
          }),
          benchmarkVersion: arg('--benchmark-version') ?? 'unknown',
          date: new Date().toISOString().slice(0, 10),
          node: process.version,
          extractorVersions: run.extractorVersions,
          prs: run.results.length,
          // For the analysis: how many of each result's sites came from a changed contract's
          // consumers, and how many from a new use of something the provider does not expose.
          siteSources: run.provenance,
          ...(run.candidates !== undefined && { candidates: run.candidates }),
          ...(run.consumerReviews !== undefined && { consumerReviews: run.consumerReviews }),
          // Where the contract changes went, without any answer key: the total, then by PR.
          funnel: { total: totalFunnel(Object.values(run.funnels)), byPr: run.funnels },
          warnings: run.warnings,
        },
        null,
        2,
      ) + '\n',
    );
    console.info(`\nWrote ${String(run.results.length)} results and run.json to ${resultsDir}`);
    for (const w of run.warnings) console.warn(`warning: ${w}`);
    // Results are written either way; a distinct exit code tells a script the run is not clean.
    const failed = model?.failures().count ?? 0;
    if (failed > 0) {
      console.error(
        `\n${String(failed)} model call${failed === 1 ? '' : 's'} failed. Reasons: ${model?.failures().reasons.join(' | ') ?? ''}`,
      );
      return EXIT_MODEL_CALLS_FAILED;
    }
    return 0;
  } finally {
    await toolchains.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url.endsWith(path.basename(process.argv[1])))
  process.exitCode = await main();
