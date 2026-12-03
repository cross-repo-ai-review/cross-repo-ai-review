import path from 'node:path';

/** Converts a workspace glob (`packages/*`, `apps/**`) into a matcher for directory paths. */
export function globToRegExp(glob: string): RegExp {
  const trimmed = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  let source = '';
  for (let i = 0; i < trimmed.length; i++) {
    const char = trimmed.charAt(i);
    if (char === '*' && trimmed.charAt(i + 1) === '*') {
      source += '.*';
      i++;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

export function directoryOf(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === '' ? '.' : dir;
}

export function baseName(file: string): string {
  return path.posix.basename(file);
}

/** `name` inside `dir`, where '.' is the repo root. */
export function pathIn(dir: string, name: string): string {
  return dir === '.' ? name : `${dir}/${name}`;
}
