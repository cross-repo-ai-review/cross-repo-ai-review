import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

/** A file larger than this is not read for a model: it is generated or data, not code to review. */
export const MAX_READ_BYTES = 1024 * 1024;

/**
 * The text of one file of a checkout, or nothing. The path comes from the brain (another repo's
 * scan), so it is checked like untrusted input: relative, no `..`, not a symbolic link, inside the
 * checkout once resolved, a regular file, and at most `maxBytes`.
 */
export async function readCheckoutFile(
  dir: string,
  relPath: string,
  maxBytes = MAX_READ_BYTES,
): Promise<string | undefined> {
  if (relPath === '' || path.isAbsolute(relPath) || relPath.includes('\\')) return undefined;
  if (relPath.split('/').some((part) => part === '..' || part === '.' || part === ''))
    return undefined;
  try {
    const root = await realpath(dir);
    const target = path.join(root, relPath);
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return undefined;
    const resolved = await realpath(target);
    if (!resolved.startsWith(`${root}${path.sep}`)) return undefined;
    return await readFile(resolved, 'utf8');
  } catch {
    // Missing, unreadable, or gone since the brain was built: the file is simply not read.
    return undefined;
  }
}
