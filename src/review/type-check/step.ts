import { summariseImpact, type ChangeImpact, type ImpactReport } from '../../brain/impact.js';
import type { Checkout } from '../../git/clone.js';
import { readPackageFiles } from './files.js';
import { checkPython, type MypyRunner, type PythonCheckInput } from './mypy.js';
import { runTypeCheck, type TypeCheckLimits } from './run.js';
import type { TypeCheckInput, TypeCheckOutcome } from './typescript.js';

/**
 * The review step that type-checks consumers: the
 * uses that impact could only call *at risk*, of contracts with types, are type-checked against
 * the provider's source before and after the PR. A use the compiler confirms becomes a break,
 * marked verified with the compiler's message; every other use stays as it was. A consumer is
 * cloned at the commit of the brain version the review pinned for it and deleted after. The
 * step never fails the review: what cannot be checked is counted and said.
 */
export interface TypeCheckSettings {
  enabled: boolean;
  excludeRepos: readonly string[];
  maxConsumers: number;
  totalMs: number;
  limits: TypeCheckLimits;
  /** Where mypy is, for Python consumers; absent, their uses stay at risk. */
  mypy?: Pick<MypyRunner, 'python' | 'mypyPath'>;
}

export interface TypeCheckSummary {
  /** Uses at risk the step looked at. */
  checked: number;
  /** Of those, the uses the compiler confirmed as breaks. */
  confirmed: number;
  /** Uses at risk that could not be checked (budget, limits, no clone, not TypeScript). */
  notChecked: number;
  /** Why the step did nothing, when it did nothing. */
  off?: 'disabled' | 'excluded';
}

export interface TypeCheckContext {
  providerRepo: string;
  /** The provider's checkout at the PR head. */
  headDir: string;
  /** The provider's checkout at the base, cloned when first needed; the caller disposes of it. */
  baseDir: () => Promise<string | undefined>;
  /** The provider's contracts at base and head: where each changed contract lives, and the package names. */
  providerContracts: readonly {
    contractId: string;
    kind: string;
    name: string;
    packagePath: string;
    exposedVia?: string;
  }[];
  signal?: AbortSignal;
}

export interface TypeCheckDeps {
  settings: () => TypeCheckSettings;
  /** A checkout of a consumer repo at the commit the review pinned for it, or nothing. */
  consumerCheckout: (repoId: string) => Promise<Checkout | undefined>;
  check?: (input: TypeCheckInput, limits: TypeCheckLimits) => Promise<TypeCheckOutcome[]>;
  checkPython?: (input: PythonCheckInput, runner: MypyRunner) => Promise<TypeCheckOutcome[]>;
  now?: () => number;
}

/** Contract kinds whose uses a compiler can judge. */
const TYPED = new Set(['component', 'function', 'class', 'type', 'value']);
type Language = 'ts' | 'py';
const SOURCES: Record<Language, RegExp> = { ts: /\.(?:tsx?|jsx?|mts|cts)$/, py: /\.pyi?$/ };
const languageOf = (p: string): Language | undefined =>
  SOURCES.ts.test(p) ? 'ts' : SOURCES.py.test(p) ? 'py' : undefined;
const TOOL: Record<Language, { by: 'tsc' | 'mypy'; name: string }> = {
  ts: { by: 'tsc', name: 'the TypeScript compiler' },
  py: { by: 'mypy', name: 'mypy' },
};
const MAX_USE_FILES = 50;

interface Group {
  language: Language;
  consumerRepo: string;
  consumerPackage: string;
  providerPackage: string;
  names: string[];
  uses: { path: string; line: number }[];
}

