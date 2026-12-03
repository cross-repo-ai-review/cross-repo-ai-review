import type { SettingsService } from '../../src/settings/service.js';
import type { RepoConfigService } from '../../src/repo-config/service.js';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import type { Config } from '../../src/config/env.js';
import { createLogger } from '../../src/lib/logger.js';
import type { ConsumersService } from '../../src/services/consumers.js';
import type { ImpactService } from '../../src/services/impact.js';
import { noSessions, type AuthService } from '../../src/auth/service.js';
import type { AdminService } from '../../src/services/admin.js';
import type { AnalyticsService } from '../../src/services/analytics.js';
import type { ProviderAdminService } from '../../src/services/provider-admin.js';
import type { NoticeAdminService } from '../../src/services/notice-admin.js';
import type { UsersService } from '../../src/users/service.js';
import type { SystemService } from '../../src/system/service.js';
import type { GitHubAppService } from '../../src/github-app/service.js';
import type { MailService } from '../../src/mail/service.js';
import type { HubService } from '../../src/services/hub.js';
import type { GitHubWebhookService } from '../../src/webhooks/github.js';
import { createReadinessService, type ReadinessProbe } from '../../src/services/readiness.js';

export const testConfig: Config = {
  nodeEnv: 'test',
  port: 0,
  logLevel: 'silent',
  mongodbUri: 'mongodb://localhost:27017/test',
  redisUrl: 'redis://localhost:6379',
  bodyLimit: '1kb',
  rateLimit: { windowMs: 60_000, max: 1_000 },
  trustProxy: 0,
  scan: { concurrency: 2, jobTimeoutMs: 600_000, extractMemoryMb: 2_048 },
  review: {
    concurrency: 2,
    concurrencyPerRepo: 2,
    baseWaitMs: 300_000,
    jobTimeoutMs: 900_000,
    consumerReview: true,
    typeChecks: {
      enabled: true,
      excludeRepos: [],
      maxConsumers: 10,
      timeoutMs: 60_000,
      totalMs: 300_000,
      memoryMb: 1_024,
      mypyPath: '/opt/mypy',
    },
    limits: { allowedModels: [], blockedPaths: [], maxTokensPerRun: 0 },
    gate: {
      mode: 'advisory',
      failOn: ['breaks_now', 'inrepo_high'],
      atRisk: 'warn',
      staleBrain: 'use_last_good',
      timeoutMinutes: 15,
      onTimeout: 'open',
      overrideLabel: 'cross-repo-ack',
    },
    inlineComments: 'enabled',
    recommendPrompts: 'enabled',
  },
  sync: {
    pollIntervalMs: 300_000,
    pollConcurrency: 4,
    reconcileCron: '0 3 * * *',
    reconcileCycleDays: 7,
  },
  secrets: { previousKeys: [] },
  publicUrl: 'http://localhost:3000',
  session: { idleMs: 3_600_000, maxMs: 28_800_000, cookieSecure: false },
  github: { apiUrl: 'https://api.github.com' },
  retention: { brainVersions: 20, scanJobsDays: 30, deadScanJobsDays: 90, deletedRepoDays: 15 },
  pythonBin: 'python3',
  allowedGitHosts: ['github.com'],
};

export const silentLogger = createLogger('silent');

