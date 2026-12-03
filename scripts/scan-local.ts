import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { LOCAL_HOST } from '../src/brain/documents.js';
import { BrainStore } from '../src/brain/store.js';
import { loadConfig } from '../src/config/env.js';
import { createMongoClient } from '../src/db/mongo.js';
import { installToolchains } from '../src/extractors/toolchains/index.js';
import { scanDirectory } from '../src/services/scan.js';
import { cloneRepo } from '../src/git/clone.js';
import { looksLikeGitUrl, parseGitUrl, splitRef } from '../src/git/url.js';

// Development helper until the scan queue lands: scans local checkouts, or repositories cloned
// from a URL (shallow, into a temp directory that is deleted afterwards), into the configured
// MongoDB and rebuilds the reverse index, so `/api/v1/consumers` has data.
//   pnpm scan:local ../host ../cart ../catalog ../account
//   pnpm scan:local https://github.com/fisrtstep/host.git
//   pnpm scan:local 'https://github.com/fisrtstep/host.git#scenario/host-additive-safe'
// With --no-index the reverse index is left as it was, so the new versions act as a proposed
// change: `/api/v1/repos/<repo>/impact` then compares them with what the index was built from.
//   pnpm scan:local --no-index ../host

function git(dir: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  } catch {
    return undefined; // Not a git checkout; the scan still runs.
  }
}

const args = process.argv.slice(2);
const rebuildIndex = !args.includes('--no-index');
const paths = args.filter((a) => a !== '--no-index');
if (paths.length === 0) {
  console.error('usage: pnpm scan:local [--no-index] <repo-path-or-url[#ref]>...');
  process.exit(2);
}

interface Source {
  dir: string;
  repoId: string;
  gitUrl: string;
  branch: string;
  sha: string;
  dispose?: () => Promise<void>;
}

/** A local path is scanned in place; a URL (with an optional `#branch-or-commit`) is cloned. */
async function open(input: string): Promise<Source> {
  if (!looksLikeGitUrl(input)) {
    const dir = resolve(input);
    return {
      dir,
      repoId: basename(dir).toLowerCase(),
      gitUrl: dir,
      branch: git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'local',
      sha: git(dir, ['rev-parse', 'HEAD']) ?? 'local',
    };
  }
  const { url, ref } = splitRef(input);
  const checkout = await cloneRepo({ url, ...(ref === undefined ? {} : { ref }) });
  return {
    dir: checkout.dir,
    repoId: parseGitUrl(url).name.toLowerCase(),
    gitUrl: url,
    branch: checkout.branch ?? ref ?? 'HEAD',
    sha: checkout.sha,
    dispose: checkout.dispose,
  };
}

const config = loadConfig();
const toolchains = installToolchains({ python: { python: config.pythonBin } });
const client = createMongoClient(config.mongodbUri);
try {
  const store = await BrainStore.open(client.db());
  for (const input of paths) {
    const source = await open(input);
    try {
      const { repoId } = source;
      const { profile, result } = await scanDirectory(repoId, source.dir);
      await store.registerRepo({
        repoId,
        host: LOCAL_HOST,
        gitUrl: source.gitUrl,
        trackedBranch: source.branch,
      });
      // With --no-index the scan is only a proposed change: stored, but not made current.
      const saved = await store.saveVersion(
        { repoId, commitSha: source.sha, stack: profile, result },
        { makeCurrent: rebuildIndex },
      );
      console.log(
        `${repoId}: version ${saved.version}${saved.created ? '' : ' (unchanged)'}, ${result.exposes.length} exposed, ${result.consumes.length} consumed, ${result.problems.length} problems`,
      );
    } finally {
      await source.dispose?.();
    }
  }
  if (rebuildIndex) {
    const update = await store.requestIndexUpdate();
    if (!update.ran) {
      console.log('another updater is running the reverse index; it will include these scans');
    } else {
      const { upserted, deleted, unchanged } = update.written;
      console.log(
        `reverse index: ${String(upserted)} written, ${String(deleted)} removed, ${String(unchanged)} unchanged`,
      );
      // The link report of each repo that changed: what Setup shows after a repo is added.
      const names = (list: readonly string[]) => (list.length === 0 ? 'none' : list.join(', '));
      for (const r of update.reports) {
        console.log(
          `  ${r.repoId}: uses ${names(r.uses)}; used by ${names(r.usedBy)}; ` +
            `${String(r.references.linked)} linked, ${String(r.references.missing)} missing, ${String(r.references.external)} external` +
            (r.unresolvedRemotes.length === 0
              ? ''
              : `; remotes not tracked: ${names(r.unresolvedRemotes)}`),
        );
      }
    }
  } else {
    console.log('reverse index left unchanged (--no-index)');
  }
} finally {
  await toolchains.close();
  await client.close();
}
