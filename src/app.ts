import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { createConsumersRouter } from './api/consumers/routes.js';
import { createHealthRouter } from './api/health/routes.js';
import { createAuthRouter } from './api/auth/routes.js';
import { createPlatformSettingsRouter } from './api/platform-settings/routes.js';
import { createRepoConfigRouter } from './api/repo-config/routes.js';
import type { RepoConfigService } from './repo-config/service.js';
import type { SettingsService } from './settings/service.js';
import { createSystemRouter } from './api/system/routes.js';
import type { SystemService } from './system/service.js';
import { createGitHubAppRouter } from './api/settings/github-app-routes.js';
import { createAnalyticsRouter } from './api/analytics/routes.js';
import { createSettingsRouter } from './api/settings/routes.js';
import type { GitHubAppService } from './github-app/service.js';
import { createUsersRouter } from './api/users/routes.js';
import type { UsersService } from './users/service.js';
import type { MailService } from './mail/service.js';
import { createAdminRouter } from './api/hub/admin-routes.js';
import { createProvidersRouter } from './api/providers/routes.js';
import { createNoticesRouter } from './api/notices/routes.js';
import type { NoticeAdminService } from './services/notice-admin.js';
import { createHubRouter } from './api/hub/routes.js';
import { createAccessGuard } from './api/middleware/access.js';
import { createReposRouter } from './api/repos/routes.js';
import { createWebhooksRouter } from './api/webhooks/routes.js';
import { errorHandler, notFoundHandler } from './api/middleware/errors.js';
import { genReqId } from './api/middleware/request-id.js';
import type { Config } from './config/env.js';
import { RateLimitedError } from './lib/errors.js';
import type { AuthService } from './auth/service.js';
import type { AdminService } from './services/admin.js';
import type { ProviderAdminService } from './services/provider-admin.js';
import type { HubService } from './services/hub.js';
import type { ConsumersService } from './services/consumers.js';
import type { AnalyticsService } from './services/analytics.js';
import type { ImpactService } from './services/impact.js';
import type { ReadinessService } from './services/readiness.js';
import type { GitHubWebhookService } from './webhooks/github.js';

export interface AppDependencies {
  config: Config;
  /** The config with the settings that apply at once as they are now. Without it, `config` is used as it is. */
  live?: () => Config;
  logger: Logger;
  readiness: ReadinessService;
  consumers: ConsumersService;
  impact: ImpactService;
  webhooks: GitHubWebhookService;
  hub: HubService;
  admin: AdminService;
  providers: ProviderAdminService;
  /** The Slack and Teams notice channels. Without it the routes are not mounted. */
  notices?: NoticeAdminService;
  auth: AuthService;
  mail: MailService;
  githubApp: GitHubAppService;
  system: SystemService;
  platformSettings: SettingsService;
  repoConfig: RepoConfigService;
  usersService: UsersService;
  analytics: AnalyticsService;
}

export function createApp({
  config,
  live,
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
  analytics,
}: AppDependencies): Express {
  const app = express();
  app.set('trust proxy', config.trustProxy);

  app.use(pinoHttp({ logger, genReqId }));
  app.use(helmet());

  // Health checks come before the rate limiter so probes are never throttled.
  app.use(createHealthRouter(readiness));

  app.use(
    rateLimit({
      windowMs: config.rateLimit.windowMs,
      // Read at each request, so a change to the limit applies at once. The window is fixed here.
      limit: () => (live ?? (() => config))().rateLimit.max,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, _res, next) => {
        next(new RateLimitedError());
      },
    }),
  );
  // Before the JSON parser: the signature is over the raw bytes.
  app.use(createWebhooksRouter(webhooks));
  app.use(express.json({ limit: config.bodyLimit }));

  // Sign-in, sign-out, who is signed in and choosing a password: they read JSON bodies, so they come
  // after the parser (the webhooks above must not).
  app.use(
    createAuthRouter(auth, {
      publicUrl: config.publicUrl,
      secureCookies: config.session.cookieSecure,
      sessionMaxMs: () => (live ?? (() => config))().session.maxMs,
    }),
  );

  // One guard for every route under /api/v1, so wrong tokens are counted across all of them.
  const access = createAccessGuard({
    adminToken: config.adminToken,
    auth,
    publicUrl: config.publicUrl,
    secureCookies: config.session.cookieSecure,
  });
  app.use('/api/v1', createConsumersRouter(consumers, access));
  app.use('/api/v1', createHubRouter(hub, access));
  app.use('/api/v1', createAdminRouter(admin, access));
  app.use('/api/v1', createProvidersRouter(providers, access));
  if (notices !== undefined) app.use('/api/v1', createNoticesRouter(notices, access));
  app.use('/api/v1', createReposRouter(impact, access));
  app.use('/api/v1', createSettingsRouter(mail, access));
  app.use('/api/v1', createGitHubAppRouter(githubApp, access));
  app.use('/api/v1', createPlatformSettingsRouter(platformSettings, access));
  app.use('/api/v1', createRepoConfigRouter(repoConfig, access));
  app.use('/api/v1', createSystemRouter(system, access));
  app.use('/api/v1', createUsersRouter(usersService, access));
  app.use('/api/v1', createAnalyticsRouter(analytics, access));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
