import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cloneRepo, credentialEnv, scrub } from '../../src/git/clone.js';
import type { CloneCredentials } from '../../src/hosts/types.js';

const TOKEN = 'ghs_THIS-TOKEN-MUST-NEVER-LEAK';
const creds: CloneCredentials = {
  origin: 'https://github.com',
  username: 'x-access-token',
  token: TOKEN,
};
const URL_OK = 'https://github.com/acme/host.git';
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

describe('credentialEnv', () => {
  it('sets one header, for requests to one origin, through git’s environment', () => {
    expect(credentialEnv(URL_OK, creds)).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${BASIC}`,
    });
    expect(Buffer.from(BASIC, 'base64').toString()).toBe(`x-access-token:${TOKEN}`);
  });

  it.each([
    ['plain http', 'http://github.com/acme/host.git', creds],
    ['another host', 'https://gitlab.com/acme/host.git', creds],
    ['a look-alike host', 'https://github.com.evil.example/acme/host.git', creds],
    ['a subdomain', 'https://api.github.com/acme/host.git', creds],
    ['another port', 'https://github.com:8443/acme/host.git', creds],
    ['ssh', 'git@github.com:acme/host.git', creds],
    ['a URL that is not one', 'not a url', creds],
    [
      'credentials for plain http',
      'http://github.com/a/b.git',
      { ...creds, origin: 'http://github.com' },
    ],
    ['a username with a colon', URL_OK, { ...creds, username: 'a:b' }],
    ['a username with a space', URL_OK, { ...creds, username: 'a b' }],
    ['an empty token', URL_OK, { ...creds, token: '' }],
    ['a token with a newline', URL_OK, { ...creds, token: 'abc\nInjected: header' }],
    ['a token with a space', URL_OK, { ...creds, token: 'abc def' }],
  ])('refuses %s', (_name, url, credentials) => {
    expect(() => credentialEnv(url, credentials)).toThrow(
      expect.objectContaining({ code: 'GIT_URL_REJECTED' }) as Error,
    );
  });

  it('never says what the token was when it refuses', () => {
    try {
      credentialEnv('https://gitlab.com/a/b.git', creds);
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });
});

describe('scrub', () => {
  it('removes the token and its encoded form wherever they appear', () => {
    const text = `fatal: ${TOKEN} bad; header ${BASIC} again ${TOKEN}`;
    expect(scrub(text, [TOKEN, BASIC])).toBe('fatal: *** bad; header *** again ***');
  });

  it('leaves other text alone, and ignores an empty secret', () => {
    expect(scrub('fatal: repository not found', [TOKEN, ''])).toBe('fatal: repository not found');
  });
});

describe('real git', () => {
  const run = (url: string, env: Record<string, string>) => {
    try {
      return execFileSync('git', ['config', '--get-urlmatch', 'http.extraheader', url], {
        env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', ...env },
        encoding: 'utf8',
      }).trim();
    } catch {
      return '';
    }
  };
  const env = credentialEnv(URL_OK, creds);

  it('sends the header for the origin it was given', () => {
    expect(run(URL_OK, env)).toBe(`Authorization: Basic ${BASIC}`);
    expect(run('https://github.com/another/repo', env)).toBe(`Authorization: Basic ${BASIC}`);
  });

  it.each([
    ['another host', 'https://gitlab.com/acme/host.git'],
    ['a look-alike host', 'https://github.com.evil.example/acme/host.git'],
    ['a subdomain', 'https://api.github.com/acme/host.git'],
    ['another port', 'https://github.com:8443/acme/host.git'],
    ['plain http to the same host', 'http://github.com/acme/host.git'],
  ])('does not send it to %s', (_name, url) => {
    expect(run(url, env)).toBe('');
  });
});

describe('cloneRepo with credentials', () => {
  const temp: string[] = [];
  afterEach(async () => {
    await Promise.all(temp.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  /** A `git` that records how it was called and fails, the way a clone that is refused does. */
  async function stubGit() {
    const dir = await mkdtemp(path.join(tmpdir(), 'crr-stubgit-'));
    temp.push(dir);
    await writeFile(
      path.join(dir, 'git'),
      [
        '#!/bin/sh',
        `echo "$@" >> "${dir}/args.log"`,
        `env | sort >> "${dir}/env.log"`,
        `echo "fatal: unable to access (authorization: Basic ${BASIC}) token ${TOKEN}" >&2`,
        'exit 128',
        '',
      ].join('\n'),
    );
    await chmod(path.join(dir, 'git'), 0o755);
    return dir;
  }

  async function failedClone(extraEnv: Record<string, string> = {}) {
    const stub = await stubGit();
    const saved = { ...process.env };
    Object.assign(process.env, { PATH: `${stub}:${process.env.PATH ?? ''}`, ...extraEnv });
    try {
      const error = await cloneRepo({ url: URL_OK, credentials: creds }).then(
        () => undefined,
        (e: unknown) => e,
      );
      return {
        error,
        args: await readFile(path.join(stub, 'args.log'), 'utf8'),
        env: await readFile(path.join(stub, 'env.log'), 'utf8'),
      };
    } finally {
      process.env = saved;
    }
  }

  it('hands the token to git through its environment, and nowhere else', async () => {
    const { error, args, env } = await failedClone();
    expect(error).toMatchObject({ code: 'GIT_CLONE_FAILED' });
    // Not in the arguments, which anyone on the machine can read in the process list.
    expect(args).not.toContain(TOKEN);
    expect(args).not.toContain(BASIC);
    expect(args).not.toContain('extraheader');
    // In the environment, as configuration for this origin.
    expect(env).toContain('GIT_CONFIG_COUNT=1');
    expect(env).toContain('GIT_CONFIG_KEY_0=http.https://github.com/.extraheader');
    expect(env).toContain(`GIT_CONFIG_VALUE_0=Authorization: Basic ${BASIC}`);
  });

  it('keeps the token out of the error, its cause and everything attached to them', async () => {
    const { error } = await failedClone();
    const everything =
      JSON.stringify(error, Object.getOwnPropertyNames(error)) +
      JSON.stringify((error as Error).cause, Object.getOwnPropertyNames((error as Error).cause)) +
      String((error as Error).stack);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(BASIC);
    expect((error as { detail: string }).detail).toContain('***');
  });

  it('still gives git nothing else from the hub’s environment', async () => {
    const { env } = await failedClone({
      SECRETS_ENCRYPTION_KEY: 'hub-master-key-value',
      MONGODB_URI: 'mongodb://secret',
    });
    expect(env).not.toContain('hub-master-key-value');
    expect(env).not.toContain('mongodb://secret');
  });

  it('adds no configuration when there are no credentials', async () => {
    const stub = await stubGit();
    const saved = { ...process.env };
    process.env.PATH = `${stub}:${process.env.PATH ?? ''}`;
    try {
      await cloneRepo({ url: URL_OK }).catch(() => undefined);
      expect(await readFile(path.join(stub, 'env.log'), 'utf8')).not.toContain('GIT_CONFIG_');
    } finally {
      process.env = saved;
    }
  });

  it('refuses credentials for another host before git runs', async () => {
    await expect(
      cloneRepo({ url: 'https://gitlab.com/acme/host.git', credentials: creds }),
    ).rejects.toMatchObject({ code: 'GIT_URL_REJECTED' });
  });
});