export async function verifyWithTypes(
  report: ImpactReport,
  ctx: TypeCheckContext,
  deps: TypeCheckDeps,
): Promise<{ report: ImpactReport; summary: TypeCheckSummary }> {
  const settings = deps.settings();
  const candidates = atRisk(report);
  const empty = { checked: 0, confirmed: 0, notChecked: 0 };
  if (candidates.length === 0) return { report, summary: empty };
  if (!settings.enabled)
    return { report, summary: { ...empty, notChecked: candidates.length, off: 'disabled' } };
  if (settings.excludeRepos.includes(ctx.providerRepo))
    return { report, summary: { ...empty, notChecked: candidates.length, off: 'excluded' } };

  const outcomes = new Map<string, TypeCheckOutcome & { language: Language }>();
  const groups = groupsOf(report, ctx, settings.excludeRepos);
  const now = deps.now ?? Date.now;
  const started = now();
  const check = deps.check ?? runTypeCheck;
  const checkPy = deps.checkPython ?? checkPython;
  const headCache = new Map<string, Record<string, string>>();
  const baseCache = new Map<string, Record<string, string>>();
  const consumersSeen = new Set<string>();
  for (const group of groups) {
    const consumerKey = `${group.consumerRepo}\u0000${group.consumerPackage}`;
    const overBudget =
      (!consumersSeen.has(consumerKey) && consumersSeen.size >= settings.maxConsumers) ||
      now() - started > settings.totalMs ||
      ctx.signal?.aborted === true;
    // Python consumers need mypy; without it they stay at risk, counted as not checked.
    if (overBudget || (group.language === 'py' && settings.mypy === undefined)) continue;
    consumersSeen.add(consumerKey);
    const checkout = await deps.consumerCheckout(group.consumerRepo).catch(() => undefined);
    if (checkout === undefined) continue;
    try {
      const read = (dir: string, pkg: string) =>
        readPackageFiles(dir, pkg, undefined, group.language);
      const consumer = await read(checkout.dir, group.consumerPackage);
      const cacheKey = `${group.language}\u0000${group.providerPackage}`;
      const head =
        headCache.get(cacheKey) ?? (await read(ctx.headDir, group.providerPackage)).files;
      headCache.set(cacheKey, head);
      const baseDir = await ctx.baseDir();
      if (baseDir === undefined) continue;
      const base = baseCache.get(cacheKey) ?? (await read(baseDir, group.providerPackage)).files;
      baseCache.set(cacheKey, base);
      const provider = { packageDir: group.providerPackage, base, head };
      let result: TypeCheckOutcome[];
      if (group.language === 'py' && settings.mypy !== undefined) {
        result = await checkPy(
          {
            consumer: { files: consumer.files, packageDir: group.consumerPackage },
            provider,
            uses: group.uses,
          },
          { ...settings.mypy, ...settings.limits },
        );
      } else {
        const tsconfigPath = [group.consumerPackage, 'tsconfig.json']
          .filter((p) => p !== '.')
          .join('/');
        result = await check(
          {
            consumer: {
              files: consumer.files,
              packageDir: group.consumerPackage,
              ...(consumer.files[tsconfigPath] === undefined
                ? {}
                : { tsconfig: consumer.files[tsconfigPath] }),
            },
            provider: { names: group.names, ...provider },
            uses: group.uses,
          },
          settings.limits,
        );
      }
      for (const r of result)
        outcomes.set(key(group.consumerRepo, group.consumerPackage, r.path, r.line), {
          ...r,
          language: group.language,
        });
    } finally {
      await checkout.dispose();
    }
  }

  const changes = report.changes.map((change) => upgraded(change, outcomes));
  let confirmed = 0;
  let checked = 0;
  for (const c of candidates) {
    const outcome = outcomes.get(key(c.repo, c.packagePath, c.path, c.line));
    if (outcome === undefined || outcome.outcome === 'not-checked') continue;
    checked += 1;
    if (outcome.outcome === 'breaks') confirmed += 1;
  }
  return {
    report: { ...report, ...summariseImpact(changes), changes },
    summary: { checked, confirmed, notChecked: candidates.length - checked },
  };
}

const key = (repo: string, pkg: string, path: string, line: number) =>
  [repo, pkg, path, String(line)].join('\u0000');

