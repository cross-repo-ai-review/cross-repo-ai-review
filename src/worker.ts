import { installToolchains } from './extractors/toolchains/index.js';
import { rollUp } from './analytics/rollup.js';
import { pino } from 'pino';
import { openOnFirstUse } from './brain/store.js';
import { loadConfig, type Config } from './config/env.js';
import { createMongoClient } from './db/mongo.js';
import { createQueueConnection } from './jobs/redis.js';
import { ScanJobs } from './jobs/scan-jobs.js';
import { ScanQueue } from './jobs/scan-queue.js';
import { createScanWorker } from './jobs/scan-worker.js';
import { ConfigError } from './lib/errors.js';
import { GitHubAdapter } from './hosts/github/adapter.js';
import { GitHosts } from './hosts/registry.js';
import { createLogger } from './lib/logger.js';
import { loadEffectiveConfig } from './settings/apply.js';
import { createLiveConfig } from './settings/live.js';
import { applyLiveSettings } from './settings/live-workers.js';
import { PlatformSettingsStore } from './settings/store.js';
import { pollOnce, type PollReport } from './maintenance/poller.js';
import { reconcile } from './maintenance/reconcile.js';
import { applyRetention } from './maintenance/retention.js';
import { startMaintenance } from './maintenance/schedule.js';
import { keyRingFrom } from './secrets/crypto.js';
import { SecretStore } from './secrets/store.js';
import { isolatedScanTree } from './services/isolated-scan.js';
import { ProviderSettings } from './providers/settings.js';
import { createRoleRunner } from './review/agent/runner.js';
import { createReviewExecutor } from './review/executor.js';
import { Findings } from './review/findings-store.js';
import { createPrDiffService } from './review/pr-diff.js';
import { createReviewWorker } from './review/worker.js';
import { NoticeChannels } from './notices/channels.js';
import { createNoticeSender } from './notices/notify.js';
import { pullRequestUrl } from './notices/pr-url.js';
import { createWaitingCheck } from './review/waiting-check.js';
import { ReviewQueue } from './review/queue.js';
import { RepoSlots } from './review/repo-slots.js';
import { Slots } from './jobs/slots.js';
import { requeuer, rerunAfterScan } from './review/rerun.js';
import { gateOf } from './repo-config/gate.js';
import { loadBlocks } from './review/recommended-prompts/library.js';
import { createRecommendedPrompts } from './review/recommended-prompts/service.js';
import { inlineCommentsOf } from './repo-config/inline-comments.js';
import { RepoConfigStore } from './repo-config/store.js';
import { refreshRepoFile } from './repo-config/refresh.js';
import { ReviewRuns } from './review/runs.js';
import { AuditLog } from './audit/audit-log.js';
import { createOverrideProcessor } from './review/override.js';
import { createOverrideWorker } from './review/override-queue.js';
import { endTimedOutChecks } from './review/timeout.js';
import { createScanService } from './services/scan.js';
import { startHeartbeat, type BeatInfo } from './system/heartbeat.js';

/** Time the running scans get to finish after a stop signal, before they are told to stop. */
const GRACE_MS = 25_000;
const SHUTDOWN_TIMEOUT_MS = 40_000;

function loadConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      pino().fatal({ issues: err.issues }, 'invalid configuration, refusing to start');
      process.exit(1);
    }
    throw err;
  }
}

/**
 * The scan worker: a process of its own, so scanning (which clones and parses untrusted code)
 * never shares memory or time with the API, and workers scale by running more of them.
 */
