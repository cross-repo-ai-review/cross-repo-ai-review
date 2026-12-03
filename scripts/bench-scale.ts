import { performance } from 'node:perf_hooks';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { linkRepos } from '../src/brain/linker.js';
import { repoClassifier } from '../src/brain/file-classes.js';
import { buildReverseIndex } from '../src/brain/reverse-index.js';
import { BrainStore, type SaveVersionInput } from '../src/brain/store.js';
import { createMongoClient } from '../src/db/mongo.js';
import { cloneRepo } from '../src/git/clone.js';
import { createConsumersService } from '../src/services/consumers.js';
import { scanDir } from './lib/mfe-set.js';

// How the hub's work grows with the number of tracked repos. One real repo, pinned, is scanned once
// and stands for every tracked repo under a different id, so the sizes are real and the links
// between copies are whatever the linker finds. Needs network access (one clone) and downloads a
// MongoDB binary on first use.
//   pnpm bench:scale                  # 10, 50, 100 and 200 repos
//   pnpm bench:scale --repos 20,400   # other sizes
const BASE = {
  url: 'https://github.com/vuejs/core.git',
  ref: 'f64bfa57e0acba8150325abe598fe4e287e17692',
};

const sizes = (() => {
  const at = process.argv.indexOf('--repos');
  const list = at === -1 ? '10,50,100,200' : (process.argv[at + 1] ?? '');
  return list
    .split(',')
    .map((n) => Number.parseInt(n, 10))
    .filter((n) => n > 0);
})();

const ms = async <T>(run: () => Promise<T> | T): Promise<[T, number]> => {
  const start = performance.now();
  const value = await run();
  return [value, Math.round(performance.now() - start)];
};

async function main(): Promise<void> {
  const checkout = await cloneRepo(BASE);
  const base = await scanDir('base', checkout.dir, checkout.sha);
  await checkout.dispose();
  const bytes = JSON.stringify({ e: base.exposes, c: base.consumes, p: base.problems }).length;
  console.log(
    `base repo: vuejs/core @ ${BASE.ref.slice(0, 10)}: ${base.exposes.length} exposes, ${base.consumes.length} consumes, ${(bytes / 1024).toFixed(0)} KB\n`,
  );
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  try {
    const rows: Record<string, string | number>[] = [];
    for (const n of sizes) {
      const client = createMongoClient(replSet.getUri());
      const db = client.db(`bench-${n}`);
      const store = await BrainStore.open(db);
      const input = (i: number, extra = false): SaveVersionInput => {
        const repoId = `r${String(i).padStart(4, '0')}`;
        return {
          repoId,
          commitSha: extra ? 'b'.repeat(40) : 'a'.repeat(40),
          stack: base.stack,
          result: {
            // A contract id starts with its repo id.
            exposes: base.exposes.map((e) => ({
              ...e,
              contractId: e.contractId.replace(/^[^:]+/, repoId),
            })),
            consumes: base.consumes,
            problems: base.problems,
            extractorVersions: base.extractorVersions,
            parserVersions: base.parserVersions,
            ...(extra ? { fileClasses: { production: 1, test: 0, story: 0, e2e: 0 } } : {}),
          },
        };
      };
      const [, tSave] = await ms(async () => {
        for (let i = 0; i < n; i += 1) {
          const repoId = `r${String(i).padStart(4, '0')}`;
          await store.registerRepo({
            repoId,
            host: 'local',
            gitUrl: `/repos/${repoId}`,
            trackedBranch: 'main',
          });
          await store.saveVersion(input(i));
        }
      });
      const [, tFirst] = await ms(() => store.requestIndexUpdate({ force: true }));
      const [versions, tLoad] = await ms(() => store.currentVersions());
      const [, tLink] = await ms(() => linkRepos(versions));
      const [build, tBuild] = await ms(() =>
        buildReverseIndex(versions, new Date(), repoClassifier(versions)),
      );
      // One repo changes: save its new version and update the index, which relinks everything.
      await store.saveVersion(input(0, true));
      const [, tOne] = await ms(() => store.requestIndexUpdate());
      // A person asks who uses a contract, by name (resolves the reference) and by id.
      const consumers = createConsumersService(() => Promise.resolve(store));
      const target = build.docs[0];
      const exposed = (
        await store.currentSections(['exposes'], ['r0000'])
      )[0]?.content.exposes.find((e) => e.kind === 'package');
      const [, tById] = await ms(() =>
        target === undefined
          ? Promise.resolve()
          : consumers.find({ contractId: target.contractId, limit: 50 }).then(() => undefined),
      );
      const [, tByName] = await ms(() =>
        exposed === undefined
          ? Promise.resolve()
          : consumers.find({ specifier: exposed.name, limit: 50 }).then(
              () => undefined,
              () => undefined,
            ),
      );
      const [, tSections] = await ms(() => store.currentSections(['exposes']));
      rows.push({
        repos: n,
        buckets: build.docs.length,
        'save all (s)': Math.round(tSave / 1000),
        'full index pass (ms)': tFirst,
        '  load all brains': tLoad,
        '  link': tLink,
        '  build buckets': tBuild,
        'pass after 1 change (ms)': tOne,
        'who uses, by id (ms)': tById,
        'who uses, by name (ms)': tByName,
        '  read all exposes': tSections,
      });
      await client.close();
    }
    console.table(rows);
  } finally {
    await replSet.stop();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
