import { hasControlCharacters } from '../../lib/text.js';
import { z } from '../../lib/zod.js';

const reason = z.string().min(1).max(1_000).optional().openapi({
  description: 'Why, in your words; kept in the audit log.',
});

// A line, not a block: nothing that could add a header or a line to a message.
const singleLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !hasControlCharacters(v), 'must be a single line of text');

export const emailSettingsSchema = z
  .object({
    transport: z.enum(['smtp', 'smtp-oauth2']).openapi({
      description:
        "`smtp` signs in with a username and password. `smtp-oauth2` signs in to Microsoft 365 or Google with a token (see `provider`), to that provider's fixed server.",
    }),
    host: z.string().min(1).max(253).openapi({
      description: "The mail server's name or address, without a scheme, port or path.",
      example: 'smtp.example.com',
    }),
    port: z.number().int().min(1).max(65_535).openapi({ example: 587 }),
    security: z.enum(['starttls', 'tls', 'none']).openapi({
      description:
        "`starttls` (usually port 587) starts plain and upgrades; `tls` (usually 465) is encrypted from the start; `none` sends without encryption and is accepted only for a server on the hub's own machine, or on a private network (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7) after an admin acknowledges it.",
    }),
    username: z
      .string()
      .optional()
      .openapi({ description: 'Absent when the server needs no login.' }),
    fromAddress: z
      .string()
      .openapi({ description: 'The address the hub sends as.', example: 'hub@example.com' }),
    fromName: z.string().optional().openapi({ example: 'Cross-Repo AI Review' }),
    caCertificate: z.string().optional().openapi({
      description:
        "The company's own certificate authority, in PEM form. It is trusted beside the system's authorities for this mail connection only. It is a public certificate, so it is returned.",
    }),
    unencryptedAcknowledgedBy: z.string().optional().openapi({
      description: 'Who acknowledged sending without encryption to a private-network server.',
    }),
    unencryptedAcknowledgedAt: z.iso.datetime().optional(),
    provider: z.enum(['microsoft', 'google']).optional().openapi({
      description:
        "Only for `smtp-oauth2`. Its `host`, `port` and `security` are the provider's fixed server.",
    }),
    method: z.enum(['client-credentials', 'refresh-token', 'service-account']).optional().openapi({
      description:
        'Only for `smtp-oauth2`. Microsoft 365 uses `client-credentials`. Google uses `refresh-token` (any account, the admin makes the token) or `service-account` (Workspace, domain-wide delegation).',
    }),
    mailbox: z.string().optional().openapi({ description: 'The account the hub signs in as.' }),
    tenantId: z
      .string()
      .optional()
      .openapi({ description: 'Microsoft: the directory (tenant) id.' }),
    clientId: z.string().optional().openapi({ description: 'The application or OAuth client id.' }),
    serviceAccountEmail: z.string().optional().openapi({
      description: 'Google service account: its email, read from the key that was pasted.',
    }),
    hasPassword: z.boolean().openapi({
      description: 'Whether a password is saved. The password itself is never returned.',
    }),
    hasSecret: z.boolean().openapi({
      description:
        'Whether the OAuth2 secret (client secret, refresh token or private key) is saved. It is never returned.',
    }),
    lastTest: z
      .object({
        ok: z.boolean().openapi({ description: 'Whether the test email was sent.' }),
        by: z.string().openapi({ description: 'Who ran the test.' }),
        at: z.iso.datetime(),
        to: z.string().openapi({ description: 'The address the test went to.' }),
        error: z
          .object({ code: z.string(), message: z.string() })
          .optional()
          .openapi({ description: 'Why it failed, in words that are safe to show.' }),
      })
      .optional()
      .openapi({
        description:
          'The last send-test-email of these settings. Absent when they were never tested, and saving the settings clears it, so a changed config has to pass the test again.',
      }),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string(),
  })
  .openapi('EmailSettings');