/** Every direct use at risk of a typed contract, in production code. */
function atRisk(report: ImpactReport) {
  const seen = new Map<string, { repo: string; packagePath: string; path: string; line: number }>();
  for (const change of report.changes) {
    if (!TYPED.has(change.kind)) continue;
    for (const c of change.consumers)
      for (const u of c.usages)
        if (u.verdict === 'at-risk' && u.scope === undefined)
          seen.set(key(c.repo, c.packagePath, u.path, u.line), {
            repo: c.repo,
            packagePath: c.packagePath,
            path: u.path,
            line: u.line,
          });
  }
  return [...seen.values()];
}

/** One check per consumer package and provider package, with the uses it holds, in a stable order. */
function groupsOf(
  report: ImpactReport,
  ctx: TypeCheckContext,
  exclude: readonly string[],
): Group[] {
  const byId = new Map(ctx.providerContracts.map((c) => [c.contractId, c]));
  const groups = new Map<string, Group>();
  for (const change of report.changes) {
    if (!TYPED.has(change.kind)) continue;
    const contract = byId.get(change.contractId);
    if (contract === undefined) continue;
    // TypeScript reaches the provider by its npm name, mypy by its modules on the path.
    const names = ctx.providerContracts
      .filter(
        (c) =>
          c.kind === 'package' &&
          c.packagePath === contract.packagePath &&
          c.exposedVia?.startsWith('npm:') === true,
      )
      .map((c) => c.exposedVia?.slice('npm:'.length) ?? '');
    const python = contract.exposedVia?.startsWith('python:') === true;
    for (const consumer of change.consumers) {
      if (exclude.includes(consumer.repo)) continue;
      for (const u of consumer.usages) {
        const language = languageOf(u.path);
        if (u.verdict !== 'at-risk' || u.scope !== undefined || language === undefined) continue;
        if (language === 'ts' ? names.length === 0 : !python) continue;
        const k = [language, consumer.repo, consumer.packagePath, contract.packagePath].join(
          '\u0000',
        );
        const group = groups.get(k) ?? {
          language,
          consumerRepo: consumer.repo,
          consumerPackage: consumer.packagePath,
          providerPackage: contract.packagePath,
          names: [...new Set(names)],
          uses: [],
        };
        const files = new Set(group.uses.map((x) => x.path));
        if (!files.has(u.path) && files.size >= MAX_USE_FILES) continue;
        if (!group.uses.some((x) => x.path === u.path && x.line === u.line))
          group.uses.push({ path: u.path, line: u.line });
        groups.set(k, group);
      }
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      a.language.localeCompare(b.language) ||
      a.consumerRepo.localeCompare(b.consumerRepo) ||
      a.consumerPackage.localeCompare(b.consumerPackage) ||
      a.providerPackage.localeCompare(b.providerPackage),
  );
}

/** A change with the uses the compiler confirmed turned into breaks, and the consumers' verdicts again. */
function upgraded(
  change: ChangeImpact,
  outcomes: ReadonlyMap<string, TypeCheckOutcome & { language: Language }>,
): ChangeImpact {
  if (!TYPED.has(change.kind)) return change;
  const consumers = change.consumers.map((consumer) => {
    const usages = consumer.usages.map((u) => {
      const outcome = outcomes.get(key(consumer.repo, consumer.packagePath, u.path, u.line));
      if (u.verdict !== 'at-risk' || outcome?.outcome !== 'breaks') return u;
      return {
        ...u,
        verdict:
          consumer.inRange === false ? ('breaks-on-upgrade' as const) : ('breaks-now' as const),
        reasons: [...u.reasons, `${TOOL[outcome.language].name} confirms it: ${outcome.message}`],
        verified: { by: TOOL[outcome.language].by, message: outcome.message },
      };
    });
    const rank = ['breaks-now', 'breaks-on-upgrade', 'at-risk', 'breaks-tests'] as const;
    const verdict = rank.find((v) => usages.some((u) => u.verdict === v)) ?? consumer.verdict;
    return { ...consumer, usages, verdict };
  });
  return { ...change, consumers };
}
