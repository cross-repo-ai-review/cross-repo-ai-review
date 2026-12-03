import {
  matchDependencyRules,
  matchFileRules,
  type Dependencies,
  type Detection,
  type DetectionContext,
  type PackageAnalysis,
  type PackDetection,
  type RepoPackage,
} from '../../../contracts/detection.js';
import type { ManifestReader } from '../../../contracts/manifest-reader.js';
import { baseName, directoryOf, pathIn } from '../../../contracts/paths.js';
import {
  pipfileDependencies,
  pipfileSchema,
  pyprojectDependencies,
  pyprojectSchema,
  requirementsDependencies,
} from './manifests.js';
import { PYTHON_FILE_RULES, PYTHON_RULES } from './rules.js';

const PYTHON_LOCKFILES: readonly [string, string][] = [
  ['poetry.lock', 'poetry'],
  ['uv.lock', 'uv'],
  ['Pipfile.lock', 'pipenv'],
];

/** Python 2 is detected and reported as unsupported in v1 (architecture: Supported versions). */
const PYTHON_2: Detection = {
  label: 'python2',
  version: undefined,
  kind: 'signal',
  extractors: [],
  priority: 0,
};

/** The Python pack's part of stack detection: projects, requirements, frameworks, Python 2. */
export const pythonDetection: PackDetection = {
  languageExtractor: 'python-modules',

  /** Every subdirectory with its own `pyproject.toml`, `setup.py` or `setup.cfg` is a Python project. */
  packageDirs({ files }: DetectionContext): Promise<string[]> {
    return Promise.resolve(
      [...files]
        .filter((f) => ['pyproject.toml', 'setup.py', 'setup.cfg'].includes(baseName(f)))
        .map(directoryOf)
        .filter((dir) => dir !== '.'),
    );
  },

  async analyse(
    pkg: RepoPackage,
    { files, reader }: DetectionContext,
  ): Promise<PackageAnalysis | undefined> {
    const at = (name: string) => pathIn(pkg.dir, name);
    const deps = await pythonDependencies(pkg, files, reader);
    const hasPython = pkg.files.some((f) => f.endsWith('.py'));
    const detections = [
      ...matchDependencyRules(PYTHON_RULES, deps, (name) => deps.get(name)),
      ...matchFileRules(PYTHON_FILE_RULES, pkg.files),
      ...((await declaresPython2(pkg.dir, files, reader)) ? [PYTHON_2] : []),
    ];
    const hasSetupPy = files.has(at('setup.py')) || files.has(at('setup.cfg'));
    if (!hasPython && deps.size === 0 && detections.length === 0 && !hasSetupPy) return undefined;

    const applicable = new Set(detections.flatMap((d) => d.extractors));
    if (hasPython)
      for (const e of ['python-modules', 'http-client', 'env-config']) applicable.add(e);
    if (deps.size > 0 || hasSetupPy) applicable.add('python-package');

    const packageManager = hasPython
      ? (PYTHON_LOCKFILES.find(([file]) => files.has(at(file)) || files.has(file))?.[1] ?? 'pip')
      : undefined;
    return {
      languages: hasPython ? ['python'] : [],
      detections,
      applicable: [...applicable],
      runtimes: hasPython ? ['python'] : [],
      ...(packageManager === undefined ? {} : { packageManager }),
    };
  },
};

async function pythonDependencies(
  pkg: RepoPackage,
  files: ReadonlySet<string>,
  reader: ManifestReader,
): Promise<Dependencies> {
  const at = (name: string) => pathIn(pkg.dir, name);
  const deps: Dependencies = new Map();
  const merge = (more: Dependencies | undefined) => {
    for (const [name, version] of more ?? []) {
      if (!deps.has(name) || version !== undefined) deps.set(name, version);
    }
  };
  if (files.has(at('pyproject.toml'))) {
    const pyproject = await reader.validated(at('pyproject.toml'), 'toml', pyprojectSchema);
    merge(pyproject === undefined ? undefined : pyprojectDependencies(pyproject));
  }
  if (files.has(at('Pipfile'))) {
    const pipfile = await reader.validated(at('Pipfile'), 'toml', pipfileSchema);
    merge(pipfile === undefined ? undefined : pipfileDependencies(pipfile));
  }
  for (const file of pkg.files.filter((f) => /^requirements[\w.-]*\.txt$/.test(baseName(f)))) {
    const text = await reader.text(file);
    merge(text === undefined ? undefined : requirementsDependencies(text));
  }
  return deps;
}

/**
 * True when the project pins itself to Python 2: `.python-version` or `runtime.txt` naming 2.x,
 * a Pipfile `python_version` of 2.x, or a `requires-python` capped below 3.
 */
async function declaresPython2(
  dir: string,
  files: ReadonlySet<string>,
  reader: ManifestReader,
): Promise<boolean> {
  const at = (name: string) => pathIn(dir, name);
  for (const file of ['.python-version', 'runtime.txt']) {
    if (!files.has(at(file))) continue;
    const first = (await reader.text(at(file)))?.trim().split(/\s+/)[0] ?? '';
    if (/^(python-)?2(\.|$)/.test(first)) return true;
  }
  if (files.has(at('Pipfile'))) {
    const requires = (await reader.validated(at('Pipfile'), 'toml', pipfileSchema))?.requires;
    if (/^2(\.|$)/.test(requires?.python_version ?? requires?.python_full_version ?? ''))
      return true;
  }
  if (files.has(at('pyproject.toml'))) {
    const spec = (await reader.validated(at('pyproject.toml'), 'toml', pyprojectSchema))?.project?.[
      'requires-python'
    ];
    if (spec !== undefined && /<\s*3(\.0)?(\s|,|$)/.test(spec)) return true;
  }
  return false;
}