const saveSmtpBodySchema = z
  .object({
    transport: z.literal('smtp'),
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65_535),
    security: z.enum(['starttls', 'tls', 'none']),
    username: singleLine(255).nullable().optional().openapi({
      description:
        'The login. `null` or absent means the server needs none (and removes a saved password).',
    }),
    password: z.string().min(1).max(1_024).optional().openapi({
      description:
        "The login's password, saved encrypted. Leave it out to keep the one already saved. Needs `SECRETS_ENCRYPTION_KEY` on the hub.",
    }),
    fromAddress: z.email().max(320),
    fromName: singleLine(100).nullable().optional(),
    caCertificate: z.string().min(1).max(65_536).nullable().optional().openapi({
      description:
        "The company's own certificate authority, in PEM form (up to 10 certificates, no private key). The server certificate is always checked: this adds an authority to trust and never skips the check. `null` or absent removes it.",
    }),
    acknowledgeUnencrypted: z.boolean().optional().openapi({
      description:
        'Required with `security: none` for a server that is not on the hub machine: the admin accepts that mail and the login go unencrypted over the private network. Recorded with who and when. An earlier acknowledgement of the same host carries over.',
    }),
    reason,
  })
  .strict()
  .openapi('SaveSmtpEmailSettings');

const guid = z.string().regex(/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i, 'must be a GUID');

const saveOAuth2BodySchema = z
  .object({
    transport: z.literal('smtp-oauth2'),
    provider: z.enum(['microsoft', 'google']),
    method: z.enum(['client-credentials', 'refresh-token', 'service-account']).openapi({
      description:
        '`client-credentials` for Microsoft 365. For Google `refresh-token` or `service-account`.',
    }),
    mailbox: z.email().max(320).openapi({ description: 'The account the hub signs in as.' }),
    tenantId: guid.optional().openapi({ description: 'Microsoft: the directory (tenant) id.' }),
    clientId: singleLine(200).optional().openapi({
      description:
        'Microsoft: the application (client) id, a GUID. Google refresh token: the OAuth client id.',
    }),
    clientSecret: z.string().min(1).max(1_024).optional().openapi({
      description:
        'The client secret (Microsoft: its Value). Saved encrypted and never returned. Leave it out to keep the one saved.',
    }),
    refreshToken: z.string().min(1).max(2_048).optional().openapi({
      description:
        'Google refresh token. Saved encrypted and never returned. Leave it out to keep the one saved.',
    }),
    serviceAccountKey: z.string().min(1).max(16_384).optional().openapi({
      description:
        'Google service account: the text of its JSON key file. Only the account email and the private key are read, and the key is saved encrypted and never returned.',
    }),
    fromAddress: z.email().max(320),
    fromName: singleLine(100).nullable().optional(),
    reason,
  })
  .strict()
  .openapi('SaveOAuth2EmailSettings');

export const saveEmailSettingsBodySchema = z
  .discriminatedUnion('transport', [saveSmtpBodySchema, saveOAuth2BodySchema])
  .openapi('SaveEmailSettingsRequest');

export const removeEmailSettingsQuerySchema = z.object({ reason: reason.optional() });

export const testEmailBodySchema = z
  .object({
    to: z.email().max(320).openapi({ description: 'Where to send the test message.' }),
    reason,
  })
  .strict()
  .openapi('TestEmailRequest');

export const testEmailResultSchema = z
  .object({
    ok: z.boolean(),
    error: z
      .object({
        code: z.enum([
          'MAIL_CONNECTION_FAILED',
          'MAIL_TIMEOUT',
          'MAIL_TLS_FAILED',
          'MAIL_AUTH_FAILED',
          'MAIL_REJECTED',
          'MAIL_HOST_NOT_ALLOWED',
          'MAIL_OAUTH_FAILED',
          'MAIL_FAILED',
        ]),
        message: z.string(),
      })
      .optional()
      .openapi({ description: 'Present when `ok` is false: why the message could not be sent.' }),
  })
  .openapi('TestEmailResult');
