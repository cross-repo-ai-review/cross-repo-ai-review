import ts from 'typescript';
import { z } from 'zod';
import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import { pathIn } from '../../../../contracts/paths.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import { lockfilesFor } from '../../lockfiles/index.js';
import type { JsSession } from '../../session.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

const dependencyGroup = z.record(z.string(), z.string()).optional();
const manifestSchema = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
  private: z.boolean().optional(),
  main: z.string().optional(),
  module: z.string().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  exports: z.unknown().optional(),
  engines: z.record(z.string(), z.string()).optional(),
  dependencies: dependencyGroup,
  devDependencies: dependencyGroup,
  peerDependencies: dependencyGroup,
  optionalDependencies: dependencyGroup,
});

const GROUPS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;
// Ranges that point inside the same repo or machine rather than at a registry version.
const LOCAL_RANGE = /^(?:workspace:|file:|link:|portal:)/;

/**
 * `npm-package`: the package other repos install (name, version, entry points, bin,
 * peer dependencies, engines) and every dependency it declares, with the declared range,
 * the version its lockfile installed (package-lock.json, yarn.lock, pnpm-lock.yaml or bun.lock)
 * and the line in package.json.
 */
export const npmPackage = defineExtractor<JsSession>({
  name: 'npm-package',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  // Manifests have one format; the lockfile formats only add the installed version.
  supports: [{ framework: 'npm-manifest', range: '*', dialect: 'manifest' }],
  detect: () => true,
  async extract(input, { session }) {
    const file = pathIn(input.package.path, 'package.json');
    if (!session.sources.files.has(file)) return { exposes: [], consumes: [], problems: [] };
    const manifest = await session.reader.validated(file, 'json', manifestSchema);
    const text = await session.reader.text(file);
    // The shared reader records why a manifest could not be used; report it with this run.
    const problems = session.reader.problems.filter((p) => p.path === file);
    if (manifest === undefined || text === undefined)
      return { exposes: [], consumes: [], problems };
    const lines = keyLines(file, text);
    const resolver = await lockfilesFor(session.reader, session.sources.files).resolverFor(
      input.package.path,
      input.package.packageManager,
    );

    const exposes: ExposedContract[] = [];
    if (manifest.name !== undefined) {
      exposes.push({
        kind: 'package',
        name: manifest.name,
        location: { path: file, line: lines.get('name') ?? 1 },
        signature: packageSignature(manifest),
        exposedVia: `npm:${manifest.name}`,
        confidence: 'high',
        dialect: 'manifest',
      });
    }

    const consumes: ConsumedContract[] = [];
    for (const group of GROUPS) {
      for (const [dep, range] of Object.entries(manifest[group] ?? {}).sort(([a], [b]) =>
        compare(a, b),
      )) {
        const version = resolver?.versionOf(dep, range);
        consumes.push({
          kind: 'package',
          reference: { specifier: dep, name: '*' },
          usages: [
            {
              location: { path: file, line: lines.get(`${group}.${dep}`) ?? 1 },
              snippet: `"${dep}": "${range}"`.slice(0, 200),
              details: {
                group,
                range,
                ...(version === undefined ? {} : { resolved: version }),
                ...(LOCAL_RANGE.test(range) ? { local: true } : {}),
              } satisfies UsageDetails,
            },
          ],
          confidence: 'high',
          evidence: 'manifest',
          dialect: 'manifest',
        });
      }
    }
    return { exposes, consumes, problems };
  },
});

/** JSON values a package signature holds. */
type Json = string | number | boolean | Json[] | { [key: string]: Json };

function packageSignature(m: z.infer<typeof manifestSchema>): { [key: string]: Json } {
  const signature: { [key: string]: Json } = {};
  if (m.version !== undefined) signature.version = m.version;
  if (m.private === true) signature.private = true;
  const entries = { main: m.main, module: m.module, types: m.types ?? m.typings };
  for (const [key, value] of Object.entries(entries))
    if (value !== undefined) signature[key] = value;
  const subpaths = exportSubpaths(m.exports);
  if (subpaths.length > 0) signature.exports = subpaths;
  if (m.bin !== undefined) {
    signature.bin = typeof m.bin === 'string' ? [m.name ?? 'bin'] : Object.keys(m.bin).sort();
  }
  if (m.peerDependencies !== undefined)
    signature.peerDependencies = sortedRecord(m.peerDependencies);
  if (m.engines !== undefined) signature.engines = sortedRecord(m.engines);
  return signature;
}

/** The public subpaths of `exports` (`.`, `./icons`, `./internal/*`); `null` entries are hidden. */
function exportSubpaths(exports: unknown): string[] {
  if (exports === undefined || exports === null) return [];
  if (typeof exports !== 'object' || Array.isArray(exports)) return ['.'];
  const keys = Object.entries(exports as Record<string, unknown>);
  if (!keys.some(([k]) => k.startsWith('.'))) return ['.'];
  return keys
    .filter(([k, v]) => k.startsWith('.') && v !== null)
    .map(([k]) => k)
    .sort();
}

function sortedRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => compare(a, b)));
}

/**
 * Line of each top-level key and of each dependency (`dependencies.react`), read with the
 * TypeScript JSON parser so findings can point at the exact line in package.json.
 */
function keyLines(file: string, text: string): Map<string, number> {
  const lines = new Map<string, number>();
  const sf = ts.parseJsonText(file, text);
  const root = sf.statements[0]?.expression;
  if (root === undefined || !ts.isObjectLiteralExpression(root)) return lines;
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  for (const prop of root.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name)) continue;
    const key = prop.name.text;
    lines.set(key, lineOf(prop));
    if (ts.isObjectLiteralExpression(prop.initializer)) {
      for (const inner of prop.initializer.properties) {
        if (ts.isPropertyAssignment(inner) && ts.isStringLiteral(inner.name))
          lines.set(`${key}.${inner.name.text}`, lineOf(inner));
      }
    }
  }
  return lines;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
