import { rootCertificates } from 'node:tls';
import { createTransport } from 'nodemailer';
import { pemBlocks } from './certificates.js';
import type { TokenSource } from './oauth2.js';
import { isPrivateMailAddress, resolveMailAddresses, type Resolver } from './host-policy.js';
import {
  MailSendError,
  type MailFailure,
  type MailMessage,
  type MailSender,
  type MailTransport,
  type SmtpSettings,
} from './types.js';

/** Connection and each wait for the server give up after this long. */
export const MAIL_TIMEOUT_MS = 10_000;
const MAX_REASON = 200;

/** Waits between the tries of one send: three tries in all, about four seconds of waiting. */
export const MAIL_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

export interface SmtpOptions {
  resolve?: Resolver;
  timeoutMs?: number;
  /** The waits between tries, for tests. Its length is the number of retries. */
  retryDelaysMs?: readonly number[];
  /** Sign in with a token (XOAUTH2) as `user`, instead of a password. */
  oauth?: { user: string; tokens: TokenSource };
}

/**
 * Whether trying again can help: the server could not be reached, or it said "try later" (a 4xx
 * answer, such as 450 from greylisting or 421 from a busy server). Never a refused login or
 * recipient (5xx), a certificate problem, or a wait that ran out, which is not repeated because the
 * server may have taken the message.
 */
export function isTemporaryFailure(error: MailSendError): boolean {
  if (error.failure.code === 'MAIL_CONNECTION_FAILED') return true;
  const cause: unknown = error.cause;
  const code =
    typeof cause === 'object' && cause !== null && 'responseCode' in cause
      ? (cause as { responseCode?: unknown }).responseCode
      : undefined;
  return typeof code === 'number' && code >= 400 && code < 500;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** The SMTP transport, on nodemailer. */
export function createSmtpTransport(
  settings: SmtpSettings,
  password: string | undefined,
  options: SmtpOptions = {},
): MailTransport {
  const timeout = options.timeoutMs ?? MAIL_TIMEOUT_MS;
  // The company's authority is trusted beside the system's, for this connection only. The check
  // itself is never switched off.
  const ca =
    settings.caCertificate === undefined
      ? undefined
      : [...rootCertificates, ...pemBlocks(settings.caCertificate)];

  const open = (address: string, accessToken?: string) =>
    createTransport({
      host: address,
      port: settings.port,
      secure: settings.security === 'tls',
      requireTLS: settings.security === 'starttls',
      ignoreTLS: settings.security === 'none',
      // The certificate is checked against the name the admin gave, not the address we connect to.
      tls: {
        servername: settings.host,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ...(ca !== undefined && { ca }),
      },
      ...(accessToken !== undefined && options.oauth !== undefined
        ? { auth: { type: 'OAuth2' as const, user: options.oauth.user, accessToken } }
        : settings.username !== undefined &&
          password !== undefined && { auth: { user: settings.username, pass: password } }),
      connectionTimeout: timeout,
      greetingTimeout: timeout,
      socketTimeout: timeout,
      disableFileAccess: true,
      disableUrlAccess: true,
    });

  // A name can resolve to several addresses (`localhost` is `::1` and `127.0.0.1`), and the server
  // may listen on only one. Not being able to connect to one moves on to the next; anything the
  // server itself answered (a refused login, a refused recipient) is final, so a login is never
  // tried against a second server.
  const withTransport = async <T>(use: (t: ReturnType<typeof open>) => Promise<T>): Promise<T> => {
    const addresses = await resolveMailAddresses(settings.host, options.resolve);
    // Without encryption only this machine or a private network is reachable, checked on every
    // connection because a name can change its answer after it was saved.
    if (settings.security === 'none' && !addresses.every(isPrivateMailAddress))
      throw new MailSendError({
        code: 'MAIL_HOST_NOT_ALLOWED',
        message:
          'Without encryption the mail server must be on this machine or a private network, and that name does not resolve to one',
      });
    let last: MailSendError | undefined;
    // A token the server refuses is replaced once, in case it was cancelled before it expired.
    let renewed = false;
    for (let index = 0; index < addresses.length; index += 1) {
      const address = addresses[index] ?? '';
      const accessToken =
        options.oauth === undefined ? undefined : await options.oauth.tokens.token();
      const transport = open(address, accessToken);
      try {
        return await use(transport);
      } catch (error) {
        const failure = describeFailure(error);
        if (
          failure.failure.code === 'MAIL_AUTH_FAILED' &&
          options.oauth !== undefined &&
          !renewed
        ) {
          renewed = true;
          options.oauth.tokens.invalidate();
          index -= 1;
          continue;
        }
        if (
          failure.failure.code !== 'MAIL_CONNECTION_FAILED' &&
          failure.failure.code !== 'MAIL_TIMEOUT'
        )
          throw failure;
        last = failure;
      } finally {
        transport.close();
      }
    }
    throw (
      last ??
      new MailSendError({
        code: 'MAIL_CONNECTION_FAILED',
        message: 'Could not connect to the mail server',
      })
    );
  };

  // Retried inside the request and not queued, so nothing that holds a temporary password is kept
  // between tries: a send that still fails leaves nothing behind (see the users service).
  const delays = options.retryDelaysMs ?? MAIL_RETRY_DELAYS_MS;
  const sendWithRetry = async (message: MailMessage, from: MailSender): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await withTransport(async (transport) => {
          await transport.sendMail({
            from:
              from.name === undefined ? from.address : { name: from.name, address: from.address },
            to: message.to,
            subject: message.subject,
            text: message.text,
            html: message.html,
          });
        });
        return;
      } catch (error) {
        const failure = describeFailure(error);
        const delay = delays[attempt];
        if (delay === undefined || !isTemporaryFailure(failure)) {
          if (attempt === 0) throw failure;
          throw new MailSendError(
            {
              code: failure.failure.code,
              message: `${failure.failure.message} (tried ${String(attempt + 1)} times)`,
            },
            { cause: failure.cause },
          );
        }
        await wait(delay);
      }
    }
  };

  return {
    send: sendWithRetry,

    verify: () =>
      withTransport(async (transport) => {
        await transport.verify();
      }),
  };
}

