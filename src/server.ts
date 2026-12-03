import { pino } from 'pino';
import { GitHubAdapter, webHostOf } from './hosts/github/adapter.js';
import { GitHosts } from './hosts/registry.js';
import { AuditLog } from './audit/audit-log.js';
import { createAuthService } from './auth/service.js';
import { MailSettingsStore } from './mail/settings.js';
import { createGitHubAppService } from './github-app/service.js';
import { createMailService } from './mail/service.js';
import { API_VERSION } from './api/openapi.js';
import { withTimeout } from './lib/timeout.js';
import { pollOnce } from './maintenance/poller.js';
import { createSystemService } from './system/service.js';
import { createSystemStatus } from './system/status.js';
import { readWorkers } from './system/heartbeat.js';
import { AttemptStore } from './users/attempts.js';
import { createPasswordHasher } from './users/password.js';
import { createAnalyticsService } from './services/analytics.js';
import { createUsersService } from './users/service.js';
import { UserStore } from './users/store.js';
import { SessionStore } from './auth/sessions.js';
import { createApp } from './app.js';
import { openOnFirstUse } from './brain/store.js';
import { loadConfig, type Config } from './config/env.js';
import { createMongoClient, pingMongo } from './db/mongo.js';
import { createQueueConnection, createRedisClient, pingRedis } from './jobs/redis.js';
import { ScanJobs } from './jobs/scan-jobs.js';
import { ScanQueue } from './jobs/scan-queue.js';
import { ConfigError } from './lib/errors.js';
import { createLogger } from './lib/logger.js';
import { loadEffectiveConfig } from './settings/apply.js';
import { createLiveConfig } from './settings/live.js';
import { createSettingsService } from './settings/service.js';
import { gateOf } from './repo-config/gate.js';
import { RepoConfigStore } from './repo-config/store.js';
import { OverrideQueue } from './review/override-queue.js';
import { createRepoConfigService } from './repo-config/service.js';
import { PlatformSettingsStore } from './settings/store.js';
import { keyRingFrom } from './secrets/crypto.js';
import { SecretStore } from './secrets/store.js';
import { createConsumersService } from './services/consumers.js';
import { createAdminService } from './services/admin.js';
import { loadBlocks } from './review/recommended-prompts/library.js';
import { createRecommendedPrompts } from './review/recommended-prompts/service.js';
import { createHubService } from './services/hub.js';
import { createImpactService } from './services/impact.js';
import { createProviderAdminService } from './services/provider-admin.js';
import { createNoticeAdminService } from './services/notice-admin.js';
import { NoticeChannels } from './notices/channels.js';
import { ProviderSettings } from './providers/settings.js';
import { createRegistryService } from './services/registry.js';
import { createReadinessService } from './services/readiness.js';
import { ReviewQueue } from './review/queue.js';
import { Findings } from './review/findings-store.js';
import { ReviewRuns } from './review/runs.js';
import { createGitHubWebhookService } from './webhooks/github.js';

const READINESS_TIMEOUT_MS = 2_000;
const STATUS_TIMEOUT_MS = 3_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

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

