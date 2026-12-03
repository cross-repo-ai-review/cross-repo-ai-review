import { AppError } from '../lib/errors.js';

/** A message to one person. Both bodies are built by `templates.ts`; every inserted value is escaped there. */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Who the hub sends as. */
export interface MailSender {
  address: string;
  name?: string;
}

/**
 * How the hub sends email. SMTP is the first transport; a contributor adds another (SendGrid,
 * Amazon SES, Microsoft Graph, ...) by implementing this and registering a factory in
 * `registry.ts`, without changing anything else.
 */
export interface MailTransport {
  /** Sends one message. Throws `MailSendError` with a short, safe reason when it cannot. */
  send(message: MailMessage, from: MailSender): Promise<void>;
  /** Connects and authenticates without sending anything. Throws `MailSendError` when it cannot. */
  verify(): Promise<void>;
}

/** What an admin saves for the SMTP transport. The password is kept elsewhere, encrypted. */
export interface SmtpSettings {
  transport: 'smtp';
  host: string;
  port: number;
  /**
   * `starttls` upgrades a plain connection, `tls` is encrypted from the start, `none` is for this
   * machine, or for a private-network address after an admin acknowledged it.
   */
  security: 'starttls' | 'tls' | 'none';
  username?: string;
  fromAddress: string;
  fromName?: string;
  /** PEM of the company's own certificate authority, trusted for this connection beside the system's. */
  caCertificate?: string;
  /** Who acknowledged sending without encryption to a private address, and when. */
  unencryptedAcknowledgedBy?: string;
  unencryptedAcknowledgedAt?: Date;
}

/** Sign-in to Microsoft 365 or Google by OAuth2. The server is fixed per provider. */
export interface OAuth2Settings {
  transport: 'smtp-oauth2';
  provider: 'microsoft' | 'google';
  method: 'client-credentials' | 'refresh-token' | 'service-account';
  /** The account the hub signs in as. */
  mailbox: string;
  tenantId?: string;
  clientId?: string;
  serviceAccountEmail?: string;
  fromAddress: string;
  fromName?: string;
}

export type MailSettings = SmtpSettings | OAuth2Settings;

/**
 * The last send-test-email against the saved settings: whether it passed, who ran it and when, where
 * it went and, for a failure, why in the words the admin is shown. Saving the settings clears it, so
 * it always says how these settings did, never how an older version did.
 */
export interface LastMailTest {
  ok: boolean;
  by: string;
  at: Date;
  to: string;
  error?: MailFailure;
}

/**
 * Builds a transport from saved settings and the saved secret, if any: the password for `smtp`, and
 * for `smtp-oauth2` a JSON text with the client secret, refresh token or private key.
 */
export type MailTransportFactory = (
  settings: MailSettings,
  secret: string | undefined,
) => MailTransport;

/** Why a send failed, in words that are safe to show an admin: never a stack, a password or a message body. */
export interface MailFailure {
  code:
    | 'MAIL_CONNECTION_FAILED'
    | 'MAIL_TIMEOUT'
    | 'MAIL_TLS_FAILED'
    | 'MAIL_AUTH_FAILED'
    | 'MAIL_REJECTED'
    | 'MAIL_HOST_NOT_ALLOWED'
    | 'MAIL_OAUTH_FAILED'
    | 'MAIL_FAILED';
  message: string;
}

export class MailSendError extends AppError {
  readonly failure: MailFailure;

  constructor(failure: MailFailure, options?: ErrorOptions) {
    super('EMAIL_SEND_FAILED', failure.message, 502, options);
    this.failure = failure;
  }
}

export class UnencryptedNotAcknowledgedError extends AppError {
  constructor() {
    super(
      'MAIL_UNENCRYPTED_NOT_ACKNOWLEDGED',
      'Mail would be sent without encryption over the private network, so an admin must acknowledge that when saving',
      422,
    );
  }
}

export class EmailNotConfiguredError extends AppError {
  constructor() {
    super(
      'EMAIL_NOT_CONFIGURED',
      'Email is not set up: an admin must enter the mail server settings first',
      409,
    );
  }
}
