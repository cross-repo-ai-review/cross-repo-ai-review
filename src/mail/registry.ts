import { createOAuth2Transport } from './smtp-oauth2.js';
import { createSmtpTransport } from './smtp.js';
import type { MailSettings, MailTransportFactory } from './types.js';

/**
 * The transports the hub can send with, by the `transport` id saved in the settings. Adding one is a
 * new file next to `smtp.ts`, a variant of `MailSettings`, and one line here (CONTRIBUTING: Adding
 * an email transport).
 */
export const DEFAULT_TRANSPORTS: Readonly<Record<MailSettings['transport'], MailTransportFactory>> =
  {
    smtp: (settings, password) => {
      if (settings.transport !== 'smtp') throw new Error('not SMTP settings');
      return createSmtpTransport(settings, password);
    },
    'smtp-oauth2': (settings, secret) => {
      if (settings.transport !== 'smtp-oauth2') throw new Error('not OAuth2 settings');
      return createOAuth2Transport(settings, secret);
    },
  };