async function main(): Promise<void> {
  // What the environment and the defaults give. An admin's custom settings are put
  // over it as soon as the database can be read, and `config` below is what the hub runs with.
  const base = loadConfigOrExit();
  const logger = createLogger(base.logLevel);
  const mongo = createMongoClient(base.mongodbUri);
  const redis = createRedisClient(base.redisUrl, logger);

  const readiness = createReadinessService(
    [
      { name: 'mongodb', check: () => pingMongo(mongo) },
      { name: 'redis', check: () => pingRedis(redis) },
    ],
    { timeoutMs: READINESS_TIMEOUT_MS, logger },
  );

  const settingsStore = new PlatformSettingsStore(mongo.db());
  const config = await loadEffectiveConfig(base, settingsStore, logger);
  // The settings that apply at once are read again every few seconds: `live` has
  // them as they are now, `config` is what the hub started with and holds the rest.
  const live = createLiveConfig({ base, startup: config, store: settingsStore, logger });

  const store = openOnFirstUse(mongo.db());
  const consumers = createConsumersService(store);
  const impact = createImpactService(store);

  const secrets = await SecretStore.open(mongo.db(), keyRingFrom(config.secrets));
  const queueConnection = createQueueConnection(config.redisUrl, logger);
  const queue = new ScanQueue({ connection: queueConnection, jobs: new ScanJobs(mongo.db()) });
  const reviewQueue = new ReviewQueue({ connection: queueConnection });
  const overrideQueue = new OverrideQueue({ connection: queueConnection });
  const repoConfigStore = new RepoConfigStore(mongo.db());
  const webhooks = createGitHubWebhookService({
    secrets,
    store,
    queue,
    reviewRuns: new ReviewRuns(mongo.db()),
    reviewQueue,
    overrideQueue,
    // The outcome of the PR's findings (analytics). It never fails the delivery.
    onPrClosed: async (repoId, pr, merged) => {
      try {
        await new Findings(mongo.db()).settleClosed(repoId, pr, merged);
      } catch (err) {
        logger.warn({ err, repoId, pr }, 'could not record the outcome of a closed PR');
      }
    },
    // Only a repo in blocking mode watches for the label; for the others it means nothing.
    overrideLabelOf: async (repoId) => {
      const gate = gateOf(await repoConfigStore.get(repoId), live.current().review.gate);
      return gate.mode === 'blocking' ? gate.overrideLabel : undefined;
    },
    webHost: webHostOf(config.github.apiUrl),
  });

  const audit = new AuditLog(mongo.db());
  // The reviewed blocks ship with the hub: a block that does not parse is a bug of the release and stops the start.
  const recommendedPrompts = createRecommendedPrompts(await loadBlocks());
  const hub = createHubService({
    recommendedPrompts,
    store,
    jobs: new ScanJobs(mongo.db()),
    audit,
    reviews: new ReviewRuns(mongo.db()),
    findings: new Findings(mongo.db()),
    keepDeletedDays: () => live.current().retention.deletedRepoDays,
  });
  // The same adapters the worker uses, so a repo is checked and its branch head found the same way.
  const github = new GitHubAdapter({ secrets, apiUrl: config.github.apiUrl });
  const hosts = new GitHosts([github]);
  const admin = createAdminService({
    store,
    registry: createRegistryService(store, {
      policy: { allowedGitHosts: config.allowedGitHosts },
      hosts,
    }),
    hosts,
    queue,
    audit,
    logger,
    jobs: new ScanJobs(mongo.db()),
    reviews: new ReviewRuns(mongo.db()),
    reviewQueue,
    policy: { allowedGitHosts: config.allowedGitHosts },
    recommendedPrompts,
    keepDeletedDays: () => live.current().retention.deletedRepoDays,
  });

  const providers = createProviderAdminService({
    settings: await ProviderSettings.open(mongo.db(), secrets),
    audit,
    logger,
  });

  const notices = createNoticeAdminService({
    channels: new NoticeChannels(mongo.db(), secrets),
    repoExists: async (repoId) => (await (await store()).getRepo(repoId)) !== undefined,
    audit,
    logger,
  });

  const sessions = new SessionStore(mongo.db(), {
    idleMs: () => live.current().session.idleMs,
    maxMs: () => live.current().session.maxMs,
  });
  const users = new UserStore(mongo.db());
  const hasher = createPasswordHasher();
  if (await users.ensureDefaultAdmin(hasher))
    logger.warn('no accounts existed, so the default account `admin` was created');
  if (await users.defaultAdminPending())
    logger.warn(
      'the default account `admin` still has the password `admin`; sign in and choose a new one now',
    );
  if (config.adminToken !== undefined)
    logger.warn(
      'ADMIN_TOKEN is set: a bearer token acts as an admin and never expires; every use is logged. Unset it when scripts do not need it',
    );
  const auth = createAuthService({
    users,
    sessions,
    attempts: new AttemptStore(mongo.db()),
    hasher,
    audit,
    logger,
  });

  const mail = createMailService({
    store: new MailSettingsStore(mongo.db(), secrets),
    audit,
    logger,
    publicUrl: config.publicUrl,
  });

  const githubApp = createGitHubAppService({ secrets, audit, logger, checker: github });

  const platformSettings = createSettingsService({ store: settingsStore, audit, logger, base });
  const repoConfig = createRepoConfigService({
    store,
    configs: repoConfigStore,
    settings: platformSettings,
    audit,
    logger,
  });

  const startedAt = new Date();
  const system = createSystemService({
    audit,
    logger,
    poll: () =>
      pollOnce({ store, hosts, queue, logger, concurrency: live.current().sync.pollConcurrency }),
    status: createSystemStatus({
      version: API_VERSION,
      startedAt,
      readiness: () => readiness.check(),
      // `redis` fails fast when Redis is away, so a status call never hangs on it.
      workers: () => readWorkers(redis),
      queues: () =>
        withTimeout(
          Promise.all([queue.stats(), reviewQueue.stats()]).then(([scan, review]) => ({
            scan,
            review,
          })),
          STATUS_TIMEOUT_MS,
          'queue statistics',
        ),
      pollIntervalMs: () => live.current().sync.pollIntervalMs,
      restart: () => live.pending(),
      secretsKeySet: config.secrets.encryptionKey !== undefined,
      adminTokenSet: config.adminToken !== undefined,
      githubApp: async () => githubApp.settings(),
      email: async () => mail.settings(),
      providers: async () => {
        const page = await providers.list({ limit: 200 });
        return {
          enabled: page.items.filter((p) => p.enabled).length,
          reasoning: (await providers.roles()).reasoning ?? null,
        };
      },
    }),
  });

  const usersService = createUsersService({
    users,
    sessions,
    hasher,
    mail,
    audit,
    logger,
    publicUrl: config.publicUrl,
  });

  const app = createApp({
    config,
    live: () => live.current(),
    logger,
    readiness,
    consumers,
    impact,
    webhooks,
    hub,
    admin,
    providers,
    notices,
    auth,
    mail,
    githubApp,
    system,
    platformSettings,
    repoConfig,
    usersService,
    analytics: createAnalyticsService({ db: mongo.db(), store }),
  });
  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, nodeEnv: config.nodeEnv }, 'hub listening');
  });

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'shutting down');
    setTimeout(() => {
      logger.error('shutdown timed out, exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    live.close();
    server.close(() => {
      Promise.allSettled([
        queue.close(),
        reviewQueue.close(),
        overrideQueue.close(),
        mongo.close(),
        redis.quit(),
      ])
        .then(() => process.exit(0))
        .catch((err: unknown) => {
          logger.error({ err }, 'error while closing connections');
          process.exit(1);
        });
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  pino().fatal({ err }, 'hub failed to start');
  process.exit(1);
});
