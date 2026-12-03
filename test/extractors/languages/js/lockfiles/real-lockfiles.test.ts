import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

const ROOT = path.resolve('test/fixtures/lockfiles');

/** A small monorepo as each package manager really wrote it (see the README next to the fixtures). */
function load(name: string): Record<string, string> {
  const dir = path.join(ROOT, name);
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    files[path.relative(dir, full).split(path.sep).join('/')] = readFileSync(full, 'utf8');
  }
  // Detection names a package manager only for a package that has JavaScript in it.
  for (const pkg of ['.', 'packages/a', 'packages/b'])
    files[pkg === '.' ? 'index.js' : `${pkg}/index.js`] = '';
  return files;
}

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile, problems } = await detectRepoStack(repo, {
    availableExtractors: new Set(['npm-package']),
    registry,
  });
  const result = await runExtractors({ repoId: 'mono', repo, profile, registry });
  return { profile, problems, result };
}

/** The details of a dependency's one usage in package.json. */
const detailsOf = (consumed: { usages: { details?: unknown }[] } | undefined) =>
  consumed?.usages[0]?.details as Record<string, unknown> | undefined;

const FIXTURES = [
  ['package-lock.json (npm 11)', 'npm', 'npm'],
  ['yarn.lock (Yarn 1.22)', 'yarn1', 'yarn'],
  ['yarn.lock (Yarn 4.5, berry)', 'yarn4', 'yarn'],
  ['pnpm-lock.yaml (pnpm 9, lockfile 9.0)', 'pnpm9', 'pnpm'],
  ['pnpm-lock.yaml (pnpm 8, lockfile 6.0)', 'pnpm8', 'pnpm'],
  ['pnpm-lock.yaml (pnpm 7, lockfile 5.4)', 'pnpm7', 'pnpm'],
  ['bun.lock (Bun 1.2)', 'bun', 'bun'],
] as const;

/**
 * What every package manager must agree on for the same project: the root asks for semver ^7.5.0,
 * `@mono/a` for ms ^2.1.0 and semver ^7.6.0, `@mono/b` for ms 2.0.0, so the two packages install
 * different versions of ms from one lockfile.
 */
describe.each(FIXTURES)('the monorepo as %s wrote it', (_label, fixture, manager) => {
  it('finds one package per workspace, each with the package manager', async () => {
    const { profile } = await scan(load(fixture));
    expect(profile.packages.map((p) => p.path)).toEqual(['.', 'packages/a', 'packages/b']);
    // The root manifest of the Yarn 4 project says `yarn@4.5.3`; the others are named by their lockfile.
    for (const pkg of profile.packages) expect(pkg.packageManager?.split('@')[0]).toBe(manager);
  });

  it('reads each package its own installed versions from the shared lockfile', async () => {
    const { result } = await scan(load(fixture));
    const resolved = (pkgDir: string, dep: string): unknown =>
      detailsOf(
        result.consumes.find((c) => c.packagePath === pkgDir && c.reference.specifier === dep),
      )?.resolved;
    expect(resolved('.', 'semver')).toMatch(/^7\.\d+\.\d+$/);
    expect(resolved('packages/a', 'ms')).toBe('2.1.3');
    expect(resolved('packages/a', 'semver')).toMatch(/^7\.\d+\.\d+$/);
    expect(resolved('packages/b', 'ms')).toBe('2.0.0');
    // The same range at the root and in `a` is the same installed version.
    expect(resolved('.', 'semver')).toBe(resolved('packages/a', 'semver'));
  });

  it('does not invent a version for the workspace package another one depends on', async () => {
    const { result } = await scan(load(fixture));
    const onB = result.consumes.find(
      (c) => c.packagePath === 'packages/a' && c.reference.specifier === '@mono/b',
    );
    expect(detailsOf(onB)).toBeDefined();
    expect(detailsOf(onB)?.resolved).toBeUndefined();
  });

  it('exposes each workspace package under its own name and version', async () => {
    const { result } = await scan(load(fixture));
    expect(
      result.exposes
        .filter((e) => e.kind === 'package')
        .map((e) => [e.name, (e.signature as { version?: string }).version])
        .sort(),
    ).toEqual([
      ['@mono/a', '1.0.0'],
      ['@mono/b', '2.0.0'],
      ['mono', '0.0.0'],
    ]);
  });

  it('records the extractor version that reads them, so brains made before can be told apart', async () => {
    const { result } = await scan(load(fixture));
    expect(result.extractorVersions['npm-package']).toBe('1.1.0');
  });

  it('reports no problem with a lockfile a real package manager wrote', async () => {
    const { problems } = await scan(load(fixture));
    expect(problems).toEqual([]);
  });
});
