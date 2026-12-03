import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { BrainStore } from '../src/brain/store.js';
import { COLLECTIONS } from '../src/db/collections.js';
import { createMongoClient } from '../src/db/mongo.js';
import { cloneRepo } from '../src/git/clone.js';
import { GitHosts } from '../src/hosts/registry.js';
import type { GitHostAdapter } from '../src/hosts/types.js';
import { createQueueConnection } from '../src/jobs/redis.js';
import { ScanJobs } from '../src/jobs/scan-jobs.js';
import { ScanQueue } from '../src/jobs/scan-queue.js';
import { createScanWorker } from '../src/jobs/scan-worker.js';
import { createLogger } from '../src/lib/logger.js';
import { createScanService } from '../src/services/scan.js';

// The load check of the queue and the brain lock. Real Redis (a throwaway container) and a real MongoDB replica set, several
// worker processes running the real scan worker, real git repos cloned over file://, scanned by the
// real extractors. Every commit is asked for twice, from two callers at once, and one worker can be
// killed in the middle. Afterwards it checks what the architecture promises:
//   - each scan ran once and none is dead,
//   - each commit became at most one brain version, numbered 1..n per repo with no gap,
//   - no brain lock is left held, and the reverse index was built,
//   - the newest commit of every repo is its current version (push order: a late scan of an
//     older commit is superseded, not stored),
// and reports the throughput for the number of workers.
//   pnpm load-check:workers [--workers 3] [--repos 8] [--commits 5] [--files 1] [--kill] [--json]
// Needs Docker (for Redis) and git.

const arg = (name: string, fallback: number): number => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : Number(process.argv[at + 1]);
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const value = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
};
const REDIS_IMAGE =
  'redis:8-alpine@sha256:71885d8cc6e42f2bc0aa2eb853bfc4be200b5108a46ac50e117ae1df0531fb80';
const SCRIPT = new URL(import.meta.url).pathname;
const DB = 'load-check-workers';

/** The worker side: the real scan worker, cloning the repos at their file:// paths. */
async function child(): Promise<void> {
  const logger = createLogger('warn');
  const mongo = createMongoClient(value('mongo') ?? '');
  await mongo.connect();
  const db = mongo.db(DB);
  const store = BrainStore.open(db);
  const adapter: GitHostAdapter = {
    id: 'github',
    assertRepoUrl: () => undefined,
    // The repo is registered under a GitHub address; its commits are in a local repo of the same name.
    cloneAccess: (repo) =>
      Promise.resolve({ url: `file://${path.join(value('repos') ?? '', repo.repoId)}` }),
    headOf: () => Promise.resolve('0'.repeat(40)),
  };
  const worker = createScanWorker({
    connection: createQueueConnection(value('redis') ?? '', logger),
    jobs: new ScanJobs(db),
    scanner: createScanService(() => store, {
      policy: { allowedGitHosts: ['github.com'] },
      hosts: new GitHosts([adapter]),
      clone: (o) => cloneRepo({ ...o, policy: undefined, allowedProtocols: ['file'] }),
      requestedAt: async (key) => (await new ScanJobs(db).get(key))?.createdAt,
    }),
    logger,
    concurrency: 2,
    jobTimeoutMs: 120_000,
    // Short job locks, so a killed worker's job is picked up again in seconds, not half a minute.
    lockDurationMs: 5_000,
    stalledIntervalMs: 2_000,
  });
  const stop = async () => {
    await worker.close(5_000);
    await mongo.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  }).trim();
}

