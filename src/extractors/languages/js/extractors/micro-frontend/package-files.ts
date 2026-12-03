import path from 'node:path';
import { pathIn } from '../../../../contracts/paths.js';
import type { JsSession } from '../../session.js';

/**
 * The repo files whose nearest `package.json` is this package's, so that a monorepo's packages
 * do not read each other's pages, import maps and configs.
 */
export function inPackage(session: JsSession, packageDir: string): string[] {
  return [...session.sources.files].filter((f) => ownerOf(session, f) === packageDir).sort();
}

export function ownerOf(session: JsSession, file: string): string {
  let dir = path.posix.dirname(file);
  for (;;) {
    if (session.sources.files.has(pathIn(dir, 'package.json'))) return dir;
    if (dir === '.' || dir === '/') return '.';
    dir = path.posix.dirname(dir);
  }
}
