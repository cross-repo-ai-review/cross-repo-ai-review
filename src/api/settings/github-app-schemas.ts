import { z } from '../../lib/zod.js';

const reason = z.string().min(1).max(1_000).optional().openapi({
  description: 'Why, in your words; kept in the audit log.',
});

export const githubAppSettingsSchema = z
  .object({
    appId: z
      .number()
      .int()
      .min(1)
      .openapi({ description: 'The App ID from the App’s settings page.' }),
    fingerprint: z.string().openapi({
      description:
        'Of the private key’s public half, so you can tell which key is saved. The key itself is never returned.',
      example: 'SHA256:3Zk…',
    }),
    hasWebhookSecret: z.boolean().openapi({
      description: 'Whether a webhook secret is saved. The secret itself is never returned.',
    }),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().optional(),
  })
  .openapi('GitHubAppSettings');

export const saveGitHubAppBodySchema = z
  .object({
    appId: z.number().int().min(1).openapi({ description: 'The numeric App ID.' }),
    privateKey: z.string().min(1).max(10_000).openapi({
      description:
        'The App’s private key: the unencrypted RSA key in PEM form that GitHub gives you as a `.pem` file, at least 2048 bits. Saved encrypted.',
    }),
    webhookSecret: z.string().min(1).max(512).optional().openapi({
      description:
        'The secret GitHub signs webhook deliveries with, 32 to 512 characters. Leave it out to keep the one already saved (or none, when the webhook is not active).',
    }),
    reason,
  })
  .strict()
  .openapi('SaveGitHubAppRequest');

export const removeGitHubAppQuerySchema = z.object({ reason });

export const testGitHubAppBodySchema = z
  .object({
    gitUrl: z.string().min(1).max(2_048).optional().openapi({
      description:
        'A repo’s clone URL. When given, the test also proves the App is installed on that repo and can read it.',
      example: 'https://github.com/acme/host.git',
    }),
    reason,
  })
  .strict()
  .openapi('TestGitHubAppRequest');

export const testGitHubAppResultSchema = z
  .object({
    ok: z.boolean(),
    app: z
      .object({ slug: z.string(), name: z.string() })
      .optional()
      .openapi({ description: 'Present when `ok`: the App the key signed in as.' }),
    installations: z
      .array(
        z.object({
          account: z.string().openapi({ example: 'acme' }),
          accountType: z.string().openapi({ example: 'Organization' }),
          repositories: z.enum(['all', 'selected']).openapi({
            description:
              'Whether the App was installed on all of the account’s repos or chosen ones.',
          }),
        }),
      )
      .optional()
      .openapi({ description: 'Present when `ok`: where the App is installed (the first 100).' }),
    repo: z.string().optional().openapi({
      description: 'Present when `ok` and a `gitUrl` was given: `owner/name` the App can read.',
      example: 'acme/host',
    }),
    error: z
      .object({ code: z.string(), message: z.string() })
      .optional()
      .openapi({ description: 'Present when `ok` is false: what to check.' }),
  })
  .openapi('TestGitHubAppResult');
