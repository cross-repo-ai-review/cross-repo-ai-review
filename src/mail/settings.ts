import { isIP } from 'node:net';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { ValidationError } from '../lib/errors.js';
import type { SecretStore } from '../secrets/store.js';
import { checkCaCertificates } from './certificates.js';
import {
  isBlockedMailAddress,
  isLoopbackHost,
  isPrivateMailAddress,
  isValidMailHost,
  resolveWithDns,
  type Resolver,
} from './host-policy.js';
import { checkOAuth2Input, type OAuth2Input } from './oauth2-settings.js';
import { parseSecret, type OAuth2Identity } from './oauth2.js';
import {
  UnencryptedNotAcknowledgedError,
  type LastMailTest,
  type MailFailure,
  type OAuth2Settings,
  type SmtpSettings,
} from './types.js';

/** Where the mail server's password is kept: encrypted, write-only (Security, Email settings). */
export const MAIL_PASSWORD_SECRET = 'mail-smtp';
/** Where the OAuth2 secret is kept (a JSON text), encrypted and write-only. */
export const MAIL_OAUTH2_SECRET = 'mail-oauth2';
const DOCUMENT_ID = 'email';

const lastTestSchema = z.object({
  ok: z.boolean(),
  by: z.string().min(1).max(200),
  at: z.date(),
  to: z.string().min(3).max(320),
  code: z.string().max(40).optional(),
  message: z.string().max(500).optional(),
});

const smtpDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  _id: z.literal(DOCUMENT_ID),
  transport: z.literal('smtp'),
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65_535),
  security: z.enum(['starttls', 'tls', 'none']),
  username: z.string().min(1).max(255).optional(),
  fromAddress: z.string().min(3).max(320),
  fromName: z.string().min(1).max(100).optional(),
  caCertificate: z.string().min(1).max(65_536).optional(),
  unencryptedAcknowledgedBy: z.string().min(1).max(200).optional(),
  unencryptedAcknowledgedAt: z.date().optional(),
  lastTest: lastTestSchema.optional(),
  updatedAt: z.date(),
  updatedBy: z.string().max(200),
});

const oauth2DocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  _id: z.literal(DOCUMENT_ID),
  transport: z.literal('smtp-oauth2'),
  provider: z.enum(['microsoft', 'google']),
  method: z.enum(['client-credentials', 'refresh-token', 'service-account']),
  mailbox: z.string().min(3).max(320),
  tenantId: z.string().min(1).max(100).optional(),
  clientId: z.string().min(1).max(200).optional(),
  serviceAccountEmail: z.string().min(3).max(320).optional(),
  fromAddress: z.string().min(3).max(320),
  fromName: z.string().min(1).max(100).optional(),
  lastTest: lastTestSchema.optional(),
  updatedAt: z.date(),
  updatedBy: z.string().max(200),
});

export const mailSettingsDocSchema = z.discriminatedUnion('transport', [
  smtpDocSchema,
  oauth2DocSchema,
]);

type Stamp = { updatedAt: Date; updatedBy: string; lastTest?: LastMailTest };
export type SmtpRecord = SmtpSettings & Stamp;
export type OAuth2Record = OAuth2Settings & Stamp;
export type MailSettingsRecord = SmtpRecord | OAuth2Record;

export type MailSettingsInput = SmtpInput | OAuth2Input;

/** What an admin sends. `username: null` means no login; a missing `password` keeps the saved one. */
export interface SmtpInput {
  transport: 'smtp';
  host: string;
  port: number;
  security: 'starttls' | 'tls' | 'none';
  username?: string | null;
  password?: string;
  fromAddress: string;
  fromName?: string | null;
  /** A company's own certificate authority (PEM). `null` or absent means none. */
  caCertificate?: string | null;
  /** Needed to send without encryption to a private-network server. */
  acknowledgeUnencrypted?: boolean;
}

