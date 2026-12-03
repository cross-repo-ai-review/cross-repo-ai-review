import { ValidationError } from '../lib/errors.js';

export const NOTICE_KINDS = ['slack', 'teams'] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/**
 * The hosts a webhook may point at (architecture: Notices to consumer owners). The hub posts to an
 * address an admin typed, so it is held to the services' own hosts: a webhook can never be made to
 * reach an internal address, and the redirects are never followed.
 */
const HOSTS: Record<NoticeKind, readonly RegExp[]> = {
  slack: [/^hooks\.slack\.com$/, /^hooks\.slack-gov\.com$/],
  teams: [
    /^[a-z0-9-]+\.webhook\.office\.com$/,
    /^[a-z0-9.-]+\.logic\.azure\.com$/,
    /^[a-z0-9.-]+\.api\.powerplatform\.com$/,
  ],
};

/** The checked webhook address, or why it is not allowed. Never put the address itself in an error. */
export function checkWebhookUrl(kind: NoticeKind, text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError(['webhookUrl: not a web address']);
  }
  if (url.protocol !== 'https:')
    throw new ValidationError(['webhookUrl: it must be an https address']);
  if (url.username !== '' || url.password !== '')
    throw new ValidationError(['webhookUrl: it must not carry a user name or a password']);
  if (url.port !== '' && url.port !== '443')
    throw new ValidationError(['webhookUrl: it must use the default https port']);
  const host = url.hostname.toLowerCase();
  if (!HOSTS[kind].some((re) => re.test(host)))
    throw new ValidationError([
      `webhookUrl: a ${kind === 'slack' ? 'Slack' : 'Microsoft Teams'} webhook address is expected (${kind === 'slack' ? 'hooks.slack.com' : 'webhook.office.com, logic.azure.com or api.powerplatform.com'})`,
    ]);
  return url;
}
