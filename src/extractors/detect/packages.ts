import type { RepoPackage } from '../contracts/detection.js';

/**
 * Splits a repo into packages: the root plus every directory a pack reports as a package
 * (JS workspaces, Python projects, …). Each file belongs to its closest package.
 */
export function findPackages(
  files: readonly string[],
  packageDirs: Iterable<string>,
): RepoPackage[] {
  const dirs = new Set(['.', ...packageDirs]);
  const deepestFirst = [...dirs].sort((a, b) => b.length - a.length);
  const owned = new Map<string, string[]>([...dirs].map((d) => [d, []]));
  for (const file of files) {
    const owner = deepestFirst.find((d) => d === '.' || file.startsWith(`${d}/`)) ?? '.';
    owned.get(owner)?.push(file);
  }
  return [...owned.entries()]
    .map(([dir, packageFiles]) => ({ dir, files: packageFiles }))
    .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}
