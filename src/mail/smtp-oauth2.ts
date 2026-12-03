import type { Resolver } from './host-policy.js';
import {
  createTokenSource,
  loginHint,
  OAUTH2_SERVERS,
  parseSecret,
  type TokenDeps,
} from './oauth2.js';
import { createSmtpTransport } from './smtp.js';
import {
  MailSendError,
  type MailMessage,
  type MailSender,
  type MailTransport,
  type OAuth2Settings,
  type SmtpSettings,
} from './types.js';

export interface OAuth2TransportOptions extends TokenDeps {
  resolve?: Resolver;
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  /** Another server, for tests only. The hub never takes this from the settings. */
  server?: Pick<SmtpSettings, 'host' | 'port' | 'security'>;
}

/**
 * The SMTP transport signed in with a token: the same connection, address checks,
 * certificate checks and retries as `smtp`, to the provider's fixed server. A login the server
 * refuses is explained for the provider, since that is where most setup mistakes show.
 */
export function createOAuth2Transport(
  settings: OAuth2Settings,
  secretText: string | undefined,
  options: OAuth2TransportOptions = {},
): MailTransport {
  const tokens = createTokenSource(settings, parseSecret(secretText), options);
  const server = options.server ?? OAUTH2_SERVERS[settings.provider];
  const smtp = createSmtpTransport(
    {
      transport: 'smtp',
      ...server,
      fromAddress: settings.fromAddress,
      ...(settings.fromName !== undefined && { fromName: settings.fromName }),
    },
    undefined,
    {
      oauth: { user: settings.mailbox, tokens },
      ...(options.resolve !== undefined && { resolve: options.resolve }),
      ...(options.retryDelaysMs !== undefined && { retryDelaysMs: options.retryDelaysMs }),
      ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    },
  );

  const explained = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof MailSendError && error.failure.code === 'MAIL_AUTH_FAILED')
        throw new MailSendError(
          { code: 'MAIL_AUTH_FAILED', message: loginHint(settings) },
          { cause: error },
        );
      throw error;
    }
  };

  return {
    send: (message: MailMessage, from: MailSender) => explained(() => smtp.send(message, from)),
    verify: () => explained(() => smtp.verify()),
  };
}
