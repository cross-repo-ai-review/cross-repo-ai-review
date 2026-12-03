import ts from 'typescript';
import { isLocalReference, type PackageResolver, type ParsedLockfile } from './types.js';

type Section = Record<string, unknown>;
const isRecord = (value: unknown): value is Section =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `bun.lock` (text, Bun 1.2 and later): JSON with comments and trailing commas. Each package is
 * `[ "name@version", … ]`; a workspace package's own nested versions are keyed `workspace/name`,
 * and the hoisted ones by `name`.
 */
export function parseBun(text: string): ParsedLockfile {
  const { config } = ts.parseConfigFileTextToJson('bun.lock', text) as { config?: unknown };
  const root: Section = isRecord(config) ? config : {};
  const workspaces = isRecord(root.workspaces) ? root.workspaces : {};
  const packages = isRecord(root.packages) ? root.packages : {};

  const installed = (key: string): string | undefined => {
    const entry = packages[key];
    const id: unknown = Array.isArray(entry) ? (entry as unknown[])[0] : undefined;
    if (typeof id !== 'string') return undefined;
    // "name@1.2.3", "@scope/name@1.2.3", "alias@npm:real@1.2.3": the version follows the last @.
    const at = id.lastIndexOf('@');
    const version = at > 0 ? id.slice(at + 1) : undefined;
    return version === undefined || version === '' || isLocalReference(version)
      ? undefined
      : version;
  };

  return {
    kind: 'bun',
    forPackage: (dir): PackageResolver => {
      const workspace = workspaces[dir === '.' ? '' : dir];
      const name =
        isRecord(workspace) && typeof workspace.name === 'string' ? workspace.name : undefined;
      return {
        kind: 'bun',
        versionOf: (dependency) =>
          (name === undefined ? undefined : installed(`${name}/${dependency}`)) ??
          installed(dependency),
      };
    },
  };
}
