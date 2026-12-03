import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createRepoFiles,
  listRepoFiles,
  RepoTooLargeError,
} from '../../../src/extractors/core/repo-files.js';

describe('listRepoFiles', () => {
  it('stops on repos above the file limit', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'crr-files-'));
    try {
      for (const name of ['a.js', 'b.js', 'c.js']) await writeFile(path.join(dir, name), '');
      await expect(listRepoFiles(dir, 2)).rejects.toBeInstanceOf(RepoTooLargeError);
      await expect(listRepoFiles(dir, 3)).resolves.toEqual(['a.js', 'b.js', 'c.js']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('createRepoFiles', () => {
  it('reads only listed files and reports why anything else fails', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'crr-repo-'));
    try {
      await writeFile(path.join(dir, 'small.txt'), 'hello');
      await writeFile(path.join(dir, 'big.txt'), 'x'.repeat(100));
      await writeFile(path.join(dir, 'unlisted.txt'), 'secret');
      const repo = createRepoFiles(dir, ['small.txt', 'big.txt', 'gone.txt']);
      await expect(repo.read('small.txt', 50)).resolves.toEqual({ ok: true, text: 'hello' });
      await expect(repo.read('big.txt', 50)).resolves.toMatchObject({
        ok: false,
        reason: 'too-large',
      });
      // Exists on disk, but is not part of the repo listing (as with paths outside the clone).
      await expect(repo.read('unlisted.txt', 50)).resolves.toMatchObject({
        ok: false,
        reason: 'missing',
      });
      await expect(repo.read('../outside.txt', 50)).resolves.toMatchObject({
        ok: false,
        reason: 'missing',
      });
      await expect(repo.read('gone.txt', 50)).resolves.toMatchObject({
        ok: false,
        reason: 'unreadable',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
