import { describe, expect, it } from 'vitest';
import { plain, slackMessage, teamsMessage, type Notice } from '../../src/notices/format.js';

const notice = (over: Partial<Notice> = {}): Notice => ({
  providerRepo: 'host',
  pr: 12,
  prUrl: 'https://github.com/acme/host/pull/12',
  consumers: [
    {
      repo: 'cart',
      uses: 4,
      sites: [
        { path: 'src/App.jsx', line: 2 },
        { path: 'src/Page.jsx', line: 9 },
        { path: 'src/Page.jsx', line: 30 },
        { path: 'src/Other.jsx', line: 1 },
      ],
    },
  ],
  ...over,
});

describe('the Slack message', () => {
  it('says what breaks, where, and links the pull request', () => {
    const { text } = slackMessage(notice());
    expect(text).toContain('pull request #12 in `host` breaks 4 uses in your repo `cart`.');
    // One repo is named once, in the headline, and the bullet is only the places.
    expect(text).toContain('• src/App.jsx:2, src/Page.jsx:9, src/Page.jsx:30, …');
    expect(text).not.toContain('`cart`: 4 uses');
    expect(text).toContain('<https://github.com/acme/host/pull/12|Open the pull request>');
  });

  it('cannot be made to mention anyone or to carry a link of its own, whatever a repo is called', () => {
    const evil = '<!channel> <@U123> <https://evil.example|click> `x` *b* ~s~ _i_';
    const { text } = slackMessage(
      notice({
        providerRepo: evil,
        consumers: [{ repo: evil, uses: 1, sites: [{ path: evil, line: 1 }] }],
      }),
    );
    expect(text).not.toContain('<!channel>');
    expect(text).not.toContain('<@U123>');
    expect(text).not.toContain('<https://evil.example');
    // The only angle-bracketed link is the one the hub built.
    expect(text.match(/<[^>]*\|/g)).toEqual(['<https://github.com/acme/host/pull/12|']);
  });

  it('lists each repo when a message is about several (kept for a channel shared by repos)', () => {
    const { text } = slackMessage(
      notice({
        consumers: [
          { repo: 'cart', uses: 2, sites: [{ path: 'a.js', line: 1 }] },
          { repo: 'catalog', uses: 1, sites: [{ path: 'b.js', line: 2 }] },
        ],
      }),
    );
    expect(text).toContain('breaks 3 uses in 2 of your repos.');
    expect(text).toContain('`cart`: 2 uses (a.js:1)');
    expect(text).toContain('`catalog`: 1 use (b.js:2)');
  });

  it('keeps a long list short', () => {
    const consumers = Array.from({ length: 14 }, (_, i) => ({
      repo: `r${String(i)}`,
      uses: 1,
      sites: [{ path: 'a.js', line: 1 }],
    }));
    const { text } = slackMessage(notice({ consumers }));
    expect(text).toContain('… and 4 more repos.');
    expect(text.split('\n').length).toBeLessThan(16);
  });
});

describe('the Teams message', () => {
  it('is an adaptive card with the text blocks and one button to the pull request', () => {
    const card = teamsMessage(notice()).attachments[0]?.content as {
      body: { text: string }[];
      actions: { url: string; type: string }[];
    };
    expect(card.body[0]?.text).toContain(
      'pull request #12 in host breaks 4 uses in your repo cart',
    );
    expect(card.actions).toEqual([
      {
        type: 'Action.OpenUrl',
        title: 'Open the pull request',
        url: 'https://github.com/acme/host/pull/12',
      },
    ]);
  });

  it('escapes the markdown a repo name could carry, so it cannot make a link or a mention', () => {
    const card = JSON.stringify(
      teamsMessage(
        notice({
          consumers: [{ repo: '[click](https://evil.example) <at>x</at>', uses: 1, sites: [] }],
        }),
      ),
    );
    expect(card).not.toContain('[click](https://evil.example)');
    expect(card).toContain('\\\\[click\\\\]\\\\(https');
    expect(card).not.toContain('<at>');
  });
});

describe('text that came from a repo', () => {
  it('is one short line without control or invisible characters', () => {
    expect(plain('a\nb\u0000c‮d​e   f')).toBe('a b c d e f');
    expect(plain('x'.repeat(500))).toHaveLength(120);
  });
});
