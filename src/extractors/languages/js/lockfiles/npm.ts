import { lockedVersions, packageLockSchema } from '../detection/npm.js';
import type { PackageResolver, ParsedLockfile } from './types.js';

/** `package-lock.json` (v1, v2, v3): resolved by where the package sits in `node_modules`. */
export function parseNpm(text: string): ParsedLockfile {
  const lock = packageLockSchema.parse(JSON.parse(text));
  return {
    kind: 'npm',
    forPackage: (dir): PackageResolver => {
      const versions = lockedVersions(lock, dir);
      return { kind: 'npm', versionOf: (dependency) => versions.get(dependency) };
    },
  };
}
