import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import { AppError } from '../lib/errors.js';
import type { NoticeChannelDoc, NoticeChannels } from '../notices/channels.js';
import { deliver } from '../notices/deliver.js';
import { messageFor, TEST_NOTICE } from '../notices/format.js';
import type { NoticeKind } from '../notices/webhook-url.js';

export class NoticeChannelNotFoundError extends AppError {
  constructor(repoId: string) {
    super('NOTICE_CHANNEL_NOT_FOUND', `Repo ${repoId} has no notice channel`, 404);
  }
}
export class NoticeRepoNotRegisteredError extends AppError {
  constructor(repoId: string) {
    super('REPO_NOT_REGISTERED', `No repo is registered as ${repoId}`, 404);
  }
}

export interface NoticeChannelView {
  repoId: string;
  kind: NoticeKind;
  /** The service host the webhook points at; the address itself is never shown. */
  host: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  lastTest: { ok: boolean; by: string; at: string; code: string | null } | null;
}

export const channelViewOf = (doc: NoticeChannelDoc): NoticeChannelView => ({
  repoId: doc._id,
  kind: doc.kind,
  host: doc.host,
  createdAt: doc.createdAt.toISOString(),
  createdBy: doc.createdBy,
  updatedAt: doc.updatedAt.toISOString(),
  updatedBy: doc.updatedBy,
  lastTest:
    doc.lastTest === undefined
      ? null
      : {
          ok: doc.lastTest.ok,
          by: doc.lastTest.by,
          at: doc.lastTest.at.toISOString(),
          code: doc.lastTest.code ?? null,
        },
});

export interface NoticeAdminService {
  /** Every repo that has a channel. */
  list(): Promise<{ items: NoticeChannelView[] }>;
  /** The repo's channel. A repo with none is a 404, which the screen reads as "not set". */
  get(repoId: string): Promise<NoticeChannelView>;
  /** Sets the repo's channel, or replaces it. */
  set(
    repoId: string,
    input: { kind: NoticeKind; webhookUrl: string },
    ctx: AuditContext,
  ): Promise<NoticeChannelView>;
  remove(repoId: string, ctx: AuditContext): Promise<{ repoId: string }>;
  /** Sends an example message. A channel that fails is a result, not an error. */
  test(repoId: string, ctx: AuditContext): Promise<{ ok: boolean; code?: string }>;
}

export interface NoticeAdminOptions {
  channels: NoticeChannels;
  /** Whether a repo is registered (and not deleted). */
  repoExists: (repoId: string) => Promise<boolean>;
  audit: AuditLog;
  logger: Logger;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The Slack or Teams channel of each repo, for the admin UI (architecture: Notices to consumer
 * owners). The webhook address is accepted when it is set and never comes back; the
 * audit entries name the repo and the service, never the address.
 */
export function createNoticeAdminService(options: NoticeAdminOptions): NoticeAdminService {
  const { channels, audit, logger } = options;
  const audited = createAudited(audit, logger);

  const view = async (repoId: string): Promise<NoticeChannelView> => {
    const doc = await channels.get(repoId);
    if (doc === undefined) throw new NoticeChannelNotFoundError(repoId);
    return channelViewOf(doc);
  };

  return {
    async list() {
      return { items: (await channels.list()).map(channelViewOf) };
    },

    get: view,

    async set(repoId, input, ctx) {
      if (!(await options.repoExists(repoId))) throw new NoticeRepoNotRegisteredError(repoId);
      const before = await channels.get(repoId);
      const doc = await audited(
        ctx,
        {
          action: before === undefined ? 'notice.channel-set' : 'notice.channel-replace',
          target: { type: 'repo', id: repoId },
          details: {
            ...(before !== undefined && { before: { kind: before.kind, host: before.host } }),
            after: { kind: input.kind },
          },
        },
        () => channels.set(repoId, input, ctx.actor),
      );
      return channelViewOf(doc);
    },

    async remove(repoId, ctx) {
      const before = await channels.get(repoId);
      if (before === undefined) throw new NoticeChannelNotFoundError(repoId);
      await audited(
        ctx,
        {
          action: 'notice.channel-remove',
          target: { type: 'repo', id: repoId },
          details: { before: { kind: before.kind, host: before.host } },
        },
        () => channels.remove(repoId),
      );
      return { repoId };
    },

    async test(repoId, ctx) {
      const channel = await channels.webhookOf(repoId);
      if (channel === undefined) throw new NoticeChannelNotFoundError(repoId);
      return audited(
        ctx,
        { action: 'notice.channel-test', target: { type: 'repo', id: repoId } },
        async () => {
          try {
            await deliver(channel.url, messageFor(channel.kind, TEST_NOTICE), {
              ...(options.fetch && { fetch: options.fetch }),
              ...(options.sleep && { sleep: options.sleep }),
            });
            await channels.recordTest(repoId, { ok: true, by: ctx.actor });
            return { ok: true };
          } catch (error) {
            const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
            await channels.recordTest(repoId, { ok: false, by: ctx.actor, code });
            return { ok: false, code };
          }
        },
      );
    },
  };
}
