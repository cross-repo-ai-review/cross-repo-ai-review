import { execFileSync } from 'node:child_process';
import { BrainStore } from '../src/brain/store.js';
import { loadConfig } from '../src/config/env.js';
import { createMongoClient } from '../src/db/mongo.js';
import { createQueueConnection } from '../src/jobs/redis.js';
import { ScanJobs, type ScanType } from '../src/jobs/scan-jobs.js';
import { ScanQueue } from '../src/jobs/scan-queue.js';
import { GitHubAdapter } from '../src/hosts/github/adapter.js';
import { GitHosts } from '../src/hosts/registry.js';
import { createLogger } from '../src/lib/logger.js';
import { keyRingFrom } from '../src/secrets/crypto.js';
import { SecretStore } from '../src/secrets/store.js';
import { createRegistryService } from '../src/services/registry.js';

// Development helper for trying the scan queue; the admin API does this in M2 (hub API).
//   pnpm scan:enqueue register <repoId> <git-url> [branch]    # add a repo to the registry
//   pnpm scan:enqueue <repoId> [sha] [--type incremental] [--force]
// Without a sha, the head of the tracked branch is asked of the repo's git host (for GitHub, its
// API, as the App if one is stored).
// Run `pnpm worker` in another terminal to process the queue.

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => args[args.indexOf(name) + 1];
const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--type');

const config = loadConfig();
const logger = createLogger('warn');
const mongo = createMongoClient(config.mongodbUri);
const connection = createQueueConnection(config.redisUrl, logger);
try {
  const store = await BrainStore.open(mongo.db());
  const secrets = await SecretStore.open(mongo.db(), keyRingFrom(config.secrets));
  const hosts = new GitHosts([new GitHubAdapter({ secrets, apiUrl: config.github.apiUrl })]);
  if (positional[0] === 'register') {
    const [, repoId, gitUrl, branch = 'main'] = positional;
    if (repoId === undefined || gitUrl === undefined)
      throw new Error('usage: scan:enqueue register <repoId> <git-url> [branch]');
    const registry = createRegistryService(() => Promise.resolve(store), {
      policy: { allowedGitHosts: config.allowedGitHosts },
      hosts,
    });
    const repo = await registry.register({ repoId, gitUrl, trackedBranch: branch });
    console.log(`registered ${repo.repoId} (${repo.host}) tracking ${repo.trackedBranch}`);
  } else {
    const [repoId, given] = positional;
    if (repoId === undefined) throw new Error('usage: scan:enqueue <repoId> [sha] [--force]');
    const repo = await store.getRepo(repoId);
    if (repo === undefined) throw new Error(`${repoId} is not registered; use "register" first`);
    const adapter = hosts.get(repo.host);
    const sha =
      given ??
      (adapter === undefined
        ? (execFileSync(
            'git',
            ['ls-remote', '--exit-code', repo.gitUrl, `refs/heads/${repo.trackedBranch}`],
            { encoding: 'utf8' },
          ).split(/\s/)[0] ?? '')
        : await adapter.headOf(repo));
    const type: ScanType = value('--type') === 'incremental' ? 'incremental' : 'full';
    const queue = new ScanQueue({ connection, jobs: new ScanJobs(mongo.db()) });
    try {
      const { job, accepted } = await queue.enqueue(
        { repoId, sha, type },
        { force: flag('--force') },
      );
      console.log(
        `${accepted ? 'queued' : 'not queued again'}: ${repoId} ${sha.slice(0, 12)} (${type}), status ${job.status}`,
      );
    } finally {
      await queue.close();
    }
  }
} finally {
  await mongo.close();
  connection.disconnect();
}
