import { z } from 'zod';
import type { Dependencies } from '../../../contracts/detection.js';

const stringRecord = z.record(z.string(), z.string());

export const packageJsonSchema = z.object({
  dependencies: stringRecord.optional(),
  devDependencies: stringRecord.optional(),
  peerDependencies: stringRecord.optional(),
  optionalDependencies: stringRecord.optional(),
  workspaces: z
    .union([z.array(z.string()), z.object({ packages: z.array(z.string()).optional() })])
    .optional(),
  packageManager: z.string().optional(),
});
export type PackageJson = z.infer<typeof packageJsonSchema>;

export function npmDependencies(manifest: PackageJson): Dependencies {
  const deps: Dependencies = new Map();
  for (const group of [
    manifest.peerDependencies,
    manifest.optionalDependencies,
    manifest.devDependencies,
    manifest.dependencies,
  ]) {
    for (const [name, version] of Object.entries(group ?? {})) deps.set(name, version);
  }
  return deps;
}

export function workspaceGlobs(manifest: PackageJson | undefined): string[] {
  const workspaces = manifest?.workspaces;
  if (workspaces === undefined) return [];
  return Array.isArray(workspaces) ? workspaces : (workspaces.packages ?? []);
}

export const globListSchema = z.object({ packages: z.array(z.string()).optional() });

export const packageLockSchema = z.object({
  packages: z.record(z.string(), z.object({ version: z.string().optional() })).optional(),
  dependencies: z.record(z.string(), z.object({ version: z.string().optional() })).optional(),
});

/** Resolved versions from package-lock.json (lockfile v1, v2 and v3). */
export function lockedVersions(
  lock: z.infer<typeof packageLockSchema>,
  packageDir: string,
): Map<string, string> {
  const versions = new Map<string, string>();
  for (const [name, entry] of Object.entries(lock.dependencies ?? {})) {
    if (entry.version !== undefined) versions.set(name, entry.version);
  }
  const prefixes =
    packageDir === '.' ? ['node_modules/'] : [`${packageDir}/node_modules/`, 'node_modules/'];
  for (const prefix of [...prefixes].reverse()) {
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
      const name = key.startsWith(prefix) ? key.slice(prefix.length) : undefined;
      if (name !== undefined && !name.includes('/node_modules/') && entry.version !== undefined)
        versions.set(name, entry.version);
    }
  }
  return versions;
}
