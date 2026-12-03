import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import { AppError } from '../lib/errors.js';
import type { GitHubAppCheck } from '../hosts/github/adapter.js';
import {
  describeGitHubApp,
  GITHUB_APP_SECRET,
  inspectPrivateKey,
  saveGitHubApp,
} from '../secrets/github-app.js';
import {
  describeGitHubWebhookSecret,
  GITHUB_WEBHOOK_SECRET,
  saveGitHubWebhookSecret,
} from '../secrets/github-webhook.js';
import type { SecretStore } from '../secrets/store.js';

/** What the API shows: which App and key are stored, never the key or the webhook secret. */
export interface GitHubAppView {
  appId: number;
  /** Of the key's public half, so an admin can tell which key is stored. */
  fingerprint: string;
  hasWebhookSecret: boolean;
  updatedAt: Date;
  updatedBy?: string;
}

export interface SaveGitHubApp {
  appId: number;
  /** PEM. Saved encrypted and never returned. */
  privateKey: string;
  /** Leave out to keep the one already saved. */
  webhookSecret?: string;
}

export type GitHubAppTestResult =
  ({ ok: true } & GitHubAppCheck) | { ok: false; error: { code: string; message: string } };

/** What the service needs of the GitHub adapter. */
export interface GitHubAppChecker {
  checkApp(gitUrl?: string): Promise<GitHubAppCheck>;
}

export class GitHubAppNotConfiguredError extends AppError {
  /** 404 when asked for the App itself, 409 when an action needs one. */
  constructor(status: 404 | 409 = 404) {
    super('GITHUB_APP_NOT_CONFIGURED', 'No GitHub App is saved', status);
  }
}

export interface GitHubAppService {
  /** The saved App, or `undefined` when none is saved. */
  settings(): Promise<GitHubAppView | undefined>;
  save(input: SaveGitHubApp, ctx: AuditContext): Promise<GitHubAppView>;
  /** Removes the App's key and the webhook secret; returns false when neither was saved. */
  remove(ctx: AuditContext): Promise<boolean>;
  /**
   * Signs in as the saved App and reports where it is installed (and, with a repo URL, that it can
   * read that repo). A refusal from GitHub is an answer (`ok: false`), not an error.
   */
  test(gitUrl: string | undefined, ctx: AuditContext): Promise<GitHubAppTestResult>;
}

export interface GitHubAppServiceOptions {
  secrets: SecretStore;
  audit: AuditLog;
  logger: Logger;
  checker: GitHubAppChecker;
}

const TARGET = { type: 'settings', id: 'github-app' } as const;

export function createGitHubAppService(options: GitHubAppServiceOptions): GitHubAppService {
  const { secrets, logger, checker } = options;
  const audited = createAudited(options.audit, logger);

  const view = async (): Promise<GitHubAppView | undefined> => {
    const app = await describeGitHubApp(secrets);
    if (app === undefined) return undefined;
    return { ...app, hasWebhookSecret: (await describeGitHubWebhookSecret(secrets)) !== undefined };
  };

  return {
    settings: view,

    async save(input, ctx) {
      // Check the key before anything is written, so a bad key leaves the old App untouched.
      const { fingerprint } = inspectPrivateKey(input.privateKey);
      await audited(
        ctx,
        {
          action: 'settings.github-app-update',
          target: TARGET,
          details: {
            appId: input.appId,
            fingerprint,
            webhookSecretChanged: input.webhookSecret !== undefined,
          },
        },
        async () => {
          // The shorter secret is checked first: it fails before either is written.
          if (input.webhookSecret !== undefined)
            await saveGitHubWebhookSecret(secrets, input.webhookSecret, ctx.actor);
          await saveGitHubApp(
            secrets,
            { appId: input.appId, privateKey: input.privateKey },
            ctx.actor,
          );
        },
      );
      return (await view()) as GitHubAppView;
    },

    async remove(ctx) {
      if ((await secrets.info(GITHUB_APP_SECRET)) === undefined) {
        if ((await secrets.info(GITHUB_WEBHOOK_SECRET)) === undefined) return false;
      }
      await audited(ctx, { action: 'settings.github-app-remove', target: TARGET }, async () => {
        await secrets.remove(GITHUB_APP_SECRET);
        await secrets.remove(GITHUB_WEBHOOK_SECRET);
      });
      return true;
    },

    async test(gitUrl, ctx) {
      if ((await describeGitHubApp(secrets)) === undefined)
        throw new GitHubAppNotConfiguredError(409);
      return audited(
        ctx,
        {
          action: 'settings.github-app-test',
          target: TARGET,
          ...(gitUrl !== undefined && { details: { gitUrl } }),
        },
        async (): Promise<GitHubAppTestResult> => {
          try {
            return { ok: true, ...(await checker.checkApp(gitUrl)) };
          } catch (error) {
            // Our own errors say what to check and carry nothing from the request.
            if (!(error instanceof AppError)) throw error;
            logger.warn({ code: error.code }, 'GitHub App test failed');
            return { ok: false, error: { code: error.code, message: error.message } };
          }
        },
      );
    },
  };
}
