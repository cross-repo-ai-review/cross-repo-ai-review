import { parse as parseYaml } from 'yaml';
import { isLocalReference, type PackageResolver, type ParsedLockfile } from './types.js';

const CLASSIC_HEADER = /^#\s*yarn lockfile v1/m;

/** True for the first-generation format (`# yarn lockfile v1`); Yarn 2 and later write YAML. */
export const isYarnClassic = (text: string): boolean => CLASSIC_HEADER.test(text.slice(0, 500));

function resolverFor(
  kind: 'yarn-classic' | 'yarn-berry',
  versions: ReadonlyMap<string, string>,
  alternatives: (dependency: string, range: string) => string[],
): ParsedLockfile {
  const resolver: PackageResolver = {
    kind,
    versionOf: (dependency, range) => {
      for (const key of alternatives(dependency, range)) {
        const found = versions.get(key);
        if (found !== undefined) return found;
      }
      return undefined;
    },
  };
  // Yarn resolves every workspace package from one lockfile, keyed by what was asked for.
  return { kind, forPackage: () => resolver };
}

/**
 * Yarn 1 (`yarn.lock` v1): blocks headed by one or more `"name@range"` specifiers, each with a
 * `version "x"` line. Read as plain text, never evaluated.
 */
export function parseYarnClassic(text: string): ParsedLockfile {
  const versions = new Map<string, string>();
  let specs: string[] = [];
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      specs = line
        .replace(/:\s*$/, '')
        .split(',')
        .map((s) => s.trim().replace(/^"|"$/g, ''))
        .filter((s) => s !== '');
      continue;
    }
    const match = /^ {2}version "([^"]+)"\s*$/.exec(line);
    if (match?.[1] !== undefined) for (const spec of specs) versions.set(spec, match[1]);
  }
  return resolverFor('yarn-classic', versions, (dep, range) => [`${dep}@${range}`]);
}

/**
 * Yarn 2 and later: YAML whose keys are comma-separated descriptors (`"react@npm:^18.0.0"`)
 * and whose values have a `version`. A dependency declared as `^18.0.0` is the descriptor
 * `react@npm:^18.0.0`; one declared with a protocol (`npm:other@^1`) is its own descriptor.
 */
export function parseYarnBerry(text: string): ParsedLockfile {
  // Failsafe: every scalar stays text, so `1.0` is not turned into the number 1.
  const document = parseYaml(text, { schema: 'failsafe' }) as unknown;
  const versions = new Map<string, string>();
  if (typeof document === 'object' && document !== null && !Array.isArray(document)) {
    for (const [key, entry] of Object.entries(document)) {
      if (key === '__metadata' || typeof entry !== 'object' || entry === null) continue;
      const { version, resolution } = entry as Record<string, unknown>;
      if (typeof version !== 'string' || version === '') continue;
      // A workspace package is listed with a placeholder version (`0.0.0-use.local`); the
      // `resolution` (`name@protocol:…`) names a local protocol for it and for any other local
      // or patched package.
      if (
        typeof resolution === 'string' &&
        isLocalReference(resolution.slice(resolution.indexOf('@', 1) + 1))
      )
        continue;
      for (const descriptor of key.split(',')) versions.set(descriptor.trim(), version);
    }
  }
  return resolverFor('yarn-berry', versions, (dep, range) => [
    `${dep}@npm:${range}`,
    `${dep}@${range}`,
  ]);
}