interface NodemailerError {
  code?: unknown;
  responseCode?: unknown;
  response?: unknown;
  command?: unknown;
}

/** A failure in words that are safe to show: the kind of problem and the server's own short answer. */
export function describeFailure(error: unknown): MailSendError {
  if (error instanceof MailSendError) return error;
  const e = (typeof error === 'object' && error !== null ? error : {}) as NodemailerError;
  const code = typeof e.code === 'string' ? e.code : '';
  const smtp =
    typeof e.responseCode === 'number' && typeof e.response === 'string'
      ? ` (${String(e.responseCode)} ${shorten(e.response)})`
      : '';

  let failure: MailFailure;
  if (code === 'EAUTH' || e.responseCode === 535 || e.responseCode === 534)
    failure = {
      code: 'MAIL_AUTH_FAILED',
      message: `The mail server refused the username or password${smtp}`,
    };
  else if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT')
    failure = { code: 'MAIL_TIMEOUT', message: 'The mail server did not answer in time' };
  else if (
    code === 'ETLS' ||
    /certificate|TLS|SSL|self.signed/i.test(`${code} ${errorMessage(error)}`)
  )
    failure = {
      code: 'MAIL_TLS_FAILED',
      message: `The secure connection to the mail server could not be set up: ${tlsReason(`${code} ${errorMessage(error)}`)}`,
    };
  else if (code === 'EENVELOPE' || code === 'EMESSAGE' || typeof e.responseCode === 'number')
    failure = {
      code: 'MAIL_REJECTED',
      message: `The mail server did not accept the message${smtp}`,
    };
  else if (code === 'ECONNECTION' || code === 'ESOCKET' || /^E[A-Z]+$/.test(code))
    failure = {
      code: 'MAIL_CONNECTION_FAILED',
      message: 'Could not connect to the mail server (check the host and port)',
    };
  else failure = { code: 'MAIL_FAILED', message: 'The message could not be sent' };
  return new MailSendError(failure, { cause: error });
}

/** The certificate problem in a fixed phrase: what the admin can act on, never the raw error text. */
function tlsReason(text: string): string {
  if (/expired/i.test(text)) return 'the server certificate has expired';
  if (/altname|hostname|not in the cert/i.test(text))
    return 'the server certificate is not for this host name';
  if (
    /self.signed|unable to verify|unable to get (local )?issuer|UNABLE_TO|SELF_SIGNED/i.test(text)
  )
    return 'the server certificate was not issued by a trusted authority (if your company has its own, add its certificate in the email settings)';
  return 'check the security mode and the certificate';
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : '');

/** The first line of a server answer, without control characters. */
function shorten(response: string): string {
  const line = response.split(/\r?\n/)[0] ?? '';
  return Array.from(line)
    .filter((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f)
    .join('')
    .slice(0, MAX_REASON);
}
