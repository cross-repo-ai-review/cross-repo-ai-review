import { performance } from 'node:perf_hooks';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { diffContracts } from '../src/brain/diff.js';
import { repoClassifier } from '../src/brain/file-classes.js';
import { BrainStore } from '../src/brain/store.js';
import { COLLECTIONS } from '../src/db/collections.js';
import { createMongoClient } from '../src/db/mongo.js';
import { memoryRepo } from '../src/extractors/core/memory-repo.js';
import { defaultRegistry } from '../src/extractors/core/packs.js';
import { runExtractors } from '../src/extractors/core/pipeline.js';
import { detectRepoStack } from '../src/extractors/detect/detect.js';
import { deterministicFindings } from '../src/review/deterministic.js';
import { renderSummary } from '../src/review/comments.js';
import { assessChanges } from '../src/services/impact.js';

// The load check of the release plan: a realistic org built from scratch,
// scanned by the real extractors, stored in a real MongoDB replica set, indexed, and then hit with
// the change the architecture calls its worst case (Bottlenecks, "Popular shared components"): a
// pull request on a design system that every repo uses. It reports what it costs and whether the
// mitigations hold. It needs no network and no model.
//   pnpm load-check [--consumers 300] [--files 30] [--uses 8] [--json]

const arg = (name: string, fallback: number): number => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : Number(process.argv[at + 1]);
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
};
const CONSUMERS = arg('consumers', 300);
const FILES = arg('files', 30);
const USES = arg('uses', 8);
const COMPONENTS = 40;
/** The components the pull request changes: the most used ones. */
const CHANGED = 5;
const MB = 1024 * 1024;

const timings: { step: string; ms: number }[] = [];
/** How long each repo took to store, in order: it must not grow with the number of repos. */
const saves: number[] = [];
async function timed<T>(step: string, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const result = await work();
  timings.push({ step, ms: Math.round(performance.now() - started) });
  return result;
}

const config = (federation: string) => `import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite';
export default defineConfig({ plugins: [federation(${federation})] });
`;
const manifest = (name: string) =>
  JSON.stringify({
    name,
    private: true,
    dependencies: { react: '19.1.0' },
    devDependencies: { '@module-federation/vite': '1.23.3', vite: '7.1.0' },
  });
const nameOf = (i: number) => `C${String(i)}`;

/** The design system: 40 components, each with an `onSort` prop. The pull request removes it from the first few. */
function designSystem(removeProp: boolean): Record<string, string> {
  const components = Array.from({ length: COMPONENTS }, (_, i) => {
    const props = removeProp && i < CHANGED ? 'label, size' : 'label, size, onSort';
    return `export function ${nameOf(i)}({ ${props} }) { return <button data-size={size}>{label}</button>; }`;
  });
  return {
    'package.json': manifest('ds'),
    'vite.config.js': config(`{ name: 'ds', exposes: { './ui': './src/ui.jsx' } }`),
    'src/ui.jsx': components.join('\n'),
  };
}

/** A consumer: `FILES` pages, each using several components, the popular ones most. */
function consumer(index: number): Record<string, string> {
  const files: Record<string, string> = {
    'package.json': manifest(`app-${String(index)}`),
    'vite.config.js': config(
      `{ name: 'app${String(index)}', remotes: { ds: { type: 'module', name: 'ds', entry: 'http://localhost/ds.js' } } }`,
    ),
  };
  for (let f = 0; f < FILES; f += 1) {
    const used = Array.from({ length: USES }, (_, u) => {
      // Skewed towards the first components, so the ones that change are the ones everyone uses.
      const pick =
        (index * 31 + f * 7 + u * 13) % 100 < 60 ? (f + u) % CHANGED : (f * 3 + u) % COMPONENTS;
      return { name: nameOf(pick), sort: (index + f + u) % 3 === 0 };
    });
    const imports = [...new Set(used.map((c) => c.name))].join(', ');
    const jsx = used
      .map((c) => `<${c.name} label="x" size="m"${c.sort ? ' onSort={sort}' : ''} />`)
      .join('\n      ');
    files[`src/pages/Page${String(f)}.jsx`] =
      `import { ${imports} } from 'ds/ui';\nexport function Page${String(f)}() {\n  const sort = () => {};\n  return (\n    <>\n      ${jsx}\n    </>\n  );\n}\n`;
  }
  return files;
}

async function scan(repoId: string, files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = defaultRegistry();
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  return { profile, result: await runExtractors({ repoId, repo, profile, registry }) };
}

