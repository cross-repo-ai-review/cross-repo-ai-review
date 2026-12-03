import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import type { PythonSession } from '../../session.js';
import type { PublicName } from './exports.js';
import { readModule, type ModuleExports } from './exports.js';
import { externalImports } from './imports.js';
import { importRoots, moduleName } from './roots.js';

const MAX_USAGES_PER_CONTRACT = 50;
const MAX_REEXPORT_DEPTH = 5;
// Code that is not part of what a package offers: tests, tooling, migrations and project scripts.
const NOT_API =
  /(?:^|\/)(?:tests?|docs?|examples?|scripts|migrations|alembic|node_modules|\.venv|venv)\/|(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest|setup|noxfile|manage|fabfile)\.py$/;

/**
 * `python-modules`: what a Python package offers other repos, and what it takes from theirs.
 *
 * Offers: the public functions and classes of its modules (the names in `__all__`, or those without a
 * leading underscore), as `function`, `class` and `type` contracts named by the bare name and
 * reached through `python:<dotted module>`. A function's signature lists its parameters in call
 * order with how each may be passed (positional, keyword-only, `*args`), defaults and annotations;
 * a class has its bases, constructor and members; dataclass, attrs, Pydantic, `NamedTuple` and
 * `TypedDict` fields come from their annotations. A name an `__init__` re-exports with a relative
 * import is offered under the package too. Modules and names with a leading underscore are private.
 *
 * Takes: imports of other packages (not the standard library, not the project's own modules) as
 * uses of `module` and the name, each place with how a call passes its arguments.
 */
export const pythonModules = defineExtractor<PythonSession>({
  name: 'python-modules',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'python-modules', range: '*', dialect: 'python-modules' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const roots = importRoots(input.package.path, session.sources.files);
    const files = [...input.files].filter((f) => f.endsWith('.py')).sort();
    const modules = new Map<string, { file: string; exports: ModuleExports }>();
    const topLevels = new Set<string>();
    for (const file of files) {
      const module = moduleName(file, roots);
      if (module !== undefined) topLevels.add(module.split('.')[0] ?? '');
    }

    const byCaller = new Map<string, ConsumedContract>();
    for (const file of files) {
      if (signal.aborted) break;
      const tree = await session.sources.get(file);
      if (tree === undefined) continue;
      const module = moduleName(file, roots);
      if (
        module !== undefined &&
        !NOT_API.test(file) &&
        !module.split('.').some((part) => part.startsWith('_') && part !== '__init__')
      ) {
        const isInit = file.endsWith('/__init__.py') || file === '__init__.py';
        const parent = (m: string, up: number) =>
          m
            .split('.')
            .slice(0, Math.max(0, m.split('.').length - up))
            .join('.');
        const resolveRelative = (level: number, name: string) => {
          const base = parent(module, isInit ? level - 1 : level);
          const joined = [base, name].filter((p) => p !== '').join('.');
          return joined === '' ? undefined : joined;
        };
        modules.set(module, { file, exports: readModule(tree, isInit, resolveRelative) });
      }
      for (const use of externalImports(tree, (top) => topLevels.has(top))) {
        const key = `${use.module}\u0000${use.name}`;
        const usages = use.sites.map((site) => ({
          location: { path: file, line: site.line },
          details:
            site.call === undefined
              ? undefined
              : ({
                  positional: site.call.positional,
                  keywords: site.call.keywords,
                } satisfies UsageDetails),
        }));
        const existing = byCaller.get(key);
        const mapped = usages.map((u) => (u.details === undefined ? { location: u.location } : u));
        if (existing === undefined)
          byCaller.set(key, {
            kind: 'value',
            reference: { specifier: use.module, name: use.name },
            usages: mapped.slice(0, MAX_USAGES_PER_CONTRACT),
            confidence: 'high',
            evidence: 'python-import',
            dialect: 'python-modules',
          });
        else
          existing.usages.push(
            ...mapped.slice(0, Math.max(0, MAX_USAGES_PER_CONTRACT - existing.usages.length)),
          );
      }
    }

    const exposes: ExposedContract[] = [];
    for (const [module, { file, exports }] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
      const emit = (name: string, found: PublicName, at: { file: string; line: number }) =>
        exposes.push({
          kind: found.kind,
          name,
          location: { path: at.file, line: at.line },
          signature: found.signature,
          exposedVia: `python:${module}`,
          confidence: 'high',
          dialect: 'python-modules',
        });
      for (const d of exports.defined) emit(d.name, d, { file, line: d.line });
      for (const r of exports.reexports) {
        const found = resolve(modules, r.from, r.original, 0);
        if (found !== undefined && !exports.defined.some((d) => d.name === r.name))
          emit(r.name, found.name, { file: found.file, line: found.name.line });
      }
    }
    const consumes = [...byCaller.values()].sort(
      (a, b) =>
        a.reference.specifier.localeCompare(b.reference.specifier) ||
        a.reference.name.localeCompare(b.reference.name),
    );
    return { exposes, consumes, problems: [] };
  },
});

/** Follows a re-exported name to the module that defines it, through chains of `__init__` imports. */
function resolve(
  modules: ReadonlyMap<string, { file: string; exports: ModuleExports }>,
  module: string,
  name: string,
  depth: number,
): { name: PublicName; file: string } | undefined {
  const m = modules.get(module);
  if (m === undefined || depth > MAX_REEXPORT_DEPTH) return undefined;
  const own = m.exports.defined.find((d) => d.name === name);
  if (own !== undefined) return { name: own, file: m.file };
  const again = m.exports.reexports.find((r) => r.name === name);
  return again === undefined ? undefined : resolve(modules, again.from, again.original, depth + 1);
}
