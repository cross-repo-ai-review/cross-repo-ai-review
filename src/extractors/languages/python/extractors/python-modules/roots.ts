/**
 * Where imports start in a project: its folder, and `src` or `lib` when the project keeps its
 * packages there (a "src layout"). A module's dotted name is its path from the root it is under.
 */
export function importRoots(projectDir: string, files: ReadonlySet<string>): string[] {
  const join = (dir: string) => (projectDir === '.' ? dir : `${projectDir}/${dir}`);
  const roots = [projectDir];
  for (const dir of ['src', 'lib']) {
    const prefix = `${join(dir)}/`;
    if ([...files].some((f) => f.startsWith(prefix) && f.endsWith('/__init__.py')))
      roots.unshift(join(dir));
  }
  return roots;
}

/** `src/acme/utils.py` → `acme.utils`, `acme/__init__.py` → `acme`; `undefined` when under no root. */
export function moduleName(file: string, roots: readonly string[]): string | undefined {
  const root = [...roots]
    .sort((a, b) => b.length - a.length)
    .find((r) => r === '.' || file.startsWith(`${r}/`));
  if (root === undefined) return undefined;
  const rel = root === '.' ? file : file.slice(root.length + 1);
  const parts = rel.replace(/\.py$/, '').split('/');
  if (parts.at(-1) === '__init__') parts.pop();
  if (parts.length === 0 || parts.some((p) => !/^[A-Za-z_]\w*$/.test(p))) return undefined;
  return parts.join('.');
}