async function main(): Promise<void> {
  // The deployment's config, with an admin's custom settings put over it once the
  // database can be read. `config` is what this worker runs with.
  const base = loadConfigOrExit();
  const logger = createLogger(base.logLevel);
  const mongo = createMongoClient(base.mongodbUri);
  const connection = createQueueConnection(base.redisUrl, logger);
  const settingsStore = new PlatformSettingsStore(mongo.db());
  const config = await loadEffectiveConfig(base, settingsStore, logger);
  // The settings that apply at once are read again every few seconds: `live` has
  // them as they are now, `config` is what the process started with and holds the rest.
  const live = createLiveConfig({ base, startup: config, store: settingsStore, logger });

  // The parsers that run in a process of their own (Python), before the first scan can ask for one.
  const toolchains = installToolchains({ python: { python: config.pythonBin } });

  const store = openOnFirstUse(mongo.db());
  // Opening applies the migrations, so the indexes exist before the first job.
  await store();
  const secrets = await SecretStore.open(mongo.db(), keyRingFrom(config.secrets));
  const hosts = new GitHosts([new GitHubAdapter({ secrets, apiUrl: config.github.apiUrl })]);
  const reviewRuns = new ReviewRuns(mongo.db());
  const repoConfigs = new RepoConfigStore(mongo.db());
  const reviewQueue = new ReviewQueue({ connection });
  // Another PR's finished review that is out of date goes back onto the queue, once per change.
  const requeue = requeuer(reviewRuns, reviewQueue);
  const scanWorker = createScanWorker({
    connection,
    jobs: new ScanJobs(mongo.db()),
    scanner: createScanService(store, {
      policy: { allowedGitHosts: config.allowedGitHosts },
      hosts,
      scanTree: isolatedScanTree({ memoryMb: () => live.current().scan.extractMemoryMb }),
      // Push order: when each commit's scan was first asked for.
      requestedAt: async (key) => (await new ScanJobs(mongo.db()).get(key))?.createdAt,
    }),
    logger,
    concurrency: config.scan.concurrency,
    jobTimeoutMs: () => live.current().scan.jobTimeoutMs,
    // A new version of a tracked branch can make the reviews of open PRs out of date.
    onScanned: async ({ key, version }) => {
      // The repo file is read from the tracked branch after each scan. It never fails the job.
      await refreshRepoFile({ store, configs: repoConfigs, hosts, logger }, key.repoId);
      await rerunAfterScan({
        store: await store(),
        runs: reviewRuns,
        requeue,
        repoId: key.repoId,
        version,
        log: logger,
      });
    },
  });
  logger.info({ concurrency: config.scan.concurrency }, 'scan worker started');

  const reviewWorker = createReviewWorker({
    connection,
    runs: reviewRuns,
    // One repo's reviews take at most their share of the slots, across every worker.
    perRepo: {
      limit: () => live.current().review.concurrencyPerRepo,
      slots: new RepoSlots(connection),
    },
    requeue: async (key) => {
      await requeue(key);
    },
    onWaiting: createWaitingCheck({ store: await store(), hosts, logger }),
    store: await store(),
    scanJobs: new ScanJobs(mongo.db()),
    executor: createReviewExecutor({
      maxTokensPerRun: () => live.current().review.limits.maxTokensPerRun,
      consumerReview: () => live.current().review.consumerReview,
      recommendedPrompts: createRecommendedPrompts(await loadBlocks()),
      recommendPrompts: () => live.current().review.recommendPrompts === 'enabled',
      hubUrl: config.publicUrl,
      gateOf: async (repoId) => gateOf(await repoConfigs.get(repoId), live.current().review.gate),
      inlineComments: async (repoId) =>
        inlineCommentsOf(await repoConfigs.get(repoId), live.current().review.inlineComments),
      overrideOf: async (key) => {
        const found = (await reviewRuns.get(key))?.override;
        return found === undefined
          ? undefined
          : {
              by: found.by,
              label: found.label,
              allowed: found.allowed,
              ...(found.permission !== undefined && { permission: found.permission }),
              ...(found.reason !== undefined && { reason: found.reason }),
            };
      },
      notify: createNoticeSender({
        db: mongo.db(),
        channels: new NoticeChannels(mongo.db(), secrets),
        prUrlOf: async (repoId, pr) => {
          const repo = await (await store()).getRepo(repoId);
          return repo === undefined ? undefined : pullRequestUrl(repo.gitUrl, pr);
        },
        logger,
      }),
      agent: createRoleRunner({
        settings: await ProviderSettings.open(mongo.db(), secrets),
        allowedModels: () => live.current().review.limits.allowedModels,
        blockedPaths: () => live.current().review.limits.blockedPaths,
        // Each provider's `maxConcurrency`, across every worker.
        callSlots: new Slots(connection, 'provider-calls'),
      }),
      store: await store(),
      hosts,
      findings: new Findings(mongo.db()),
      logger,
      policy: { allowedGitHosts: config.allowedGitHosts },
      peers: (exclude) => reviewRuns.peers(exclude),
      prDiff: createPrDiffService(store, {
        policy: { allowedGitHosts: config.allowedGitHosts },
        hosts,
        scanTree: isolatedScanTree({ memoryMb: () => live.current().scan.extractMemoryMb }),
        typeChecks: {
          settings: () => {
            const t = live.current().review.typeChecks;
            return {
              enabled: t.enabled,
              excludeRepos: t.excludeRepos,
              maxConsumers: t.maxConsumers,
              totalMs: t.totalMs,
              limits: { timeoutMs: t.timeoutMs, memoryMb: t.memoryMb },
              ...(t.mypyPath !== '' && {
                mypy: { python: config.pythonBin, mypyPath: t.mypyPath },
              }),
            };
          },
        },
      }),
    }),
    logger,
    concurrency: config.review.concurrency,
    baseWaitMs: () => live.current().review.baseWaitMs,
    jobTimeoutMs: () => live.current().review.jobTimeoutMs,
  });
  logger.info({ concurrency: config.review.concurrency }, 'review worker started');

  // The same queue the webhook uses, so a poll and a push for one commit are one scan.
  const queue = new ScanQueue({ connection, jobs: new ScanJobs(mongo.db()) });
  // What the hub shows an admin: this worker is alive, and when it last finished a poll.
  const startedAt = new Date().toISOString();
  let lastPoll: BeatInfo['lastPoll'] = null;
  const heartbeat = startHeartbeat({
    connection,
    logger,
    info: () => ({
      startedAt,
      scanConcurrency: live.current().scan.concurrency,
      reviewConcurrency: live.current().review.concurrency,
      pollIntervalMs: live.current().sync.pollIntervalMs,
      pendingRestart: [...live.pending()],
      lastPoll,
    }),
  });
  const polled = async (): Promise<PollReport> => {
    const report = await pollOnce({
      store,
      hosts,
      queue,
      logger,
      concurrency: live.current().sync.pollConcurrency,
    });
    lastPoll = {
      at: new Date().toISOString(),
      checked: report.checked,
      queued: report.queued,
      failed: report.failed.length,
    };
    return report;
  };
  // The override label: who may use it is asked of the host, from a queue, so a host
  // that cannot answer is tried again.
  const overrideWorker = createOverrideWorker({
    connection,
    logger,
    process: createOverrideProcessor({
      runs: reviewRuns,
      store,
      hosts,
      gateOf: async (repoId) => gateOf(await repoConfigs.get(repoId), live.current().review.gate),
      audit: new AuditLog(mongo.db()),
      findings: new Findings(mongo.db()),
      requeue,
      logger,
    }),
  });
  const maintenance = await startMaintenance({
    connection,
    logger,
    gateTimeouts: () =>
      endTimedOutChecks({
        runs: reviewRuns,
        store,
        hosts,
        gateOf: async (repoId) => gateOf(await repoConfigs.get(repoId), live.current().review.gate),
        logger,
      }),
    pollIntervalMs: config.sync.pollIntervalMs,
    reconcileCron: config.sync.reconcileCron,
    poll: polled,
    reconcile: () =>
      reconcile({
        store,
        hosts,
        queue,
        logger,
        cycleDays: live.current().sync.reconcileCycleDays,
        rollUp: () => rollUp(mongo.db()),
        retain: () =>
          applyRetention({
            db: mongo.db(),
            jobs: new ScanJobs(mongo.db()),
            policy: live.current().retention,
            logger,
          }),
      }),
  });
  logger.info(
    { pollIntervalMs: config.sync.pollIntervalMs, reconcileCron: config.sync.reconcileCron },
    'change detection scheduled',
  );
  // What cannot be read where it is used is told when it changes: how many scans and reviews run
  // at once, and when change detection runs.
  const stopApplying = applyLiveSettings(live, {
    scanWorker: scanWorker.worker,
    reviewWorker: reviewWorker.worker,
    reschedule: (next) => maintenance.reschedule(next),
    logger,
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'shutting down');
    setTimeout(() => {
      logger.error('shutdown timed out, exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    stopApplying();
    live.close();
    // Maintenance first: nothing new is queued while the running scans finish.
    heartbeat
      .close()
      .then(() => maintenance.close())
      .catch((err: unknown) => {
        logger.error({ err }, 'error while stopping change detection');
      })
      .then(() =>
        Promise.all([
          scanWorker.close(GRACE_MS),
          reviewWorker.close(GRACE_MS),
          overrideWorker.close(),
        ]),
      )
      .then(() => Promise.all([queue.close(), reviewQueue.close(), toolchains.close()]))
      .then(() => Promise.allSettled([mongo.close(), connection.quit()]))
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'error while shutting down');
        process.exit(1);
      });
  };
  process.once('SIGTERM', shutdown.bind(null, 'SIGTERM'));
  process.once('SIGINT', shutdown.bind(null, 'SIGINT'));
}

main().catch((err: unknown) => {
  pino().fatal({ err }, 'the scan worker could not start');
  process.exit(1);
});
