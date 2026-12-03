import { federationExposes, resolveExpose } from '../../config/federation.js';
import type { JsSession } from '../../session.js';
import { packageEntries } from '../modules/entries.js';

/** A module other repos can reach: a package entry or a Module Federation expose. */
export interface PublicModule {
  file: string;
  /** Prefix for contract names: '' for a package root, `./icons` for a subpath, `./ui` for an expose. */
  prefix: string;
  /** How consumers reach it, e.g. `package:@acme/ui` or `module-federation:host`. */
  exposedVia: string;
  /** False when the module was mapped from build output back to source (a guess). */
  exact: boolean;
}

/** Package entry points and federation exposes whose config lives in this package. */
export async function publicModules(
  packageDir: string,
  session: JsSession,
): Promise<PublicModule[]> {
  const modules: PublicModule[] = [];
  const { name, entries } = await packageEntries(packageDir, session);
  if (name !== undefined) {
    for (const entry of entries) {
      modules.push({
        file: entry.file,
        prefix: entry.subpath === '.' ? '' : entry.subpath,
        exposedVia: `package:${name}${entry.subpath === '.' ? '' : entry.subpath.slice(1)}`,
        exact: entry.exact,
      });
    }
  }
  const inPackage = (file: string) => packageDir === '.' || file.startsWith(`${packageDir}/`);
  for (const expose of federationExposes(session.configs)) {
    if (!inPackage(expose.config)) continue;
    const target = resolveExpose(session.resolver, expose, packageDir);
    if (target.kind !== 'file') continue;
    modules.push({
      file: target.file,
      prefix: expose.key,
      exposedVia: `module-federation:${expose.name}`,
      exact: true,
    });
  }
  return modules;
}

/** Contract name of an export within a public module, e.g. `./ui#Button` or `Button`. */
export function contractName(module: PublicModule, exportName: string): string {
  return module.prefix === '' ? exportName : `${module.prefix}#${exportName}`;
}