/** A repo with `commits` commits: a React package whose components change a little each time. */
async function makeRepo(root: string, name: string, commits: number, uses: boolean, files: number) {
  const dir = path.join(root, name);
  await mkdir(path.join(dir, 'src'), { recursive: true });
  git(root, 'init', '-q', '-b', 'main', name);
  git(dir, 'config', 'user.email', 'load@example.com');
  git(dir, 'config', 'user.name', 'Load check');
  const shas: string[] = [];
  for (let c = 0; c < commits; c += 1) {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: `@load/${name}`,
        version: `1.${String(c)}.0`,
        main: 'src/index.jsx',
        dependencies: { react: '19.1.0', ...(uses ? { '@load/ui': '^1.0.0' } : {}) },
      }),
    );
    const components = Array.from({ length: 6 }, (_, i) => {
      const props = ['label', ...(i < c ? [`extra${String(c)}`] : [])].join(', ');
      return `export function ${name.replace(/\W/g, '')}C${String(i)}({ ${props} }) { return <div>{label}</div>; }`;
    });
    const imports = uses
      ? `import { uiC0, uiC1 } from '@load/ui';\nexport const Page = () => <><uiC0 label="a" /><uiC1 label="b" /></>;\n`
      : '';
    await writeFile(path.join(dir, 'src/index.jsx'), `${imports}${components.join('\n')}\n`);
    // More files make each scan take longer, so a kill is more likely to land while a lock is held.
    for (let f = 1; f < files; f += 1)
      await writeFile(
        path.join(dir, `src/part${String(f)}.jsx`),
        `${components.join('\n').replaceAll('C', `P${String(f)}C`)}\n`,
      );
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `commit ${String(c)}`);
    shas.push(git(dir, 'rev-parse', 'HEAD'));
  }
  return shas;
}