async function main(): Promise<number> {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const client = createMongoClient(replSet.getUri());
  try {
    const db = client.db('load-check');
    const store = await BrainStore.open(db);

    // 1. Scan and store the org: one design system and CONSUMERS apps.
    const everything: [string, Record<string, string>][] = [
      ['ds', designSystem(false)],
      ...Array.from({ length: CONSUMERS }, (_, i): [string, Record<string, string>] => [
        `app-${String(i)}`,
        consumer(i),
      ]),
    ];
    let usageCount = 0;
    // Every use of the components the pull request changes, whether or not it passes the removed prop.
    let usesOfChanged = 0;
    const changedNames = new Set(Array.from({ length: CHANGED }, (_, i) => nameOf(i)));
    let slowest = { repo: '', ms: 0 };
    await timed('scan and store every repo', async () => {
      for (const [repoId, files] of everything) {
        await store.registerRepo({
          repoId,
          host: 'github',
          gitUrl: `https://github.com/acme/${repoId}.git`,
          trackedBranch: 'main',
        });
        const started = performance.now();
        const { profile, result } = await scan(repoId, files);
        const ms = performance.now() - started;
        if (ms > slowest.ms) slowest = { repo: repoId, ms };
        usageCount += result.consumes.reduce((n, c) => n + c.usages.length, 0);
        usesOfChanged += result.consumes
          .filter((c) => changedNames.has(c.reference.name))
          .reduce((n, c) => n + c.usages.length, 0);
        const saving = performance.now();
        await store.saveVersion({ repoId, commitSha: '1'.repeat(40), stack: profile, result });
        saves.push(performance.now() - saving);
        if (saves.length % 100 === 0)
          console.error(
            `  stored ${String(saves.length)} repos, the last 100 took ${String(Math.round(average(saves.slice(-100))))} ms each`,
          );
      }
    });
    const index = await timed('build the reverse index', () => store.requestIndexUpdate());

    // 2. How big did the stored documents get?
    const sizes = async (name: string) => {
      const [row] = await db
        .collection(name)
        .aggregate<{ docs: number; max: number; total: number }>([
          { $project: { size: { $bsonSize: '$$ROOT' } } },
          {
            $group: {
              _id: null,
              docs: { $sum: 1 },
              max: { $max: '$size' },
              total: { $sum: '$size' },
            },
          },
        ])
        .toArray();
      return { docs: row?.docs ?? 0, maxBytes: row?.max ?? 0, totalBytes: row?.total ?? 0 };
    };
    const stored = {
      reverseIndex: await sizes(COLLECTIONS.reverseIndex),
      brainEntries: await sizes(COLLECTIONS.brainEntries),
      brainVersions: await sizes(COLLECTIONS.brainVersions),
    };

    // 3. The pull request: the design system loses a prop its popular components have.
    const base = await store.getVersion('ds', 1);
    if (base === undefined) throw new Error('the design system was not stored');
    const head = await scan('ds', designSystem(true));
    const diff = diffContracts(base, {
      exposes: head.result.exposes,
      extractorVersions: head.result.extractorVersions,
      parserVersions: head.result.parserVersions,
    });
    if (!diff.comparable) throw new Error(`not comparable: ${diff.mismatches.join('; ')}`);
    const headers = await store.currentHeaders();
    const report = await timed('impact of the pull request', () =>
      assessChanges(store, 'ds', diff.changes, repoClassifier(headers)),
    );
    const found = deterministicFindings('ds', report);
    const hit = report.changes.flatMap((c) => c.consumers.flatMap((r) => r.usages));
    const summary = renderSummary({
      repo: 'ds',
      pr: 1,
      headSha: 'b'.repeat(40),
      verdict: report.verdict,
      mode: 'advisory',
      changes: diff.changes.map((c) => ({ name: c.name, change: c.change, severity: c.severity })),
      findings: found.findings,
      brainVersions: [{ repoId: 'ds', version: 1 }],
      repoReview: 'skipped',
    });

    const heap = Math.round(process.memoryUsage().heapUsed / MB);
    const out = {
      org: {
        repos: everything.length,
        consumers: CONSUMERS,
        filesPerConsumer: FILES,
        usesPerFile: USES,
      },
      usagesScanned: usageCount,
      slowestScan: { repo: slowest.repo, ms: Math.round(slowest.ms) },
      index: { ran: index.ran },
      stored,
      pullRequest: {
        changedContracts: diff.changes.length,
        usesOfChangedComponents: usesOfChanged,
        usagesHit: hit.length,
        consumerReposHit: new Set(report.changes.flatMap((c) => c.consumers.map((r) => r.repo)))
          .size,
        verdictCounts: report.counts,
        findings: found.findings.length,
        summaryChars: summary.length,
      },
      timings,
      storeMsPerRepo: {
        first50: Math.round(average(saves.slice(0, 50))),
        last50: Math.round(average(saves.slice(-50))),
      },
      heapMB: heap,
    };
    const checks = {
      noDocumentNearTheLimit: Math.max(...Object.values(stored).map((s) => s.maxBytes)) < 8 * MB,
      summaryWithinTheCommentLimit: summary.length <= 65_000,
      onlyUsesOfTheRemovedPropAreHit: hit.length > 0 && hit.length < usesOfChanged,
      findingsAreGroupedPerContract: found.findings.length <= diff.changes.length,
      prCheckUnderAMinute:
        (timings.find((t) => t.step === 'impact of the pull request')?.ms ?? 0) < 60_000,
    };
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ...out, checks }, null, 2));
    else print(out, checks);
    return Object.values(checks).every(Boolean) ? 0 : 1;
  } finally {
    await client.close();
    await replSet.stop();
  }
}

const average = (values: number[]): number =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

function print(out: Record<string, unknown>, checks: Record<string, boolean>): void {
  console.log(JSON.stringify(out, null, 2));
  console.log('\nChecks:');
  for (const [name, ok] of Object.entries(checks))
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
}

process.exitCode = await main();
