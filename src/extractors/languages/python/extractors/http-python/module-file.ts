import path from 'node:path';

/**
 * The file a module name refers to. A relative import counts directories up from the importing
 * file. An absolute one is tried from each directory above the file, which covers a project root,
 * a `src/` layout and a service in a monorepo.
 */
export function moduleFile(
  from: string,
  module: string,
  level: number,
  files: ReadonlySet<string>,
): string | undefined {
  const rel = module.split('.').filter(Boolean).join('/');
  const starts: string[] = [];
  let dir = path.posix.dirname(from);
  if (level > 0) {
    for (let i = 1; i < level; i += 1) dir = path.posix.dirname(dir);
    starts.push(dir);
  } else {
    for (;;) {
      starts.push(dir);
      if (dir === '.' || dir === '/') break;
      dir = path.posix.dirname(dir);
    }
  }
  for (const start of starts) {
    const base = path.posix.normalize(path.posix.join(start, rel));
    for (const candidate of [`${base}.py`, `${base}/__init__.py`])
      if (files.has(candidate)) return candidate;
  }
  return undefined;
}