export class MailSettingsStore {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    private readonly resolve: Resolver = resolveWithDns,
  ) {}

  async get(): Promise<MailSettingsRecord | undefined> {
    const found = await this.collection().findOne({ _id: DOCUMENT_ID as never });
    if (found === null) return undefined;
    const doc = mailSettingsDocSchema.parse(found);
    if (doc.transport === 'smtp-oauth2') return oauth2RecordOf(doc);
    return {
      transport: doc.transport,
      host: doc.host,
      port: doc.port,
      security: doc.security,
      ...(doc.username !== undefined && { username: doc.username }),
      fromAddress: doc.fromAddress,
      ...(doc.fromName !== undefined && { fromName: doc.fromName }),
      ...(doc.caCertificate !== undefined && { caCertificate: doc.caCertificate }),
      ...(doc.unencryptedAcknowledgedBy !== undefined && {
        unencryptedAcknowledgedBy: doc.unencryptedAcknowledgedBy,
      }),
      ...(doc.unencryptedAcknowledgedAt !== undefined && {
        unencryptedAcknowledgedAt: doc.unencryptedAcknowledgedAt,
      }),
      ...(doc.lastTest !== undefined && { lastTest: lastTestOf(doc.lastTest) }),
      updatedAt: doc.updatedAt,
      updatedBy: doc.updatedBy,
    };
  }

  async hasPassword(): Promise<boolean> {
    return (await this.secrets.info(MAIL_PASSWORD_SECRET)) !== undefined;
  }

  /** Whether the OAuth2 secret is saved. */
  async hasOAuth2Secret(): Promise<boolean> {
    return (await this.secrets.info(MAIL_OAUTH2_SECRET)) !== undefined;
  }

  /** The saved password, for the code that connects. Never returned by the API. */
  async password(): Promise<string | undefined> {
    return (await this.hasPassword()) ? this.secrets.get(MAIL_PASSWORD_SECRET) : undefined;
  }

  /** The saved OAuth2 secret (a JSON text), for the code that connects. Never returned by the API. */
  async oauth2Secret(): Promise<string | undefined> {
    return (await this.hasOAuth2Secret()) ? this.secrets.get(MAIL_OAUTH2_SECRET) : undefined;
  }

  /** Replaces the settings with either transport. Changing transport removes the other one's secret. */
  save(input: SmtpInput, actor: string): Promise<SmtpRecord>;
  save(input: OAuth2Input, actor: string): Promise<OAuth2Record>;
  save(input: MailSettingsInput, actor: string): Promise<MailSettingsRecord>;
  async save(input: MailSettingsInput, actor: string): Promise<MailSettingsRecord> {
    if (input.transport === 'smtp-oauth2') return this.saveOAuth2(input, actor);
    return this.saveSmtp(input, actor);
  }

  private async saveOAuth2(input: OAuth2Input, actor: string): Promise<OAuth2Record> {
    const before = await this.get();
    const savedIdentity: OAuth2Identity | undefined =
      before?.transport === 'smtp-oauth2' ? before : undefined;
    const savedSecret = savedIdentity === undefined ? undefined : await this.oauth2Secret();
    const checked = checkOAuth2Input(
      input,
      savedIdentity === undefined
        ? undefined
        : { identity: savedIdentity, secret: parseSecret(savedSecret) },
    );
    if (checked.problems.length > 0) throw new ValidationError(checked.problems);

    // The secret goes in first, so a missing encryption key stops the save before anything changes.
    await this.secrets.put(MAIL_OAUTH2_SECRET, JSON.stringify(checked.secret), {
      metadata: { kind: 'mail-oauth2' },
      actor,
    });
    await this.secrets.remove(MAIL_PASSWORD_SECRET);

    const { identity } = checked;
    const doc = mailSettingsDocSchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      _id: DOCUMENT_ID,
      transport: 'smtp-oauth2',
      provider: identity.provider,
      method: identity.method,
      mailbox: identity.mailbox,
      ...(identity.tenantId !== undefined && { tenantId: identity.tenantId }),
      ...(identity.clientId !== undefined && { clientId: identity.clientId }),
      ...(identity.serviceAccountEmail !== undefined && {
        serviceAccountEmail: identity.serviceAccountEmail,
      }),
      fromAddress: input.fromAddress.trim(),
      ...(input.fromName != null && { fromName: input.fromName }),
      updatedAt: new Date(),
      updatedBy: actor.slice(0, 200),
    });
    await this.collection().replaceOne({ _id: DOCUMENT_ID as never }, doc, { upsert: true });
    return (await this.get()) as OAuth2Record;
  }

  /**
   * Replaces the settings. The password goes in first, so a missing encryption key stops the save
   * before anything changes. A login needs a password (given now or saved before); no login removes
   * a saved one.
   */
  private async saveSmtp(input: SmtpInput, actor: string): Promise<SmtpRecord> {
    const host = input.host.trim().toLowerCase();
    const problems: string[] = [];
    if (!isValidMailHost(host))
      problems.push('host: give a host name or address, not a URL, port or path');
    else if (isBlockedMailAddress(host))
      problems.push('host: link-local and metadata addresses are not allowed');
    const unencryptedOffMachine = input.security === 'none' && !isLoopbackHost(host);
    if (unencryptedOffMachine && problems.length === 0 && !(await this.isPrivate(host)))
      problems.push(
        'security: "none" (no encryption) is only for a mail server on this machine or on a private network',
      );
    let caCertificate: string | undefined;
    if (input.caCertificate != null) {
      const checked = checkCaCertificates(input.caCertificate);
      if (checked.ok) caCertificate = checked.pem;
      else problems.push(checked.problem);
    }
    const username = input.username ?? undefined;
    if (username === undefined && input.password !== undefined)
      problems.push('password: give a username too, or leave the password out');
    if (problems.length > 0) throw new ValidationError(problems);

    // The acknowledgement is for this server: it carries over only while the host and the mode stay.
    const found = unencryptedOffMachine ? await this.get() : undefined;
    const before = found?.transport === 'smtp' ? found : undefined;
    const kept =
      before?.security === 'none' && before.host === host
        ? before.unencryptedAcknowledgedBy !== undefined &&
          before.unencryptedAcknowledgedAt !== undefined
          ? { by: before.unencryptedAcknowledgedBy, at: before.unencryptedAcknowledgedAt }
          : undefined
        : undefined;
    const acknowledged = unencryptedOffMachine
      ? input.acknowledgeUnencrypted === true
        ? { by: actor.slice(0, 200), at: new Date() }
        : kept
      : undefined;
    if (unencryptedOffMachine && acknowledged === undefined)
      throw new UnencryptedNotAcknowledgedError();

    if (username !== undefined) {
      if (input.password === undefined && !(await this.hasPassword()))
        throw new ValidationError(['password: a username needs a password']);
      if (input.password !== undefined)
        await this.secrets.put(MAIL_PASSWORD_SECRET, input.password, {
          metadata: { kind: 'mail-password' },
          actor,
        });
    } else {
      await this.secrets.remove(MAIL_PASSWORD_SECRET);
    }
    await this.secrets.remove(MAIL_OAUTH2_SECRET);

    const doc = mailSettingsDocSchema.parse({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      _id: DOCUMENT_ID,
      transport: input.transport,
      host,
      port: input.port,
      security: input.security,
      ...(username !== undefined && { username }),
      fromAddress: input.fromAddress.trim(),
      ...(input.fromName != null && { fromName: input.fromName }),
      ...(caCertificate !== undefined && { caCertificate }),
      ...(acknowledged !== undefined && {
        unencryptedAcknowledgedBy: acknowledged.by,
        unencryptedAcknowledgedAt: acknowledged.at,
      }),
      updatedAt: new Date(),
      updatedBy: actor.slice(0, 200),
    });
    await this.collection().replaceOne({ _id: DOCUMENT_ID as never }, doc, { upsert: true });
    return (await this.get()) as SmtpRecord;
  }

  /**
   * Keeps what the last test of these settings said. `settingsAt` is the `updatedAt` of the settings
   * the test ran against: if they were saved again while it ran, the result is for settings that
   * are gone, and nothing is recorded. Returns whether it was recorded.
   */
  async recordTest(test: LastMailTest, settingsAt: Date): Promise<boolean> {
    const doc = lastTestSchema.parse({
      ok: test.ok,
      by: test.by.slice(0, 200),
      at: test.at,
      to: test.to,
      ...(test.error !== undefined && {
        code: test.error.code,
        message: test.error.message.slice(0, 500),
      }),
    });
    const result = await this.collection().updateOne(
      { _id: DOCUMENT_ID as never, updatedAt: settingsAt },
      { $set: { lastTest: doc } },
    );
    return result.modifiedCount === 1;
  }

  /** Removes the settings and the saved password. Returns whether there were settings. */
  async remove(): Promise<boolean> {
    await this.secrets.remove(MAIL_PASSWORD_SECRET);
    await this.secrets.remove(MAIL_OAUTH2_SECRET);
    const { deletedCount } = await this.collection().deleteOne({ _id: DOCUMENT_ID as never });
    return deletedCount === 1;
  }

  /** Whether the host is a private-network address, or a name that resolves only to such addresses. */
  private async isPrivate(host: string): Promise<boolean> {
    const addresses = isIP(host) !== 0 ? [host] : await this.resolve(host).catch(() => []);
    return addresses.length > 0 && addresses.every(isPrivateMailAddress);
  }

  private collection() {
    return this.db.collection(COLLECTIONS.mailSettings);
  }
}

function oauth2RecordOf(doc: z.infer<typeof oauth2DocSchema>): MailSettingsRecord {
  const settings: OAuth2Settings = {
    transport: 'smtp-oauth2',
    provider: doc.provider,
    method: doc.method,
    mailbox: doc.mailbox,
    ...(doc.tenantId !== undefined && { tenantId: doc.tenantId }),
    ...(doc.clientId !== undefined && { clientId: doc.clientId }),
    ...(doc.serviceAccountEmail !== undefined && { serviceAccountEmail: doc.serviceAccountEmail }),
    fromAddress: doc.fromAddress,
    ...(doc.fromName !== undefined && { fromName: doc.fromName }),
  };
  return {
    ...settings,
    ...(doc.lastTest !== undefined && { lastTest: lastTestOf(doc.lastTest) }),
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
  };
}

function lastTestOf(doc: z.infer<typeof lastTestSchema>): LastMailTest {
  return {
    ok: doc.ok,
    by: doc.by,
    at: doc.at,
    to: doc.to,
    ...(doc.code !== undefined &&
      doc.message !== undefined && {
        error: { code: doc.code as MailFailure['code'], message: doc.message },
      }),
  };
}
