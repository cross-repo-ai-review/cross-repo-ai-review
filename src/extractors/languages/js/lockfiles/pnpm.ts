import path from 'node:path';
import { parseAllDocuments } from 'yaml';
import {
  cleanVersion,
  isLocalReference,
  type PackageResolver,
  type ParsedLockfile,
} from './types.js';

type Section = Record<string, unknown>;
const GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

const isRecord = (value: unknown): value is Section =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What an importer (a workspace package) installed. Lockfile v6 and later write each dependency
 * as `{ specifier, version }`; v5 wrote `dependencies: { name: version }` next to a `specifiers`
 * map. Peer suffixes (`18.3.1(react@18.3.1)`, `18.3.1_react@18.3.1`) and v5 paths (`/name/1.0.0`)
 * are reduced to the version.
 */
function importerResolver(importer: Section): PackageResolver {
  const specifiers = isRecord(importer.specifiers) ? importer.specifiers : {};
  return {
    kind: 'pnpm',
    versionOf: (dependency, range) => {
      for (const group of GROUPS) {
        const section = importer[group];
        if (!isRecord(section)) continue;
        const entry = section[dependency];
        let specifier: unknown;
        let version: unknown;
        if (isRecord(entry)) {
          specifier = entry.specifier;
          version = entry.version;
        } else {
          specifier = specifiers[dependency];
          version = entry;
        }
        if (typeof version !== 'string') continue;
        // A lockfile that was written for another range no longer describes this manifest.
        if (typeof specifier === 'string' && specifier !== range) return undefined;
        return versionOfEntry(version);
      }
      return undefined;
    },
  };
}

/**
 * The version in an importer's entry. After the `(peers)` suffix is dropped it is one of: a plain
 * version (`18.3.1`, or in v5 `18.3.1_peers`), a v5 path (`/name/1.0.0`, `/@scope/name/1.0.0`), or
 * an npm alias (`real@1.0.1`), which never starts with a digit, unlike a version.
 */
function versionOfEntry(value: string): string | undefined {
  if (isLocalReference(value)) return undefined;
  const withoutPeers = value.split('(')[0] ?? '';
  if (withoutPeers.startsWith('/')) return cleanVersion(withoutPeers.split('/').at(-1) ?? '');
  if (/^\d/.test(withoutPeers)) return cleanVersion(withoutPeers);
  const at = withoutPeers.lastIndexOf('@');
  return at > 0 ? cleanVersion(withoutPeers.slice(at + 1)) : undefined;
}

/** `pnpm-lock.yaml`: one importer per workspace package, keyed by its directory. */
export function parsePnpm(text: string): ParsedLockfile {
  const root = projectDocument(text);
  const importers = isRecord(root.importers) ? root.importers : undefined;
  const none: PackageResolver = { kind: 'pnpm', versionOf: () => undefined };
  return {
    kind: 'pnpm',
    forPackage: (dir) => {
      // Before workspaces, v5 wrote the one project's dependencies at the top.
      if (importers === undefined) return dir === '.' ? importerResolver(root) : none;
      const importer = importers[dir === '.' ? '.' : path.posix.normalize(dir)];
      return isRecord(importer) ? importerResolver(importer) : none;
    },
  };
}

/**
 * pnpm 10 and later may write two YAML documents: first an "environment lockfile" for the package
 * manager itself (`packageManagerDependencies`), then the project's. The project's is the last.
 */
function projectDocument(text: string): Section {
  const documents = parseAllDocuments(text, { schema: 'failsafe' });
  const broken = documents.find((d) => d.errors.length > 0)?.errors[0];
  if (broken !== undefined) throw broken;
  const parsed = documents.map((d) => d.toJS() as unknown).filter(isRecord);
  return parsed.at(-1) ?? {};
}
