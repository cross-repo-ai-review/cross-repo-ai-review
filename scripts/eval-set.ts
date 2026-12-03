import { diffContracts } from '../src/brain/diff.js';
import { assessImpact } from '../src/brain/impact.js';
import { assembleEntries } from '../src/brain/index-entries.js';
import { linkRepos } from '../src/brain/linker.js';
import { repoClassifier } from '../src/brain/file-classes.js';
import { buildReverseIndex } from '../src/brain/reverse-index.js';
import type { BrainVersionDoc } from '../src/brain/documents.js';
import path from 'node:path';
import { installToolchains } from '../src/extractors/toolchains/index.js';
import {
  KEY_FILE,
  PinnedScans,
  pinOf,
  readKey,
  scannedDirs,
  scannedNames,
  type Key,
  type Site,
} from './lib/mfe-set.js';
import { openRepo } from '../src/extractors/core/repo-files.js';
import {
  anchorNamesOf,
  contractNamesOf,
  preciseNamesOf,
  findReferences,
  removedBetween,
  takenAwayNames,
} from '../src/review/name-search.js';

// Scores usage detection and every scenario of a test set against its answer key (M1 go / no-go
// for the Module Federation set). Clones the repos at pinned commits, so it needs network access
// and is not part of `pnpm test`.
//   pnpm eval:mfe            # report; exits 1 if a measurable criterion fails
//   pnpm eval:mfe --json     # the same as JSON
//   pnpm eval:vue            # the Vue set (the same script with its own answer key)
//   pnpm eval:python-services # Python services kept in test/eval/python-services (no network)
// `--key <file>` picks the answer key; the Module Federation key is the default.

// The M1 go / no-go numbers; a key may set its own `thresholds`. "No more than a few false
// positives".
const DEFAULT_MIN_RECALL = 0.9;
const DEFAULT_MAX_FALSE_POSITIVES = 3;

const keyArg = (): string => {
  const at = process.argv.indexOf('--key');
  return at === -1 ? KEY_FILE : (process.argv[at + 1] ?? KEY_FILE);
};
const limits = (key: Key) => ({
  minRecall: key.thresholds?.minRecall ?? DEFAULT_MIN_RECALL,
  maxFalsePositives: key.thresholds?.maxFalsePositives ?? DEFAULT_MAX_FALSE_POSITIVES,
  known: new Set(key.thresholds?.knownFailingScenarios ?? []),
});

const siteId = (s: Site) => `${s.consumer}:${s.file}:${s.line}`;

function isImportLine(key: Key, s: Site): boolean {
  return (key.importLines[s.consumer]?.[s.file] ?? []).some(([a, b]) => s.line >= a && s.line <= b);
}

/** Criterion 1: share of the answer key's usages found, and usages found that it does not list. */
function scoreUsages(key: Key, main: readonly BrainVersionDoc[]) {
  const found = new Set<string>();
  for (const repo of linkRepos(main).repos) {
    for (const c of repo.consumes) {
      // Declared remotes are config, not uses; external links are not cross-repo.
      if (c.link !== 'linked' || c.reference.name === '*' || c.providerRepo === undefined) continue;
      for (const u of c.usages) {
        const s = { consumer: repo.repoId, file: u.location.path, line: u.location.line };
        if (!isImportLine(key, s)) found.add(`${siteId(s)}|${c.providerRepo}`);
      }
    }
  }
  const expected = new Set(key.usages.map((u) => `${siteId(u)}|${u.provider}`));
  const missed = key.usages.filter((u) => !found.has(`${siteId(u)}|${u.provider}`));
  const extra = [...found].filter((f) => !expected.has(f)).sort();
  return {
    expected: expected.size,
    found: expected.size - missed.length,
    recall: (expected.size - missed.length) / expected.size,
    missed: missed.map((u) => `${siteId(u)} ${u.module} ${u.export}`),
    falsePositives: extra,
  };
}

