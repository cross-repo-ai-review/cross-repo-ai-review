import { z } from '../../lib/zod.js';
import { NOTICE_KINDS } from '../../notices/webhook-url.js';

const reason = z.string().min(1).max(1_000).optional().openapi({
  description: 'Why, in your words; kept in the audit log.',
});

const repoId = z.string().min(1).max(500).openapi({ example: 'cart' });
const kind = z.enum(NOTICE_KINDS).openapi({ description: '`slack` or `teams`.' });

export const noticeChannelParamsSchema = z.object({ repoId });

export const setNoticeChannelBodySchema = z
  .object({
    kind,
    webhookUrl: z.string().min(10).max(2_000).openapi({
      description:
        "The channel's incoming webhook address (Slack: hooks.slack.com; Teams: a Workflows or Incoming Webhook address). It is stored encrypted and never returned.",
      format: 'password',
    }),
    reason,
  })
  .strict()
  .openapi('SetNoticeChannelRequest');

export const removeNoticeChannelQuerySchema = z.object({ reason });

export const noticeChannelViewSchema = z
  .object({
    repoId,
    kind,
    host: z
      .string()
      .openapi({ description: 'Where the webhook points; the address itself is never shown.' }),
    createdAt: z.string(),
    createdBy: z.string(),
    updatedAt: z.string(),
    updatedBy: z.string(),
    lastTest: z
      .object({ ok: z.boolean(), by: z.string(), at: z.string(), code: z.string().nullable() })
      .nullable(),
  })
  .openapi('NoticeChannel');

export const noticeChannelsSchema = z
  .object({ items: z.array(noticeChannelViewSchema) })
  .openapi('NoticeChannels');

export const noticeChannelRemovedSchema = z.object({ repoId }).openapi('NoticeChannelRemoved');

export const noticeTestResultSchema = z
  .object({
    ok: z.boolean(),
    code: z.string().optional().openapi({ description: 'Why it failed, when it did.' }),
  })
  .openapi('NoticeChannelTestResult');
