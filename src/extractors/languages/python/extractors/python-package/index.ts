import { z } from 'zod';
import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import { baseName, directoryOf, pathIn } from '../../../../contracts/paths.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';
import type { PythonSession } from '../../session.js';
import { lockedVersions } from './lockfiles.js';
import { readRequirementsFile, type DeclaredDependency } from './requirements.js';
import {
  pyprojectSchema,
  readPyproject,
  readSetupCfg,
  readSetupPy,
  type ManifestInfo,
} from './sources.js';

const REQUIREMENTS = /^requirements(?:[-_.][\w.-]+)?\.(?:txt|in)$/i;
const PIPFILE = z.looseObject({
  packages: z.record(z.string(), z.unknown()).optional(),
  'dev-packages': z.record(z.string(), z.unknown()).optional(),
});

/** Where a dependency is declared, so its line can be shown and a lock can resolve it. */
interface Found extends DeclaredDependency {
  file: string;
  text: string;
}

/**
 * `python-package`: the distribution a Python project publishes (`package` contract named by its
 * normalised name, `pypi:<name>`, with version, `requires-python` and console scripts) and every
 * dependency it declares, from `pyproject.toml` (PEP 621, PEP 735 groups, Poetry, uv),
 * `setup.cfg`, a literal `setup.py`, requirements files and `Pipfile`, with the version a
 * lockfile (`poetry.lock`, `uv.lock`, `Pipfile.lock`) installed. A dependency's specifier is
 * `pypi:<name>`, so it never meets an npm package of the same name.
 */
export const pythonPackage = defineExtractor<PythonSession>({
  name: 'python-package',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'python-manifest', range: '*', dialect: 'manifest' }],
  detect: () => true,
  async extract(input, { session }) {
    const dir = input.package.path;
    const files = session.sources.files;
    const problems: ScanProblem[] = [];
    const found: Found[] = [];
    let primary: ManifestInfo | undefined;
    let primaryFile = '';

    const take = (file: string, info: ManifestInfo, text: string) => {
      found.push(...info.dependencies.map((d) => ({ ...d, file, text })));
      if (primary === undefined && info.name !== undefined) {
        primary = info;
        primaryFile = file;
      }
    };

    const pyproject = pathIn(dir, 'pyproject.toml');
    if (files.has(pyproject)) {
      const data = await session.reader.validated(pyproject, 'toml', pyprojectSchema);
      const text = (await session.reader.text(pyproject)) ?? '';
      if (data !== undefined) take(pyproject, readPyproject(data), text);
    }
    const cfg = pathIn(dir, 'setup.cfg');
    if (files.has(cfg)) {
      const text = await session.reader.text(cfg);
      if (text !== undefined) take(cfg, readSetupCfg(text), text);
    }
    const setup = pathIn(dir, 'setup.py');
    if (files.has(setup)) {
      const tree = await session.sources.get(setup);
      const text = (await session.sources.text(setup)) ?? '';
      if (tree !== undefined) take(setup, readSetupPy(tree), text);
    }
    const pipfile = pathIn(dir, 'Pipfile');
    if (files.has(pipfile)) {
      const data = await session.reader.validated(pipfile, 'toml', PIPFILE);
      const text = (await session.reader.text(pipfile)) ?? '';
      const deps: DeclaredDependency[] = [];
      for (const [group, tableOf] of [
        ['dependencies', data?.packages],
        ['dev', data?.['dev-packages']],
      ] as const)
        for (const [name, spec] of Object.entries(tableOf ?? {})) {
          const range =
            typeof spec === 'string'
              ? spec
              : typeof (spec as { version?: unknown } | null)?.version === 'string'
                ? (spec as { version: string }).version
                : '*';
          const parsed = readRequirementsFile(
            `${name}${/^[=<>!~]/.test(range) ? range : ''}`,
            group,
          )[0];
          if (parsed !== undefined)
            deps.push({ ...parsed, range: range === '*' ? '*' : range.replace(/\s+/g, '') });
        }
      take(pipfile, { scripts: [], dependencies: deps }, text);
    }
    for (const file of [...files].sort()) {
      if (directoryOf(file) !== dir || !REQUIREMENTS.test(baseName(file))) continue;
      const text = await session.reader.text(file);
      const group = baseName(file)
        .replace(/\.(?:txt|in)$/i, '')
        .toLowerCase();
      if (text !== undefined)
        take(file, { scripts: [], dependencies: readRequirementsFile(text, group) }, text);
    }
    problems.push(
      ...session.reader.problems.filter(
        (p) => files.has(p.path) && (p.path === pyproject || p.path === cfg || p.path === pipfile),
      ),
    );

    const exposes: ExposedContract[] = [];
    const info: ManifestInfo | undefined = primary;
    if (info?.name !== undefined) {
      exposes.push({
        kind: 'package',
        name: info.name,
        location: {
          path: primaryFile,
          line: lineOf((await session.reader.text(primaryFile)) ?? '', info.written ?? info.name),
        },
        signature: {
          ...(info.version === undefined ? {} : { version: info.version }),
          ...(info.requiresPython === undefined ? {} : { requiresPython: info.requiresPython }),
          ...(info.scripts.length === 0 ? {} : { scripts: info.scripts }),
        },
        exposedVia: `pypi:${info.name}`,
        confidence: 'high',
        dialect: 'manifest',
      });
    }

    const locked = await lockedVersions(session.reader, files, dir);
    const consumes: ConsumedContract[] = found
      .sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          a.group.localeCompare(b.group) ||
          a.name.localeCompare(b.name),
      )
      .map((d) => {
        const pinned = /^==\s*([^,\s*]+)$/.exec(d.range)?.[1];
        const resolved = locked.get(d.name) ?? pinned;
        return {
          kind: 'package' as const,
          reference: { specifier: `pypi:${d.name}`, name: '*' },
          usages: [
            {
              location: { path: d.file, line: lineOf(d.text, d.needle) },
              snippet: d.needle.slice(0, 200),
              details: {
                group: d.group,
                range: d.range,
                ...(resolved === undefined ? {} : { resolved }),
                ...(d.local ? { local: true } : {}),
              } satisfies UsageDetails,
            },
          ],
          confidence: 'high' as const,
          evidence: 'manifest',
          dialect: 'manifest',
        };
      });
    return { exposes, consumes, problems };
  },
});

/** The first line that mentions `needle` as a whole word; the top of the file when none does. */
function lineOf(text: string, needle: string): number {
  const pattern = new RegExp(
    `(?<![\\w.-])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`,
    'i',
  );
  const index = text.split(/\r?\n/).findIndex((l) => pattern.test(l));
  return index === -1 ? 1 : index + 1;
}