/** Criterion 2: every breaking scenario flags its consumers, and the safe ones flag nothing. */
function scoreScenario(
  key: Key,
  scenario: Key['scenarios'][number],
  main: readonly BrainVersionDoc[],
  head: BrainVersionDoc,
) {
  const base = main.find((v) => v.repoId === scenario.repo);
  if (base === undefined) throw new Error(`answer key names an unknown repo ${scenario.repo}`);
  const diff = diffContracts(base, head);
  if (!diff.comparable)
    return {
      ...scenario,
      pass: false,
      flagged: [],
      missed: [],
      extra: [],
      note: diff.mismatches.join('; '),
    };
  const index = new Map(
    assembleEntries(buildReverseIndex(main, new Date(0), repoClassifier(main)).docs).map((e) => [
      e.contractId,
      e.consumers,
    ]),
  );
  const report = assessImpact(diff.changes, (id) => index.get(id) ?? []);
  const flagged = new Map<string, { site: Site; verdict: string }>();
  for (const change of report.changes)
    for (const c of change.consumers)
      for (const u of c.usages) {
        const s = { consumer: c.repo, file: u.path, line: u.line };
        flagged.set(siteId(s), { site: s, verdict: u.verdict });
      }
  const expected = new Set(scenario.sites.map(siteId));
  const missed = [...expected].filter((s) => !flagged.has(s));
  // An import line the key does not list is neither required nor a false positive.
  const extra = [...flagged]
    .filter(([id, f]) => !expected.has(id) && !isImportLine(key, f.site))
    .map(([id]) => id)
    .sort();
  return {
    ...scenario,
    pass: missed.length === 0 && extra.length === 0,
    flagged: [...flagged]
      .filter(([id, f]) => expected.has(id) || !isImportLine(key, f.site))
      .map(([id, f]) => `${id} ${f.verdict}`)
      .sort(),
    missed,
    extra,
    note: '',
  };
}

/**
 * The name search's precision on this key: for each scenario, the places in other
 * repos that name what its change takes away, beyond what the scan already flagged, sorted into
 * those the key lists (found) and those it does not (extra). An import line counts as neither.
 */
