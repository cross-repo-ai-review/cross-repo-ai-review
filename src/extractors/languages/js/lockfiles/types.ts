/** The lockfile formats of the JavaScript package managers. */
export type LockfileKind = 'npm' | 'yarn-classic' | 'yarn-berry' | 'pnpm' | 'bun';

/** What one package's lockfile says about the versions it installs. */
export interface PackageResolver {
  readonly kind: LockfileKind;
  /**
   * The exact version installed for a dependency the package declares with `range`, or undefined
   * when the lockfile does not say (a workspace or file dependency, an entry the lockfile lacks,
   * or a lockfile that no longer matches the manifest).
   */
  versionOf(dependency: string, range: string): string | undefined;
}

/** A parsed lockfile, which can answer for any package that lives under it. */
export interface ParsedLockfile {
  readonly kind: LockfileKind;
  /** The resolver for the package in `dir`, relative to the directory holding the lockfile ('.' for the same). */
  forPackage(dir: string): PackageResolver;
}

/** Ranges and versions that point inside the repo or at a path rather than at a registry version. */
const LOCAL = /^(?:workspace:|file:|link:|portal:|patch:)/;

export const isLocalReference = (value: string): boolean => LOCAL.test(value);

/** A version as a plain `1.2.3` (with prerelease): what is after any `(peers)` or `_peers` suffix is dropped. */
export function cleanVersion(value: string): string | undefined {
  if (isLocalReference(value)) return undefined;
  const version = value.split('(')[0]?.split('_')[0] ?? '';
  return version === '' ? undefined : version;
}
