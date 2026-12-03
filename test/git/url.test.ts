import { describe, expect, it } from 'vitest';
import { looksLikeGitUrl, parseGitUrl, parseRef, splitRef } from '../../src/git/url.js';

describe('parseGitUrl', () => {
  it.each([
    ['https://github.com/fisrtstep/host.git', 'https', 'github.com', 'host'],
    ['https://GitHub.com./fisrtstep/cart', 'https', 'github.com', 'cart'],
    ['ssh://git@github.com/acme/catalog.git', 'ssh', 'github.com', 'catalog'],
    ['git@github.com:acme/account.git', 'ssh', 'github.com', 'account'],
    ['git://example.com/acme/lib.git', 'git', 'example.com', 'lib'],
  ])('accepts %s', (url, protocol, host, name) => {
    expect(parseGitUrl(url)).toEqual({ url, protocol, host, name });
  });

  it.each([
    ['', 'empty'],
    ['-c core.sshCommand=touch /tmp/x', 'an option'],
    ['--upload-pack=touch /tmp/x', 'an option'],
    ['ext::sh -c "touch /tmp/x"', 'a helper transport'],
    ['fd::3', 'a helper transport'],
    ['file:///etc', 'a local file URL'],
    ['/srv/repos/host', 'a local path'],
    ['../host', 'a relative path'],
    ['http://github.com/acme/host.git', 'plain http'],
    ['ftp://example.com/host.git', 'ftp'],
    ['https://', 'no host'],
    ['https://user:secret@github.com/acme/host.git', 'a password'],
    ['https://token@github.com/acme/host.git', 'a user on https'],
    ['https://github.com/acme/host.git\n--evil', 'a newline'],
    ['https://github.com/acme/my repo.git', 'a space'],
    ['host:dir', 'a path-like value'],
    [`https://github.com/${'a'.repeat(3_000)}`, 'too long'],
  ])('rejects %j (%s)', (url) => {
    expect(() => parseGitUrl(url)).toThrow(expect.objectContaining({ code: 'GIT_URL_REJECTED' }));
  });

  it('allows only the transports it is given', () => {
    expect(parseGitUrl('file:///tmp/source', ['file']).protocol).toBe('file');
    expect(() => parseGitUrl('https://github.com/a/b', ['ssh'])).toThrow(
      expect.objectContaining({ code: 'GIT_URL_REJECTED' }),
    );
  });
});

describe('parseRef', () => {
  it.each(['main', 'release/1.2', 'scenario/host-remove-format-price', 'v1.0.0', 'a'.repeat(40)])(
    'accepts %s',
    (ref) => {
      expect(parseRef(ref).ref).toBe(ref);
    },
  );

  it('tells a commit id from a branch', () => {
    expect(parseRef('a'.repeat(40)).commit).toBe(true);
    expect(parseRef('abc1234').commit).toBe(false);
  });

  it.each(['', '-x', '--exec=sh', 'a..b', 'a b', 'main\n', 'x/', 'topic.lock', 'a:b', 'a~1', 'a^'])(
    'rejects %j',
    (ref) => {
      expect(() => parseRef(ref)).toThrow(expect.objectContaining({ code: 'GIT_URL_REJECTED' }));
    },
  );
});

describe('looksLikeGitUrl and splitRef', () => {
  it('tells a remote from a local path', () => {
    for (const remote of ['https://x/y', 'ssh://x/y', 'git@github.com:a/b.git', 'ext::sh -c x'])
      expect(looksLikeGitUrl(remote)).toBe(true);
    for (const local of ['../host', '/srv/host', './host', 'host', 'C/host'])
      expect(looksLikeGitUrl(local)).toBe(false);
  });

  it('splits a ref after #', () => {
    expect(splitRef('https://github.com/a/b.git#scenario/x')).toEqual({
      url: 'https://github.com/a/b.git',
      ref: 'scenario/x',
    });
    expect(splitRef('https://github.com/a/b.git')).toEqual({ url: 'https://github.com/a/b.git' });
  });
});