async function nameSearchCheck(
  key: Key,
  main: readonly BrainVersionDoc[],
  scenarios: readonly ReturnType<typeof scoreScenario>[],
) {
  const classify = repoClassifier(main);
  let found = 0;
  let extra = 0;
  let recovered = 0;
  const extras: { scenario: string; name: string; site: string }[] = [];
  for (const s of scenarios) {
    const base = key.repos[s.repo];
    if (base === undefined) continue;
    const pin = pinOf(base);
    const headKey = s.patch === undefined ? (s.commit ?? pin) : `${pin}+${s.patch}`;
    const baseDir = scannedDirs.get(`${s.repo}\u0000${pin}`);
    const headDir = scannedDirs.get(`${s.repo}\u0000${headKey}`);
    const head = scannedNames.get(`${s.repo}\u0000${headKey}`);
    const baseDoc = main.find((v) => v.repoId === s.repo);
    if (
      baseDir === undefined ||
      headDir === undefined ||
      head === undefined ||
      baseDoc === undefined
    )
      continue;
    const [b, h] = [await openRepo(baseDir), await openRepo(headDir)];
    const removed = [];
    for (const file of [...b.files].sort()) {
      if (file.startsWith('.git/')) continue;
      const before = await b.read(file, 1024 * 1024);
      if (!before.ok) continue;
      const after = h.files.has(file) ? await h.read(file, 1024 * 1024) : undefined;
      if (after?.ok === true && after.text === before.text) continue;
      removed.push({
        path: file,
        lines:
          after?.ok === true
            ? removedBetween(before.text, after.text)
            : before.text.split('\n').map((text, i) => ({ text, line: i + 1 })),
      });
    }
    const taken = takenAwayNames({
      removed,
      head,
      contractNames: contractNamesOf(baseDoc.exposes),
      precise: preciseNamesOf(baseDoc.exposes),
      isTest: (p) => classify(s.repo, p) !== 'production',
    });
    const hits = await findReferences({
      taken,
      myRepo: s.repo,
      lookup: (tokens) =>
        Promise.resolve(
          main.flatMap((v) => {
            const idx = scannedNames.get(`${v.repoId}\u0000${v.commitSha}`);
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
      reported: new Set(),
      anchors: anchorNamesOf(s.repo, baseDoc.exposes),
    });
    const flagged = new Set(s.flagged.map((f) => f.slice(0, f.lastIndexOf(' '))));
    const expected = new Set(s.sites.map(siteId));
    const missed = new Set(s.missed);
    for (const hit of hits)
      for (const p of hit.places) {
        const site = { consumer: p.repo, file: p.path, line: p.line };
        const id = siteId(site);
        if (flagged.has(id) || isImportLine(key, site)) continue;
        if (expected.has(id)) {
          found += 1;
          if (missed.has(id)) recovered += 1;
        } else {
          extra += 1;
          extras.push({ scenario: s.name, name: hit.name, site: id });
        }
      }
  }
  return {
    found,
    extra,
    recovered,
    precision: found + extra === 0 ? 1 : found / (found + extra),
    extras,
  };
}

async function main(): Promise<number> {
  const keyFile = keyArg();
  const key = await readKey(keyFile);
  const { minRecall, maxFalsePositives, known } = limits(key);
  const pinned = new PinnedScans(key, path.dirname(keyFile));
  // The Python parser runs in a process of its own; it starts only when a repo has Python files.
  const toolchains = installToolchains({
    python: { python: process.env['PYTHON_BIN'] ?? 'python3' },
  });
  try {
    const main = await Promise.all(
      Object.entries(key.repos).map(([id, r]) => pinned.scanAt(id, pinOf(r))),
    );
    const usages = scoreUsages(key, main);
    const scenarios = [];
    for (const s of key.scenarios) {
      const base = key.repos[s.repo];
      if (base === undefined) throw new Error(`answer key names an unknown repo ${s.repo}`);
      const head =
        s.patch === undefined
          ? await pinned.scanAt(s.repo, s.commit ?? pinOf(base))
          : await pinned.scanPatched(s.repo, pinOf(base), s.patch);
      scenarios.push(scoreScenario(key, s, main, head));
    }

    const criteria = {
      usageRecall: usages.recall >= minRecall,
      falsePositives: usages.falsePositives.length <= maxFalsePositives,
      // A scenario the key lists as known to fail may fail; the others must pass.
      scenarios: scenarios.every((s) => s.pass || known.has(s.name)),
    };
    const report = {
      usages,
      scenarios,
      criteria,
      pass: Object.values(criteria).every(Boolean),
      // Informational: what the name search adds, judged against this key.
      ...(process.argv.includes('--name-search') && {
        nameSearch: await nameSearchCheck(key, main, scenarios),
      }),
    };
    if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else {
      print(report, key);
      if (report.nameSearch !== undefined)
        console.log(
          `\nName search: ${String(report.nameSearch.found)} places the key lists (${String(report.nameSearch.recovered)} of them missed by the scan), ${String(report.nameSearch.extra)} it does not; precision ${(report.nameSearch.precision * 100).toFixed(0)}%`,
        );
    }
    return report.pass ? 0 : 1;
  } finally {
    await pinned.dispose();
    await toolchains.close();
  }
}

function print(
  report: {
    usages: ReturnType<typeof scoreUsages>;
    scenarios: ReturnType<typeof scoreScenario>[];
    criteria: Record<string, boolean>;
    pass: boolean;
  },
  key: Key,
): void {
  const { usages } = report;
  const { minRecall, maxFalsePositives, known } = limits(key);
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  console.log(`Evaluation: ${key.title ?? 'Module Federation test set'}\n`);
  console.log(
    `1. Usage detection: ${usages.found} of ${usages.expected} found (${pct(usages.recall)}, needs ${pct(minRecall)}); ${usages.falsePositives.length} false positives (at most ${maxFalsePositives})`,
  );
  for (const m of usages.missed) console.log(`   missed  ${m}`);
  for (const f of usages.falsePositives) console.log(`   extra   ${f}`);
  console.log('\n2. Scenarios:');
  for (const s of report.scenarios) {
    const status = s.pass ? 'PASS' : known.has(s.name) ? 'KNOWN' : 'FAIL';
    console.log(
      `   ${status}  ${s.name} (expected ${s.expect}${s.sites.length > 0 ? `: ${s.sites.map(siteId).join(', ')}` : ''})`,
    );
    for (const f of s.flagged) console.log(`         flagged ${f}`);
    for (const m of s.missed) console.log(`         missed  ${m}`);
    for (const e of s.extra) console.log(`         extra   ${e}`);
    if (s.note !== '') console.log(`         ${s.note}`);
    if (s.pass && known.has(s.name))
      console.log('         now passes: remove it from knownFailingScenarios in the key');
  }
  // Half a point of slack, so rounding the level down when it was set does not ask for a raise.
  if (usages.recall > minRecall + 0.005 && key.thresholds !== undefined)
    console.log(`\nRecall is above the key's minRecall (${pct(minRecall)}): raise it.`);
  console.log(
    '\n3. Time and remaining work: a judgement for the go / no-go review, not measured here.',
  );
  console.log(
    `\nMeasured criteria: ${report.pass ? 'PASS' : 'FAIL'} ${JSON.stringify(report.criteria)}`,
  );
}

process.exitCode = await main();
