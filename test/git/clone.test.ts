import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cloneRepo } from '../../src/git/clone.js';

const identity = [
  '-c',
  'user.name=test',
  '-c',
  'user.email=test@example.com',
  '-c',
  'commit.gpgsign=false',
];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...identity, ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

describe('cloneRepo', () => {
  let work: string;
  let source: string;
  let url: string;
  let firstCommit: string;
  let secondCommit: string;
  const local = { allowedProtocols: ['file'] } as const;

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), 'crr-clone-test-'));
    source = path.join(work, 'source');
    url = `file://${source}`;
    await mkdir(source);
    git(source, 'init', '--quiet', '--initial-branch=main');
    git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    await writeFile(path.join(source, 'a.txt'), 'one\n');
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'one');
    firstCommit = git(source, 'rev-parse', 'HEAD');
    await writeFile(path.join(source, 'a.txt'), 'two\n');
    await writeFile(path.join(source, 'b.txt'), 'b\n');
    await symlink('/etc/hosts', path.join(source, 'link'));
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'two');
    secondCommit = git(source, 'rev-parse', 'HEAD');
    git(source, 'checkout', '--quiet', '-b', 'feature');
    await writeFile(path.join(source, 'c.txt'), 'c\n');
    git(source, 'add', '.');
    git(source, 'commit', '--quiet', '-m', 'feature');
    git(source, 'checkout', '--quiet', 'main');
  });

  afterAll(() => rm(work, { recursive: true, force: true }));

  const parent = async () => mkdtemp(path.join(work, 'parent-'));

  it('clones the default branch shallowly and reports the commit and branch', async () => {
    const checkout = await cloneRepo({ url, parentDir: await parent(), ...local });
    try {
      expect(checkout).toMatchObject({ sha: secondCommit, branch: 'main', url });
      expect(await readFile(path.join(checkout.dir, 'a.txt'), 'utf8')).toBe('two\n');
      expect(git(checkout.dir, 'rev-list', '--count', 'HEAD')).toBe('1');
      expect(existsSync(path.join(checkout.dir, 'c.txt'))).toBe(false);
    } finally {
      await checkout.dispose();
    }
  });

  it('clones a named branch, and an exact older commit', async () => {
    const onBranch = await cloneRepo({ url, ref: 'feature', parentDir: await parent(), ...local });
    expect(onBranch.branch).toBe('feature');
    expect(existsSync(path.join(onBranch.dir, 'c.txt'))).toBe(true);
    await onBranch.dispose();

    const pinned = await cloneRepo({ url, ref: firstCommit, parentDir: await parent(), ...local });
    expect(pinned.sha).toBe(firstCommit);
    expect(pinned.branch).toBeUndefined();
    expect(await readFile(path.join(pinned.dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(existsSync(path.join(pinned.dir, 'b.txt'))).toBe(false);
    expect(git(pinned.dir, 'rev-list', '--count', 'HEAD')).toBe('1');
    await pinned.dispose();
  });

  it('removes the clone on dispose, and disposing twice is harmless', async () => {
    const root = await parent();
    const checkout = await cloneRepo({ url, parentDir: root, ...local });
    expect(await readdir(root)).toHaveLength(1);
    await checkout.dispose();
    await checkout.dispose();
    expect(await readdir(root)).toEqual([]);
  });

  it('checks symlinks out as plain files, so nothing points outside the clone', async () => {
    const checkout = await cloneRepo({ url, parentDir: await parent(), ...local });
    try {
      expect(lstatSync(path.join(checkout.dir, 'link')).isSymbolicLink()).toBe(false);
      expect(await readFile(path.join(checkout.dir, 'link'), 'utf8')).toBe('/etc/hosts');
    } finally {
      await checkout.dispose();
    }
  });

  it('never runs a hook from the user configuration, which plain git would', async () => {
    const home = await mkdtemp(path.join(work, 'home-'));
    const hooks = path.join(home, 'hooks');
    const marker = path.join(home, 'hook-ran');
    await mkdir(hooks);
    for (const hook of ['post-checkout', 'post-merge', 'post-commit', 'reference-transaction']) {
      await writeFile(path.join(hooks, hook), `#!/bin/sh\ntouch '${marker}'\n`);
      await chmod(path.join(hooks, hook), 0o755);
    }
    await writeFile(path.join(home, '.gitconfig'), `[core]\n\thooksPath = ${hooks}\n`);

    // The control: with this configuration plain git does run the hook.
    execFileSync('git', ['clone', '--quiet', url, path.join(home, 'control')], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: '' },
      stdio: 'pipe',
    });
    expect(existsSync(marker)).toBe(true);
    await rm(marker);

    await withUserConfig(`[core]\n\thooksPath = ${hooks}\n`, async () => {
      for (const ref of [undefined, firstCommit]) {
        const checkout = await cloneRepo({
          url,
          ...(ref === undefined ? {} : { ref }),
          parentDir: await parent(),
          ...local,
        });
        await checkout.dispose();
      }
    });
    expect(existsSync(marker)).toBe(false);
  });

  /** Runs `body` with HOME pointing at a directory holding the given user git configuration. */
  async function withUserConfig(config: string, body: () => Promise<void>): Promise<void> {
    const home = await mkdtemp(path.join(work, 'home-'));
    await writeFile(path.join(home, '.gitconfig'), config);
    const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = '';
    try {
      await body();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  }

  it('does not fetch submodules, even when the user configuration asks git to', async () => {
    const lib = path.join(work, 'lib');
    await mkdir(lib);
    git(lib, 'init', '--quiet', '--initial-branch=main');
    await writeFile(path.join(lib, 'secret.txt'), 'nested\n');
    git(lib, 'add', '.');
    git(lib, 'commit', '--quiet', '-m', 'lib');
    const host = path.join(work, 'with-submodule');
    await mkdir(host);
    git(host, 'init', '--quiet', '--initial-branch=main');
    git(host, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(
      host,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      '--quiet',
      'add',
      `file://${lib}`,
      'vendor',
    );
    git(host, 'commit', '--quiet', '-m', 'add submodule');
    const commit = git(host, 'rev-parse', 'HEAD');

    await withUserConfig(
      '[submodule]\n\trecurse = true\n[protocol "file"]\n\tallow = always\n',
      async () => {
        for (const ref of [undefined, commit]) {
          const checkout = await cloneRepo({
            url: `file://${host}`,
            ...(ref === undefined ? {} : { ref }),
            parentDir: await parent(),
            ...local,
          });
          try {
            expect(existsSync(path.join(checkout.dir, '.gitmodules'))).toBe(true);
            expect(existsSync(path.join(checkout.dir, 'vendor', 'secret.txt'))).toBe(false);
          } finally {
            await checkout.dispose();
          }
        }
      },
    );
  });

  it('refuses a repository over the size limit and leaves nothing behind', async () => {
    const big = path.join(work, 'big');
    await mkdir(big);
    git(big, 'init', '--quiet', '--initial-branch=main');
    await writeFile(path.join(big, 'blob.bin'), Buffer.alloc(2 * 1024 * 1024, 7));
    git(big, 'add', '.');
    git(big, 'commit', '--quiet', '-m', 'big');
    const root = await parent();
    await expect(
      cloneRepo({ url: `file://${big}`, maxBytes: 1024 * 1024, parentDir: root, ...local }),
    ).rejects.toMatchObject({ code: 'GIT_REPO_TOO_LARGE', status: 413 });
    expect(await readdir(root)).toEqual([]);
  });

  it('gives up at the time limit', async () => {
    const root = await parent();
    await expect(cloneRepo({ url, timeoutMs: 1, parentDir: root, ...local })).rejects.toMatchObject(
      {
        code: 'GIT_CLONE_TIMEOUT',
        status: 504,
      },
    );
    expect(await readdir(root)).toEqual([]);
  });

  it('stops between git steps once the deadline has passed, without running git again', async () => {
    const root = await parent();
    const start = Date.now();
    let calls = 0;
    // The first call sets the deadline; every later one is an hour on.
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => (++calls === 1 ? start : start + 3_600_000));
    try {
      await expect(
        cloneRepo({ url, ref: firstCommit, timeoutMs: 60_000, parentDir: root, ...local }),
      ).rejects.toMatchObject({ code: 'GIT_CLONE_TIMEOUT' });
    } finally {
      clock.mockRestore();
    }
    expect(await readdir(root)).toEqual([]);
  });

  it('reports a clone git could not make, with git’s reason, and cleans up', async () => {
    const root = await parent();
    const missing = cloneRepo({ url: `file://${work}/nope`, parentDir: root, ...local });
    await expect(missing).rejects.toMatchObject({ code: 'GIT_CLONE_FAILED', status: 502 });
    await expect(missing).rejects.toHaveProperty('detail', expect.stringMatching(/\S/) as string);
    await expect(
      cloneRepo({ url, ref: 'no-such-branch', parentDir: root, ...local }),
    ).rejects.toMatchObject({ code: 'GIT_CLONE_FAILED' });
    expect(await readdir(root)).toEqual([]);
  });

  it('rejects an unsafe URL or ref before running git or creating anything', async () => {
    const root = await parent();
    for (const bad of [
      { url: 'ext::sh -c "touch /tmp/pwned"' },
      { url: '--upload-pack=touch /tmp/pwned' },
      { url: 'https://user:secret@github.com/a/b.git' },
      { url, ref: '--exec=touch /tmp/pwned' }, // `file` is not allowed here either
    ])
      await expect(cloneRepo({ ...bad, parentDir: root })).rejects.toMatchObject({
        code: 'GIT_URL_REJECTED',
      });
    await expect(cloneRepo({ url, parentDir: root })).rejects.toMatchObject({
      code: 'GIT_URL_REJECTED',
    });
    expect(await readdir(root)).toEqual([]);
  });
});
