import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../../../src/extractors/contracts/toolchain.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { pythonPack } from '../../../../../src/extractors/languages/python/pack.js';
import { installToolchains } from '../../../../../src/extractors/toolchains/index.js';
import { findPython } from '../../../../helpers/python.js';

const python = findPython();

async function scan(files: Record<string, string>) {
  // Python is detected from a manifest, so a case with none of its own gets a requirements file.
  const hasManifest = Object.keys(files).some((f) =>
    /(?:^|\/)(?:pyproject\.toml|setup\.cfg|setup\.py|Pipfile|requirements.*\.txt)$/.test(f),
  );
  const repo = memoryRepo(
    new Map(Object.entries(hasManifest ? files : { 'requirements.txt': 'flask\n', ...files })),
  );
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['python-package']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const deps = (r: Awaited<ReturnType<typeof scan>>) =>
  r.consumes.map((c) => `${c.reference.specifier} ${JSON.stringify(c.usages[0]?.details)}`);

describe.skipIf(python === undefined)('python-package', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('reads Poetry: name, caret ranges, tables with git or path, and groups', async () => {
    const result = await scan({
      'pyproject.toml': `[tool.poetry]
name = "my_app"
version = "0.4.0"
[tool.poetry.dependencies]
python = "^3.11"
requests = "^2.31"
mylib = { git = "https://example.com/mylib.git" }
[tool.poetry.group.test.dependencies]
pytest = { version = ">=8", optional = true }`,
    });
    expect(result.exposes.map((e) => [e.name, e.exposedVia, e.signature])).toEqual([
      ['my-app', 'pypi:my-app', { version: '0.4.0' }],
    ]);
    expect(deps(result)).toEqual([
      'pypi:mylib {"group":"dependencies","range":"*","local":true}',
      'pypi:pytest {"group":"test","range":">=8"}',
      'pypi:requests {"group":"dependencies","range":"^2.31"}',
    ]);
  });

  it('reads setup.cfg, with extras and console scripts', async () => {
    const result = await scan({
      'setup.cfg': `[metadata]
name = legacy-tool
version = 1.2

[options]
python_requires = >=3.8
install_requires =
    click>=8
    rich

[options.extras_require]
dev =
    pytest

[options.entry_points]
console_scripts =
    legacy = legacy.cli:main`,
    });
    expect(result.exposes[0]).toMatchObject({
      name: 'legacy-tool',
      signature: { version: '1.2', requiresPython: '>=3.8', scripts: ['legacy'] },
    });
    expect(deps(result)).toEqual([
      'pypi:click {"group":"dependencies","range":">=8"}',
      'pypi:pytest {"group":"optional:dev","range":"*"}',
      'pypi:rich {"group":"dependencies","range":"*"}',
    ]);
  });

  it('reads the literals of setup.py and ignores what it computes', async () => {
    const result = await scan({
      'setup.py': `from setuptools import setup
setup(
    name="old-style",
    version=read_version(),
    install_requires=["attrs>=21", "six"],
    extras_require={"docs": ["sphinx"]},
    entry_points={"console_scripts": ["old = old.main:run"]},
)`,
    });
    expect(result.exposes[0]).toMatchObject({ name: 'old-style', signature: { scripts: ['old'] } });
    expect(result.exposes[0]?.signature).not.toHaveProperty('version');
    expect(deps(result).sort()).toEqual([
      'pypi:attrs {"group":"dependencies","range":">=21"}',
      'pypi:six {"group":"dependencies","range":"*"}',
      'pypi:sphinx {"group":"optional:docs","range":"*"}',
    ]);
  });

  it('resolves Pipfile and Pipfile.lock, and reads each workspace package from its own folder', async () => {
    const result = await scan({
      Pipfile: `[packages]\nflask = ">=3"\n[dev-packages]\npytest = "*"`,
      'Pipfile.lock': JSON.stringify({ default: { flask: { version: '==3.0.2' } }, develop: {} }),
    });
    expect(deps(result)).toEqual([
      'pypi:flask {"group":"dependencies","range":">=3","resolved":"3.0.2"}',
      'pypi:pytest {"group":"dev","range":"*"}',
    ]);
    const nested = await scan({
      'svc/requirements.txt': 'django==5\n',
      'requirements.txt': 'flask\n',
    });
    expect(nested.consumes.map((c) => c.reference.specifier).sort()).toContain('pypi:flask');
  });

  it('survives a pyproject that is not TOML, and a lockfile that is garbage', async () => {
    const result = await scan({
      'pyproject.toml': '[project\nname =',
      'requirements.txt': 'flask==3.0\n',
      'poetry.lock': '\u0000\u0001 not toml',
    });
    expect(result.runs[0]?.status).toBe('ok');
    expect(deps(result)).toEqual([
      'pypi:flask {"group":"requirements","range":"==3.0","resolved":"3.0"}',
    ]);
    expect(result.problems[0]?.path).toBe('pyproject.toml');
  });
});
