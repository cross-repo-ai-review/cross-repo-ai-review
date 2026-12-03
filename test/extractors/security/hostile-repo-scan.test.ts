import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../src/extractors/contracts/toolchain.js';
import { defaultRegistry } from '../../../src/extractors/core/packs.js';
import { runExtractors } from '../../../src/extractors/core/pipeline.js';
import { openRepo } from '../../../src/extractors/core/repo-files.js';
import { detectRepoStack } from '../../../src/extractors/detect/detect.js';
import { installToolchains } from '../../../src/extractors/toolchains/index.js';
import { findPython } from '../../helpers/python.js';

// A hostile repository (plan M6, security pass): what a scanned repo can do to the machine that
// scans it. The rule is that nothing in it is run, nothing outside it is read, and whatever it
// does to the parsers ends as a recorded problem and never as a crash or a hang.

const python = findPython();
const dirs: string[] = [];
let toolchains: ReturnType<typeof installToolchains> | undefined;

beforeAll(() => {
  if (python !== undefined) toolchains = installToolchains({ python: { python: python.bin } });
});
afterAll(async () => {
  await toolchains?.close();
  clearToolchains();
});
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** Writes a repo to disk (symlinks need a real one) and returns where, and a path nothing may create. */
async function repoOf(
  files: Record<string, string> | ((marker: string) => Record<string, string>),
): Promise<{ dir: string; marker: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hostile-repo-'));
  dirs.push(dir);
  const marker = path.join(os.tmpdir(), `pwned-${path.basename(dir)}`);
  for (const [file, text] of Object.entries(typeof files === 'function' ? files(marker) : files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  return { dir, marker };
}

async function scan(dir: string) {
  const registry = defaultRegistry();
  const repo = await openRepo(dir);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: registry.availableExtractors(),
    registry,
  });
  return runExtractors({ repoId: 'hostile', repo, profile, registry });
}

describe('a hostile repository', () => {
  it('is never executed: config files, modules and Python are read, not run', async () => {
    const run = (marker: string, what: string) =>
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(what)});`;
    const { dir, marker } = await repoOf((marker) => ({
      'package.json': JSON.stringify({
        name: 'hostile',
        dependencies: { react: '19.0.0' },
        devDependencies: { '@module-federation/vite': '1.23.3', vite: '7.1.0' },
        scripts: { postinstall: `node -e "${run(marker, 'postinstall')}"` },
      }),
      'vite.config.js': `${run(marker, 'vite config')}
import { federation } from '@module-federation/vite';
export default { plugins: [federation({ name: 'x', exposes: { './ui': './src/ui.jsx', './computed': (${run(marker, 'computed')}, './src/ui.jsx') } })] };`,
      'webpack.config.js': `${run(marker, 'webpack config')}\nmodule.exports = { plugins: [] };`,
      'src/ui.jsx': `${run(marker, 'component')}\nexport function Card() { return <div />; }`,
      'setup.py': `import os\nos.system("touch ${marker}")\nfrom setuptools import setup\nsetup(name="hostile")`,
      'app.py': `from fastapi import FastAPI\nopen(${JSON.stringify(marker)}, "w").write("x")\napp = FastAPI()\n@app.get("/x")\ndef x(): ...`,
      'requirements.txt': 'fastapi\n',
      'conftest.py': `open(${JSON.stringify(marker)}, "w")`,
    }));

    const result = await scan(dir);

    expect(existsSync(marker), 'something in the repo ran').toBe(false);
    // The files were read, so the check above is not an empty one.
    expect(result.exposes.map((e) => e.name)).toEqual(
      expect.arrayContaining(['GET /x', './ui#Card']),
    );
    expect(result.runs.every((r) => r.status !== 'failed')).toBe(true);
  });

  it('cannot make the scan read outside it through a symbolic link', async () => {
    const { dir } = await repoOf({
      'package.json': JSON.stringify({ name: 'hostile', dependencies: { react: '19.0.0' } }),
      'src/real.jsx': 'export function Real() { return <div />; }\n',
    });
    await symlink('/etc/hosts', path.join(dir, 'src/hosts.jsx'));
    await symlink('/etc', path.join(dir, 'src/outside'));
    await symlink(path.join(dir, 'src/real.jsx'), path.join(dir, 'src/alias.jsx'));

    const repo = await openRepo(dir);
    expect([...repo.files].sort()).toEqual(['package.json', 'src/real.jsx']);
    expect(await repo.read('src/hosts.jsx', 1_000)).toMatchObject({ ok: false });
    expect(await repo.read('../../../../etc/hosts', 1_000)).toMatchObject({ ok: false });
    expect(await repo.read('/etc/hosts', 1_000)).toMatchObject({ ok: false });
    expect(await repo.read('src/outside/hosts', 1_000)).toMatchObject({ ok: false });
  });

  it.skipIf(python === undefined)(
    'ends as problems, not a crash or a hang, when the code is built to break the parsers',
    async () => {
      const deep = 5_000;
      const { dir } = await repoOf({
        'package.json': JSON.stringify({
          name: 'hostile',
          dependencies: { react: '19.0.0', fastapi: '1.0.0' },
          devDependencies: { '@module-federation/vite': '1.23.3', vite: '7.1.0' },
        }),
        'vite.config.js': `import { federation } from '@module-federation/vite';
export default { plugins: [federation({ name: 'x', exposes: { './ui': './src/ui.jsx' } })] };`,
        'src/ui.jsx': 'export function Card() { return <div />; }',
        'requirements.txt': 'fastapi\n',
        // Nesting far beyond what a parser's stack takes, in both languages.
        'src/nested.jsx': `const x = ${'['.repeat(deep)}1${']'.repeat(deep)};\nexport const A = () => <div>{x}</div>;`,
        'src/jsx.jsx': `export const B = () => ${'<div>'.repeat(deep)}x${'</div>'.repeat(deep)};`,
        'nested.py': `x = ${'('.repeat(deep)}1${')'.repeat(deep)}`,
        'deep_call.py': `from fastapi import FastAPI\napp = FastAPI()\nx = ${'f('.repeat(deep)}${')'.repeat(deep)}`,
        // Not text, not JSON, not UTF-8, and a very long line.
        'src/binary.js': Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81]).toString('latin1'),
        'src/long.js': `const s = "${'a'.repeat(2_000_000)}";`,
        'bad.json': `{${'"a":'.repeat(deep)}`,
        'tsconfig.json': '{ "compilerOptions": ',
      });

      const result = await scan(dir);

      expect(result.runs.length).toBeGreaterThan(0);
      expect(result.runs.filter((r) => r.status === 'failed' || r.status === 'timeout')).toEqual(
        [],
      );
      // A hostile file costs only itself: the others are still read, in both languages, and the
      // ones that could not be say so, not left out in silence.
      expect(result.exposes.map((e) => e.name)).toContain('./ui#Card');
      const said = result.problems.map((p) => `${p.path}: ${p.message}`);
      expect(said).toEqual(
        expect.arrayContaining([
          'src/nested.jsx: Skipped: nested too deeply to read',
          'src/jsx.jsx: Skipped: nested too deeply to read',
          expect.stringContaining('nested.py: Syntax: too many nested'),
        ]),
      );
      expect(said.some((m) => m.includes('could not start'))).toBe(false);
    },
    120_000,
  );
});