export function createTestApp(
  options: {
    probes?: ReadinessProbe[];
    config?: Partial<Config>;
    /** The settings that apply at once, as the hub reads them while it runs. */
    live?: () => Config;
    consumers?: ConsumersService;
    impact?: ImpactService;
    webhooks?: GitHubWebhookService;
    hub?: HubService;
    admin?: AdminService;
    providers?: ProviderAdminService;
    notices?: NoticeAdminService;
    auth?: AuthService;
    mail?: MailService;
    githubApp?: GitHubAppService;
    system?: SystemService;
    platformSettings?: SettingsService;
    repoConfig?: RepoConfigService;
    usersService?: UsersService;
    analytics?: AnalyticsService;
  } = {},
): Express {
  return createApp({
    config: { ...testConfig, ...options.config },
    ...(options.live !== undefined && { live: options.live }),
    logger: silentLogger,
    readiness: createReadinessService(options.probes ?? [], {
      timeoutMs: 100,
      logger: silentLogger,
    }),
    consumers: options.consumers ?? {
      find: () => Promise.reject(new Error('no consumers service in this test')),
    },
    impact: options.impact ?? {
      find: () => Promise.reject(new Error('no impact service in this test')),
    },
    hub: options.hub ?? {
      deletionPreview: () => Promise.reject(new Error('unused')),
      getRecommendedPrompt: () => Promise.reject(new Error('unused')),
      listRepos: () => Promise.reject(new Error('no hub service in this test')),
      getRepo: () => Promise.reject(new Error('no hub service in this test')),
      listVersions: () => Promise.reject(new Error('no hub service in this test')),
      listReviews: () => Promise.reject(new Error('no hub service in this test')),
      getReview: () => Promise.reject(new Error('unused')),
      listProblems: () => Promise.reject(new Error('no hub service in this test')),
      listContracts: () => Promise.reject(new Error('no hub service in this test')),
      listScans: () => Promise.reject(new Error('no hub service in this test')),
      listAudit: () => Promise.reject(new Error('no hub service in this test')),
      suggestRepos: () => Promise.reject(new Error('no hub service in this test')),
    },
    auth: options.auth ?? noSessions,
    analytics: options.analytics ?? {
      report: () => Promise.reject(new Error('no analytics service in this test')),
    },
    usersService: options.usersService ?? {
      list: () => Promise.reject(new Error('no users service in this test')),
      get: () => Promise.reject(new Error('no users service in this test')),
      add: () => Promise.reject(new Error('no users service in this test')),
      update: () => Promise.reject(new Error('no users service in this test')),
      resetPassword: () => Promise.reject(new Error('no users service in this test')),
      delete: () => Promise.reject(new Error('no users service in this test')),
    },
    mail: options.mail ?? {
      settings: () => Promise.reject(new Error('no mail service in this test')),
      save: () => Promise.reject(new Error('no mail service in this test')),
      remove: () => Promise.reject(new Error('no mail service in this test')),
      test: () => Promise.reject(new Error('no mail service in this test')),
      send: () => Promise.reject(new Error('no mail service in this test')),
    },
    githubApp: options.githubApp ?? {
      settings: () => Promise.reject(new Error('no GitHub App service in this test')),
      save: () => Promise.reject(new Error('no GitHub App service in this test')),
      remove: () => Promise.reject(new Error('no GitHub App service in this test')),
      test: () => Promise.reject(new Error('no GitHub App service in this test')),
    },
    platformSettings: options.platformSettings ?? {
      view: () => Promise.reject(new Error('no settings service in this test')),
      update: () => Promise.reject(new Error('no settings service in this test')),
    },
    repoConfig: options.repoConfig ?? {
      view: () => Promise.reject(new Error('no repo config service in this test')),
      change: () => Promise.reject(new Error('no repo config service in this test')),
    },
    system: options.system ?? {
      status: () => Promise.reject(new Error('no system service in this test')),
      pollNow: () => Promise.reject(new Error('no system service in this test')),
    },
    admin: options.admin ?? {
      deleteRepo: () => Promise.reject(new Error('unused')),

      restoreRepo: () => Promise.reject(new Error('unused')),

      purgeRepo: () => Promise.reject(new Error('unused')),
      rerunReview: () => Promise.reject(new Error('unused')),
      checkReviewPrompt: () => Promise.reject(new Error('unused')),
      createRepo: () => Promise.reject(new Error('no admin service in this test')),
      updateRepo: () => Promise.reject(new Error('no admin service in this test')),
      enqueueScan: () => Promise.reject(new Error('no admin service in this test')),
    },
    ...(options.notices !== undefined && { notices: options.notices }),
    providers: options.providers ?? {
      list: () => Promise.reject(new Error('no providers service in this test')),
      get: () => Promise.reject(new Error('no providers service in this test')),
      add: () => Promise.reject(new Error('no providers service in this test')),
      setEnabled: () => Promise.reject(new Error('no providers service in this test')),
      remove: () => Promise.reject(new Error('no providers service in this test')),
      test: () => Promise.reject(new Error('no providers service in this test')),
      roles: () => Promise.reject(new Error('no providers service in this test')),
      setRoles: () => Promise.reject(new Error('no providers service in this test')),
    },
    webhooks: options.webhooks ?? {
      handle: () => Promise.reject(new Error('no webhook service in this test')),
    },
  });
}

export const TEST_ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123456789';

/** An app whose admin token is set, for tests of the brain queries, which need a role to read. */
export function createBrainTestApp(options: Parameters<typeof createTestApp>[0] = {}): Express {
  return createTestApp({ ...options, config: { adminToken: TEST_ADMIN_TOKEN, ...options.config } });
}

/** Requests that carry the admin token. */
export const asAdmin = (app: Express) =>
  request.agent(app).set('Authorization', `Bearer ${TEST_ADMIN_TOKEN}`);
