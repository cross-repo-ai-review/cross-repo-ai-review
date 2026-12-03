import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { Db } from 'mongodb';
import { reverseIndexDocSchema, type BrainVersionDoc } from '../src/brain/documents.js';
import { canonicalJson } from '../src/lib/hash.js';
import { repoClassifier } from '../src/brain/file-classes.js';
import { buildReverseIndex } from '../src/brain/reverse-index.js';
import { BrainStore, type SaveVersionInput } from '../src/brain/store.js';
import { COLLECTIONS } from '../src/db/collections.js';
import { createMongoClient } from '../src/db/mongo.js';
import { PinnedScans, pinOf, readKey } from './lib/mfe-set.js';

// M2 exit criterion: the real Module Federation test
// set, onboarded in every order and with workers racing, must always end with the same links
// and the same reverse index, and adding a repo must never give another repo a new brain
// version. Clones the repos at the commits the answer key pins, so it needs network access and
// is not part of `pnpm test` (test/brain/onboarding.test.ts is the same check on fixtures).
//   pnpm eval:onboarding            # report; exits 1 if any path differs
//   pnpm eval:onboarding --json     # the same as JSON

const RACING_RUNS = 6;
const EPOCH = new Date(0);

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

const asInput = (v: BrainVersionDoc): SaveVersionInput => ({
  repoId: v.repoId,
  commitSha: v.commitSha,
  stack: v.stack,
  result: {
    exposes: v.exposes,
    consumes: v.consumes,
    problems: v.problems,
    extractorVersions: v.extractorVersions,
    parserVersions: v.parserVersions,
    ...(v.fileClasses === undefined ? {} : { fileClasses: v.fileClasses }),
    ...(v.scanCoverage === undefined ? {} : { scanCoverage: v.scanCoverage }),
  },
});

/** Entries as stored, without their write time, as plain JSON so they can be compared. */
async function content(db: Db): Promise<unknown[]> {
  const docs = await db
    .collection(COLLECTIONS.reverseIndex)
    .find()
    .sort({ contractId: 1, consumerRepo: 1 })
    .toArray();
  return docs.map((d) => withoutTime(reverseIndexDocSchema.parse(d)));
}

function withoutTime(doc: object): unknown {
  const copy: Record<string, unknown> = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  delete copy.builtAt;
  return copy;
}

interface Run {
  path: string;
  ok: boolean;
  problems: string[];
}

async function main(): Promise<number> {
  const key = await readKey();
  const pinned = new PinnedScans(key);
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const client = createMongoClient(replSet.getUri());
  try {
    const scans = await Promise.all(
      Object.entries(key.repos).map(([id, r]) => pinned.scanAt(id, pinOf(r))),
    );
    const inputs = new Map(scans.map((v) => [v.repoId, asInput(v)]));
    const repos = [...inputs.keys()].sort();
    const baseline = buildReverseIndex(scans, EPOCH, repoClassifier(scans));
    const expected = baseline.docs.map(withoutTime);

    let worlds = 0;
    const world = async () => {
      worlds += 1;
      const db = client.db(`onboarding-${String(worlds)}`);
      return { db, store: await BrainStore.open(db) };
    };
    const onboard = async (store: BrainStore, repo: string, jitterMs = 0) => {
      const input = inputs.get(repo);
      if (input === undefined) throw new Error(`no scan for ${repo}`);
      await store.saveVersion(input);
      if (jitterMs > 0) await new Promise((resolve) => setTimeout(resolve, jitterMs));
      await store.requestIndexUpdate();
    };
    /** What must hold once every repo is tracked, whatever path got there. */
    const check = async (path: string, db: Db, store: BrainStore): Promise<Run> => {
      const problems: string[] = [];
      const versions = await store.currentVersions();
      if (versions.some((v) => v.version !== 1)) problems.push('a repo got a second brain version');
      const got = await content(db);
      // Compared by value: a freshly built document and a stored one can list the same keys in
      // a different order.
      if (canonicalJson(got) !== canonicalJson(expected))
        problems.push(
          `the index differs from a full rebuild (${String(got.length)} entries, expected ${String(expected.length)})`,
        );
      const built = await store.indexBuiltFrom();
      if (JSON.stringify(built) !== JSON.stringify(Object.fromEntries(repos.map((r) => [r, 1]))))
        problems.push('the index is not marked as built from every repo');
      const state = await store.indexState();
      if (state?.requested !== state?.served || state?.lockOwner !== null)
        problems.push('the updater left work pending or its lock held');
      return { path, ok: problems.length === 0, problems };
    };

    const runs: Run[] = [];
    for (const order of permutations(repos)) {
      const { db, store } = await world();
      for (const repo of order) await onboard(store, repo);
      runs.push(await check(order.join(' → '), db, store));
    }
    // Repos finishing together: the first two in turn, then the rest racing; and all at once.
    for (let rep = 0; rep < RACING_RUNS; rep += 1) {
      const { db, store } = await world();
      const [first, second, ...rest] = repos;
      for (const repo of [first, second]) if (repo !== undefined) await onboard(store, repo);
      await Promise.all(rest.map((repo, i) => onboard(store, repo, (rep + i * 2) % 4)));
      runs.push(
        await check(
          `${String(first)}, ${String(second)}, then ${rest.join(' + ')} racing (run ${String(rep + 1)})`,
          db,
          store,
        ),
      );
    }
    for (let rep = 0; rep < RACING_RUNS; rep += 1) {
      const { db, store } = await world();
      await Promise.all(repos.map((repo, i) => onboard(store, repo, (rep + i * 2) % 5)));
      runs.push(await check(`all at once (run ${String(rep + 1)})`, db, store));
    }

    const failed = runs.filter((r) => !r.ok);
    const report = {
      repos,
      runs: runs.length,
      entries: expected.length,
      links: baseline.counts,
      failed,
      pass: failed.length === 0,
    };
    if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else print(report);
    return report.pass ? 0 : 1;
  } finally {
    await client.close();
    await replSet.stop();
    await pinned.dispose();
  }
}

function print(report: {
  repos: string[];
  runs: number;
  entries: number;
  links: Record<string, number>;
  failed: Run[];
  pass: boolean;
}): void {
  console.log(`M2 onboarding order: the Module Federation test set (${report.repos.join(', ')})\n`);
  console.log(
    `${String(report.runs - report.failed.length)} of ${String(report.runs)} paths ended with the identical index ` +
      `(${String(report.entries)} entries; links ${JSON.stringify(report.links)})` +
      (report.failed.some((r) => r.problems.some((p) => p.includes('second brain version')))
        ? '.'
        : '; no repo got a second brain version.'),
  );
  for (const run of report.failed) {
    console.log(`\n  FAIL  ${run.path}`);
    for (const p of run.problems) console.log(`        ${p}`);
  }
  console.log(`\nOnboarding order: ${report.pass ? 'PASS' : 'FAIL'}`);
}

process.exitCode = await main();
