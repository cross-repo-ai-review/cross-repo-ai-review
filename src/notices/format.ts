import type { NoticeKind } from './webhook-url.js';

/** What a channel is told about one pull request (architecture: Notices to consumer owners). */
export interface Notice {
  /** The repo whose PR makes the change. */
  providerRepo: string;
  pr: number;
  /** The PR's address, built by the hub from the registered repo, never from the PR's own text. */
  prUrl: string;
  /** The repos of this channel that the PR breaks now. */
  consumers: { repo: string; uses: number; sites: { path: string; line: number }[] }[];
}

const MAX_SITES = 3;
const MAX_REPOS = 10;
const MAX_TEXT = 120;

/** Text that came from a repo or a PR: one line, cut, with nothing that can mention anyone or make a link. */
export function plain(text: string): string {
  // Control and format characters (zero-width, bidi marks) become spaces, then runs of space one.
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

const slackEscape = (text: string) =>
  plain(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('`', "'")
    .replaceAll('*', '∗')
    .replaceAll('_', '‗')
    .replaceAll('~', '∼');

/** Teams reads a small markdown in a text block: every character that means something is escaped. */
const teamsEscape = (text: string) => plain(text).replace(/([\\`*_{}[\]()#+\-.!|<>~@:])/g, '\\$1');

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/** `src/a.js:2, src/a.js:9, …`: the first places, with a dot when there are more. */
const places = (sites: Notice['consumers'][number]['sites'], escape: (text: string) => string) =>
  `${sites
    .slice(0, MAX_SITES)
    .map((s) => `${escape(s.path)}:${String(s.line)}`)
    .join(', ')}${sites.length > MAX_SITES ? ', …' : ''}`;

/** A Slack incoming webhook message. */
export function slackMessage(n: Notice): { text: string } {
  const uses = n.consumers.reduce((sum, c) => sum + c.uses, 0);
  const one = n.consumers.length === 1 ? n.consumers[0] : undefined;
  const lines = [
    `:red_circle: *Cross-repo review:* pull request #${String(n.pr)} in \`${slackEscape(n.providerRepo)}\` breaks ${plural(uses, 'use', 'uses')} in ${
      one === undefined
        ? `${String(n.consumers.length)} of your repos`
        : `your repo \`${slackEscape(one.repo)}\``
    }.`,
  ];
  if (one !== undefined) lines.push(`• ${places(one.sites, slackEscape)}`);
  else
    for (const c of n.consumers.slice(0, MAX_REPOS))
      lines.push(
        `• \`${slackEscape(c.repo)}\`: ${plural(c.uses, 'use', 'uses')} (${places(c.sites, slackEscape)})`,
      );
  if (n.consumers.length > MAX_REPOS)
    lines.push(`… and ${String(n.consumers.length - MAX_REPOS)} more repos.`);
  lines.push(`<${n.prUrl}|Open the pull request>`);
  return { text: lines.join('\n') };
}

/** A Teams message (an Adaptive Card, which the Workflows webhook and the Incoming Webhook connector take). */
export function teamsMessage(n: Notice) {
  const uses = n.consumers.reduce((sum, c) => sum + c.uses, 0);
  const one = n.consumers.length === 1 ? n.consumers[0] : undefined;
  const block = (text: string, extra: object = {}) => ({
    type: 'TextBlock',
    wrap: true,
    text,
    ...extra,
  });
  const body: unknown[] = [
    block(
      `Cross-repo review: pull request #${String(n.pr)} in ${teamsEscape(n.providerRepo)} breaks ${plural(uses, 'use', 'uses')} in ${
        one === undefined
          ? `${String(n.consumers.length)} of your repos`
          : `your repo ${teamsEscape(one.repo)}`
      }.`,
      { weight: 'Bolder' },
    ),
  ];
  if (one !== undefined) body.push(block(places(one.sites, teamsEscape)));
  else
    for (const c of n.consumers.slice(0, MAX_REPOS))
      body.push(
        block(
          `${teamsEscape(c.repo)}: ${plural(c.uses, 'use', 'uses')} (${places(c.sites, teamsEscape)})`,
        ),
      );
  if (n.consumers.length > MAX_REPOS)
    body.push(block(`… and ${String(n.consumers.length - MAX_REPOS)} more repos.`));
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body,
          actions: [{ type: 'Action.OpenUrl', title: 'Open the pull request', url: n.prUrl }],
        },
      },
    ],
  };
}

export const messageFor = (kind: NoticeKind, n: Notice): unknown =>
  kind === 'slack' ? slackMessage(n) : teamsMessage(n);

/** The test message an admin sends from Setup. */
export const TEST_NOTICE: Notice = {
  providerRepo: 'example-provider',
  pr: 1,
  prUrl: 'https://github.com',
  consumers: [{ repo: 'example-consumer', uses: 1, sites: [{ path: 'src/App.jsx', line: 1 }] }],
};
