import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import type { MailSettingsStore, MailSettingsInput } from './settings.js';
import { OAUTH2_SERVERS } from './oauth2.js';
import { DEFAULT_TRANSPORTS } from './registry.js';
import { describeFailure } from './smtp.js';
import { renderTestMessage, withSignature } from './templates.js';
import {
  EmailNotConfiguredError,
  type MailFailure,
  type LastMailTest,
  type MailMessage,
  type MailTransportFactory,
  type MailSettings,
} from './types.js';

/**
 * What the API shows: the settings, and whether a password or an OAuth2 secret is saved, never the
 * secret. The server (`host`, `port`, `security`) is always there: for an OAuth2 provider it is the
 * provider's fixed server.
 */
export interface MailSettingsView {
  transport: 'smtp' | 'smtp-oauth2';
  host: string;
  port: number;
  security: 'starttls' | 'tls' | 'none';
  username?: string;
  fromAddress: string;
  fromName?: string;
  caCertificate?: string;
  unencryptedAcknowledgedBy?: string;
  unencryptedAcknowledgedAt?: Date;
  provider?: 'microsoft' | 'google';
  method?: 'client-credentials' | 'refresh-token' | 'service-account';
  mailbox?: string;
  tenantId?: string;
  clientId?: string;
  serviceAccountEmail?: string;
  hasPassword: boolean;
  /** An OAuth2 secret (client secret, refresh token or private key) is saved. */
  hasSecret: boolean;
  /** The last send-test-email of these settings, `undefined` when they were never tested or were saved since. */
  lastTest?: LastMailTest;
  updatedAt: Date;
  updatedBy: string;
}

export type MailTestResult = { ok: true } | { ok: false; error: MailFailure };

export interface MailService {
  /** The saved settings, or `undefined` when none are saved. */
  settings(): Promise<MailSettingsView | undefined>;
  save(input: MailSettingsInput, ctx: AuditContext): Promise<MailSettingsView>;
  /** Removes the settings and the password; returns false when there were none. */
  remove(ctx: AuditContext): Promise<boolean>;
  /** Sends a test message. A server that cannot be reached is an answer (`ok: false`), not an error. */
  test(to: string, ctx: AuditContext): Promise<MailTestResult>;
  /** Sends a message with the saved settings. Throws `EmailNotConfiguredError` when there are none. */
  send(message: MailMessage): Promise<void>;
}

export interface MailServiceOptions {
  store: MailSettingsStore;
  audit: AuditLog;
  logger: Logger;
  /** The address people reach the hub at, named in the test message. */
  publicUrl: string;
  transports?: Readonly<Record<MailSettings['transport'], MailTransportFactory>>;
}

export function createMailService(options: MailServiceOptions): MailService {
  const { store, logger } = options;
  const audited = createAudited(options.audit, logger);
  const transports = options.transports ?? DEFAULT_TRANSPORTS;

  const view = async (): Promise<MailSettingsView | undefined> => {
    const saved = await store.get();
    if (saved === undefined) return undefined;
    if (saved.transport === 'smtp-oauth2')
      return {
        ...saved,
        ...OAUTH2_SERVERS[saved.provider],
        hasPassword: false,
        hasSecret: await store.hasOAuth2Secret(),
      };
    return { ...saved, hasPassword: await store.hasPassword(), hasSecret: false };
  };

  const transportFor = async () => {
    const saved = await store.get();
    if (saved === undefined) throw new EmailNotConfiguredError();
    const factory = transports[saved.transport];
    const secret =
      saved.transport === 'smtp-oauth2'
        ? await store.oauth2Secret()
        : saved.username === undefined
          ? undefined
          : await store.password();
    return { saved, transport: factory(saved, secret) };
  };

  return {
    settings: view,

    async save(input, ctx) {
      const before = await store.get();
      await audited(
        ctx,
        {
          action: 'settings.email-update',
          target: { type: 'settings', id: 'email' },
          details: {
            after:
              input.transport === 'smtp-oauth2'
                ? {
                    transport: input.transport,
                    provider: input.provider,
                    method: input.method,
                    mailbox: input.mailbox,
                    fromAddress: input.fromAddress,
                    secretChanged:
                      input.clientSecret !== undefined ||
                      input.refreshToken !== undefined ||
                      input.serviceAccountKey !== undefined,
                  }
                : {
                    transport: input.transport,
                    host: input.host,
                    port: input.port,
                    security: input.security,
                    fromAddress: input.fromAddress,
                    login: input.username != null,
                    caCertificate: input.caCertificate != null,
                    ...(input.acknowledgeUnencrypted === true && { acknowledgedUnencrypted: true }),
                    passwordChanged: input.password !== undefined,
                  },
            ...(before?.transport === 'smtp' && {
              before: { host: before.host, port: before.port },
            }),
          },
        },
        () => store.save(input, ctx.actor),
      );
      return (await view()) as MailSettingsView;
    },

    async remove(ctx) {
      if ((await store.get()) === undefined) return false;
      await audited(
        ctx,
        { action: 'settings.email-remove', target: { type: 'settings', id: 'email' } },
        () => store.remove(),
      );
      return true;
    },

    async test(to, ctx) {
      const { saved, transport } = await transportFor();
      return audited(
        ctx,
        {
          action: 'settings.email-test',
          target: { type: 'settings', id: 'email' },
          details: { to },
        },
        async (): Promise<MailTestResult> => {
          // The result is kept with the settings it was for, and a failure to keep it never changes the answer.
          const remember = async (result: { ok: boolean; error?: MailFailure }) => {
            try {
              await store.recordTest(
                {
                  ok: result.ok,
                  by: ctx.actor,
                  at: new Date(),
                  to,
                  ...(result.error !== undefined && { error: result.error }),
                },
                saved.updatedAt,
              );
            } catch (err) {
              logger.warn({ err }, 'could not record the result of the test email');
            }
          };
          try {
            await transport.send(
              withSignature(
                renderTestMessage({ to, hubUrl: options.publicUrl, sentBy: ctx.actor }),
              ),
              {
                address: saved.fromAddress,
                ...(saved.fromName !== undefined && { name: saved.fromName }),
              },
            );
            await remember({ ok: true });
            return { ok: true };
          } catch (error) {
            const failure = describeFailure(error).failure;
            logger.warn({ code: failure.code }, 'test email could not be sent');
            await remember({ ok: false, error: failure });
            return { ok: false, error: failure };
          }
        },
      );
    },

    async send(message) {
      const { saved, transport } = await transportFor();
      await transport.send(withSignature(message), {
        address: saved.fromAddress,
        ...(saved.fromName !== undefined && { name: saved.fromName }),
      });
    },
  };
}
