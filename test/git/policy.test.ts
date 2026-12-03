import { describe, expect, it } from 'vitest';
import { cloneRepo } from '../../src/git/clone.js';
import { checkPromptUrl, checkRepoUrl, isInternalHost } from '../../src/git/policy.js';

const policy = { allowedGitHosts: ['github.com', 'gitlab.corp.example'] };

describe('checkRepoUrl', () => {
  it.each([
    'https://github.com/acme/host.git',
    'https://GitHub.com/acme/host',
    'git@github.com:acme/host.git',
    'ssh://git@gitlab.corp.example/acme/host.git',
  ])('accepts %s', (url) => {
    expect(checkRepoUrl(url, policy).url).toBe(url);
  });

  it.each([
    ['https://evil.example/acme/host.git', 'evil.example'],
    ['git@bitbucket.org:acme/host.git', 'bitbucket.org'],
    // Look-alikes: only an exact host match counts.
    ['https://github.com.evil.example/acme/host', 'github.com.evil.example'],
    ['https://evil.example/github.com/acme/host', 'evil.example'],
    ['https://api.github.com/acme/host', 'api.github.com'],
    ['https://notgithub.com/acme/host', 'notgithub.com'],
  ])('refuses %s, naming the host and the setting', (url, host) => {
    expect(() => checkRepoUrl(url, policy)).toThrow(
      expect.objectContaining({
        code: 'GIT_URL_REJECTED',
        message: expect.stringContaining(host) as unknown,
      }) as Error,
    );
    expect(() => checkRepoUrl(url, policy)).toThrow(/ALLOWED_GIT_HOSTS/);
  });

  it('still applies the transport and credential rules to an allowed host', () => {
    for (const url of [
      'http://github.com/acme/host',
      'file:///github.com/acme/host',
      'https://token@github.com/acme/host',
      'https://user:pw@github.com/acme/host',
    ])
      expect(() => checkRepoUrl(url, policy)).toThrow(
        expect.objectContaining({ code: 'GIT_URL_REJECTED' }) as Error,
      );
  });

  it('is applied by cloneRepo before git runs', async () => {
    await expect(
      cloneRepo({ url: 'https://gitlab.com/acme/host.git', policy }),
    ).rejects.toMatchObject({ code: 'GIT_URL_REJECTED' });
  });
});

describe('checkPromptUrl', () => {
  it.each([
    'https://raw.githubusercontent.com/acme/prompts/main/review.md',
    'https://example.com/prompts/review.md?ref=abc',
    'https://github.com/acme/payroll/blob/main/.github/review-prompt.md',
    // Public addresses right next to the private ranges.
    'https://8.8.8.8/p.md',
    'https://172.15.255.255/p.md',
    'https://172.32.0.1/p.md',
    'https://100.63.255.255/p.md',
    'https://100.128.0.1/p.md',
    'https://192.167.255.255/p.md',
    'https://192.169.0.1/p.md',
    'https://11.0.0.1/p.md',
    'https://9.255.255.255/p.md',
    'https://[2606:4700:4700::1111]/p.md',
  ])('accepts %s', (url) => {
    expect(checkPromptUrl(url, policy).href).toBe(new URL(url).href);
  });

  it.each([
    'http://example.com/p.md',
    'ftp://example.com/p.md',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user@example.com/p.md',
    'https://user:pw@example.com/p.md',
    'not a url',
    'example.com/p.md',
    'https://',
    '',
    'https://example.com/a b',
    `https://example.com/${'a'.repeat(3000)}`,
  ])('refuses %j', (url) => {
    expect(() => checkPromptUrl(url, policy)).toThrow(
      expect.objectContaining({ code: 'PROMPT_URL_REJECTED' }) as Error,
    );
  });

  it.each([
    'https://localhost/p.md',
    'https://LOCALHOST./p.md',
    'https://app.localhost/p.md',
    'https://127.0.0.1/p.md',
    'https://127.1/p.md',
    'https://2130706433/p.md',
    'https://0x7f000001/p.md',
    'https://017700000001/p.md',
    'https://0.0.0.0/p.md',
    'https://10.1.2.3/p.md',
    // The far end of each private range.
    'https://0.255.255.255/p.md',
    'https://10.255.255.255/p.md',
    'https://10.128.0.1/p.md',
    'https://127.255.255.255/p.md',
    'https://169.254.255.255/p.md',
    'https://172.20.0.1/p.md',
    'https://192.168.255.255/p.md',
    'https://198.19.255.255/p.md',
    'https://192.0.0.1/p.md',
    'https://192.0.2.1/p.md',
    'https://198.51.100.1/p.md',
    'https://203.0.113.1/p.md',
    'https://239.255.255.255/p.md',
    'https://240.0.0.1/p.md',
    'https://172.16.0.1/p.md',
    'https://172.31.255.255/p.md',
    'https://192.168.1.1/p.md',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.0.1/p.md',
    'https://100.127.255.255/p.md',
    'https://198.18.0.1/p.md',
    'https://224.0.0.1/p.md',
    'https://255.255.255.255/p.md',
    'https://[::1]/p.md',
    'https://[::]/p.md',
    'https://[fe80::1]/p.md',
    'https://[fc00::1]/p.md',
    'https://[fd12:3456::1]/p.md',
    'https://[::ffff:127.0.0.1]/p.md',
    'https://[::ffff:10.0.0.1]/p.md',
    'https://[64:ff9b::7f00:1]/p.md',
    'https://[2002:7f00:1::]/p.md',
    'https://gitlab/p.md',
    'https://intranet/p.md',
    'https://wiki.local/p.md',
    'https://svc.internal/p.md',
    'https://printer.lan/p.md',
    'https://wiki.home.arpa/p.md',
    'https://box.localdomain/p.md',
  ])('refuses the internal address %s', (url) => {
    expect(() => checkPromptUrl(url, policy)).toThrow(
      expect.objectContaining({
        code: 'PROMPT_URL_REJECTED',
        message: expect.stringContaining('public internet') as unknown,
      }) as Error,
    );
  });

  it('reaches an allowed git host even on a private network, and only that one', () => {
    const own = { allowedGitHosts: ['gitlab.internal', '10.0.0.5'] };
    expect(checkPromptUrl('https://gitlab.internal/acme/p.md', own).hostname).toBe(
      'gitlab.internal',
    );
    expect(checkPromptUrl('https://10.0.0.5/acme/p.md', own).hostname).toBe('10.0.0.5');
    expect(() => checkPromptUrl('https://10.0.0.6/p.md', own)).toThrow(/public internet/);
    expect(() => checkPromptUrl('https://wiki.internal/p.md', own)).toThrow(/public internet/);
  });
});

describe('isInternalHost', () => {
  it('judges names and literals, and leaves public ones alone', () => {
    expect(['localhost', '10.0.0.1', '::1', 'db', 'a.internal'].map(isInternalHost)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['example.com', '8.8.8.8', '2606:4700:4700::1111'].map(isInternalHost)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
