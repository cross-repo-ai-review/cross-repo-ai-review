import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCheckoutFile } from '../../src/review/checkout-files.js';

describe('reading a file of another repo’s checkout for a model', () => {
  let root: string;
  let dir: string;
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'checkout-files-'));
    dir = path.join(root, 'repo');
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
    await writeFile(path.join(dir, 'src/big.ts'), 'x'.repeat(2_000));
    await writeFile(path.join(root, 'secret.txt'), 'outside');
    await symlink(path.join(root, 'secret.txt'), path.join(dir, 'src/link.ts'));
    await symlink(root, path.join(dir, 'up'));
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it('reads a regular file inside the checkout', async () => {
    expect(await readCheckoutFile(dir, 'src/a.ts')).toBe('export const a = 1;\n');
  });

  it.each([
    ['a path that climbs out', '../secret.txt'],
    ['an absolute path', '/etc/hosts'],
    ['a dot segment', 'src/./a.ts'],
    ['a backslash', 'src\\a.ts'],
    ['a symbolic link to a file outside', 'src/link.ts'],
    ['a file under a linked folder', 'up/secret.txt'],
    ['a folder', 'src'],
    ['a missing file', 'src/none.ts'],
  ])('reads nothing for %s', async (_what, p) => {
    expect(await readCheckoutFile(dir, p)).toBeUndefined();
  });

  it('reads nothing past the size limit', async () => {
    expect(await readCheckoutFile(dir, 'src/big.ts', 1_000)).toBeUndefined();
    expect(await readCheckoutFile(dir, 'src/big.ts', 5_000)).toHaveLength(2_000);
  });
});