async function main(): Promise<void> {
  const WORKERS = arg('workers', 3);
  const REPOS = arg('repos', 8);
  const COMMITS = arg('commits', 5);
  const FILES = arg('files', 1);
  const KILL = flag('kill');
  const JSON_OUT = flag('json');
  const say = (line: string) => {
    if (!JSON_OUT) console.log(line);
  };

  const root = await mkdtemp(path.join(tmpdir(), 'load-check-workers-'));
  const redis = execFileSync(
    'docker',
    ['run', '-d', '--rm', '-p', '127.0.0.1::6379', REDIS_IMAGE],
    {
      encoding: 'utf8',
    },
  ).trim();
  const children: ChildProcess[] = [];
  // What to close before Redis goes, so nothing reports a lost connection on the way out.
  const stops: (() => void)[] = [];
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  try {
    const port = execFileSync('docker', ['port', redis, '6379/tcp'], { encoding: 'utf8' })
      .trim()
      .split(':')
      .pop();
    const redisUrl = `redis://127.0.0.1:${port ?? ''}`;
    const mongoUri = replSet.getUri();

    say(`Making ${String(REPOS)} repos with ${String(COMMITS)} commits each…`);
    const names = ['ui', ...Array.from({ length: REPOS - 1 }, (_, i) => `app${String(i)}`)];
    const shas = new Map<string, string[]>();
    for (const name of names)
      shas.set(name, await makeRepo(root, name, COMMITS, name !== 'ui', FILES));

    const mongo = createMongoClient(mongoUri);
    await mongo.connect();
    const db = mongo.db(DB);
    const store = await BrainStore.open(db);
    for (const repoId of names)
      await store.registerRepo({
        repoId,
        host: 'github',
        gitUrl: `https://github.com/load/${repoId}.git`,
        trackedBranch: 'main',
      });

    const start = (id: number) => {
      const c = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          SCRIPT,
          '--child',
          '--mongo',
          mongoUri,
          '--redis',
          redisUrl,
          '--repos',
          root,
          '--id',
          String(id),
        ],
        { stdio: ['ignore', 'inherit', 'inherit'] },
      );
      children.push(c);
      return c;
    };
    for (let i = 0; i < WORKERS; i += 1) start(i);

    const logger = createLogger('warn');
    const connection = createQueueConnection(redisUrl, logger);
    stops.push(() => {
      connection.disconnect();
    });
    const queue = new ScanQueue({ connection, jobs: new ScanJobs(db) });
    const started = performance.now();
    // Commits in the order they were pushed, each asked for twice at once (a webhook and a poll).
    const keys = names.flatMap((repoId) =>
      (shas.get(repoId) ?? []).map((sha) => ({ repoId, sha, type: 'full' as const })),
    );
    for (let c = 0; c < COMMITS; c += 1)
      await Promise.all(
        names.flatMap((repoId) => {
          const sha = shas.get(repoId)?.[c] ?? '';
          const key = { repoId, sha, type: 'full' as const };
          return [queue.enqueue(key), queue.enqueue(key)];
        }),
      );
    say(`Queued ${String(keys.length)} scans (each twice) for ${String(WORKERS)} workers.`);

    const jobs = db.collection(COLLECTIONS.scanJobs);
    let killedAt: number | undefined;
    for (;;) {
      const done = await jobs.countDocuments({ status: { $in: ['succeeded', 'dead'] } });
      if (KILL && killedAt === undefined && done >= keys.length / 3) {
        const victim = children[0];
        victim?.kill('SIGKILL');
        killedAt = performance.now();
        say(`Killed a worker after ${String(done)} scans; starting another.`);
        start(WORKERS);
      }
      if (done >= keys.length) break;
      if (performance.now() - started > 20 * 60_000)
        throw new Error('the scans did not finish in 20 minutes');
      await new Promise((r) => setTimeout(r, 500));
    }
    const ms = performance.now() - started;

    // What the architecture promises.
    const docs = await jobs.find({}).toArray();
    const dead = docs.filter((d) => d['status'] === 'dead');
    const retried = docs.filter((d) => Number(d['attempts'] ?? 1) > 1).length;
    const versions = await db
      .collection(COLLECTIONS.brainVersions)
      .find({}, { projection: { repoId: 1, version: 1, commitSha: 1 } })
      .toArray();
    const problems: string[] = [];
    let superseded = 0;
    if (docs.length !== keys.length)
      problems.push(`${String(docs.length)} scan records for ${String(keys.length)} commits`);
    if (dead.length > 0) problems.push(`${String(dead.length)} scans are dead`);
    for (const repoId of names) {
      const mine = versions.filter((v) => v['repoId'] === repoId);
      const numbers = mine.map((v) => Number(v['version'])).sort((a, b) => a - b);
      const commits = new Set(mine.map((v) => String(v['commitSha'])));
      if (numbers.some((n, i) => n !== i + 1))
        problems.push(`${repoId}: versions ${numbers.join(',')}`);
      if (commits.size !== mine.length) problems.push(`${repoId}: a commit stored twice`);
      // A commit whose scan finished after a newer one is superseded and not stored: fewer is fine.
      if (mine.length > COMMITS)
        problems.push(`${repoId}: ${String(mine.length)} versions for ${String(COMMITS)} commits`);
      superseded += COMMITS - mine.length;
    }
    const held = await db
      .collection(COLLECTIONS.brains)
      .countDocuments({ lockOwner: { $ne: null } });
    if (held > 0) problems.push(`${String(held)} brain locks still held`);
    const indexed = await db.collection(COLLECTIONS.reverseIndex).countDocuments();
    if (indexed === 0) problems.push('the reverse index is empty');
    // Whether the newest commit is the current version (scans may finish out of order).
    const brains = await db.collection(COLLECTIONS.brains).find({}).toArray();
    const behind = names.filter((repoId) => {
      const brain = brains.find((b) => b['repoId'] === repoId);
      const current = versions.find(
        (v) => v['repoId'] === repoId && v['version'] === brain?.['currentVersion'],
      );
      return current?.['commitSha'] !== shas.get(repoId)?.at(-1);
    });

    if (behind.length > 0)
      problems.push(`the current version is not the newest commit in ${behind.join(', ')}`);
    const report = {
      workers: WORKERS,
      repos: REPOS,
      commits: COMMITS,
      scans: keys.length,
      killed: KILL,
      seconds: Math.round(ms / 100) / 10,
      scansPerMinute: Math.round((keys.length / ms) * 60_000 * 10) / 10,
      ...(killedAt === undefined
        ? {}
        : { secondsAfterKill: Math.round((performance.now() - killedAt) / 100) / 10 }),
      retried,
      superseded,
      currentNotNewest: behind,
      problems,
    };
    if (JSON_OUT) console.log(JSON.stringify(report));
    else {
      say(
        `Done: ${String(keys.length)} scans in ${String(report.seconds)} s, ${String(report.scansPerMinute)} scans a minute.`,
      );
      say(
        `Retried: ${String(retried)}. Current version not the newest commit: ${behind.length === 0 ? 'none' : behind.join(', ')}.`,
      );
      say(problems.length === 0 ? 'Every promise held.' : `PROBLEMS:\n- ${problems.join('\n- ')}`);
    }
    await mongo.close();
    process.exitCode = problems.length === 0 ? 0 : 1;
  } finally {
    for (const stop of stops) stop();
    for (const c of children) c.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1_000));
    for (const c of children) c.kill('SIGKILL');
    execFileSync('docker', ['rm', '-f', redis], { stdio: 'ignore' });
    await replSet.stop();
    await rm(root, { recursive: true, force: true });
    // The queue connection keeps the event loop alive.
    setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref();
  }
}

if (flag('child')) await child();
else await main();
