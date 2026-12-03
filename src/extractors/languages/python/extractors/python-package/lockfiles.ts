import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import type { ManifestReader } from '../../../../contracts/manifest-reader.js';
import { MAX_LOCKFILE_BYTES } from '../../../../contracts/manifest-reader.js';
import { normalisePythonName } from '../../detection/manifests.js';

const tomlLock = z.object({
  package: z.array(z.object({ name: z.string(), version: z.string().optional() })).optional(),
});
const pipfileLock = z.object({
  default: z.record(z.string(), z.object({ version: z.string().optional() })).optional(),
  develop: z.record(z.string(), z.object({ version: z.string().optional() })).optional(),
});

/**
 * The versions a lockfile installed, by normalised name: `poetry.lock` and `uv.lock` (TOML
 * `[[package]]`) and `Pipfile.lock` (JSON). Looked for in the package's directory, then at the
 * repo root, where a workspace keeps one lockfile for all its members. The first one found wins.
 */
export async function lockedVersions(
  reader: ManifestReader,
  files: ReadonlySet<string>,
  dir: string,
): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  for (const base of dir === '.' ? ['.'] : [dir, '.']) {
    for (const [name, kind] of [
      ['poetry.lock', 'toml'],
      ['uv.lock', 'toml'],
      ['Pipfile.lock', 'json'],
    ] as const) {
      const file = base === '.' ? name : `${base}/${name}`;
      if (!files.has(file)) continue;
      // Lockfiles are bigger than manifests, so they are read with their own limit.
      const text = await reader.text(file, MAX_LOCKFILE_BYTES);
      if (text === undefined) continue;
      try {
        if (kind === 'json') {
          const lock = pipfileLock.safeParse(JSON.parse(text));
          if (lock.success)
            for (const group of [lock.data.default, lock.data.develop])
              for (const [n, v] of Object.entries(group ?? {}))
                if (v.version !== undefined)
                  versions.set(normalisePythonName(n), v.version.replace(/^==/, ''));
        } else {
          const lock = tomlLock.safeParse(parseToml(text));
          if (lock.success)
            for (const p of lock.data.package ?? [])
              if (p.version !== undefined) versions.set(normalisePythonName(p.name), p.version);
        }
      } catch {
        // A lockfile that does not parse only costs the resolved versions.
      }
      if (versions.size > 0) return versions;
    }
  }
  return versions;
}
