import { z } from 'zod';
import type { Dependencies } from '../../../contracts/detection.js';

/** PEP 503 normalisation, so `Django`, `django_rest` and `django.rest` compare equal. */
export function normalisePythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/** Parses one PEP 508 requirement such as `fastapi[all]==0.115.0 ; python_version>"3.8"`. */
export function parseRequirement(line: string): [string, string | undefined] | undefined {
  const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(==\s*[^\s;,]+)?/.exec(line);
  if (match?.[1] === undefined) return undefined;
  return [normalisePythonName(match[1]), match[2]?.replace(/^==\s*/, '')];
}

export function requirementsDependencies(text: string): Dependencies {
  const deps: Dependencies = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (line === '' || line.startsWith('#') || line.startsWith('-')) continue;
    const parsed = parseRequirement(line);
    if (parsed !== undefined) deps.set(parsed[0], parsed[1]);
  }
  return deps;
}

const tomlTable = z.record(z.string(), z.unknown());

export const pyprojectSchema = z.object({
  project: z
    .object({
      'requires-python': z.string().optional(),
      dependencies: z.array(z.string()).optional(),
      'optional-dependencies': z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
  tool: z
    .object({
      poetry: z
        .object({
          dependencies: tomlTable.optional(),
          'dev-dependencies': tomlTable.optional(),
          group: z.record(z.string(), z.object({ dependencies: tomlTable.optional() })).optional(),
        })
        .optional(),
    })
    .optional(),
});

export function pyprojectDependencies(pyproject: z.infer<typeof pyprojectSchema>): Dependencies {
  const deps: Dependencies = new Map();
  const project = pyproject.project;
  for (const requirement of [
    ...(project?.dependencies ?? []),
    ...Object.values(project?.['optional-dependencies'] ?? {}).flat(),
  ]) {
    const parsed = parseRequirement(requirement);
    if (parsed !== undefined) deps.set(parsed[0], parsed[1]);
  }
  const poetry = pyproject.tool?.poetry;
  const poetryTables = [
    poetry?.dependencies,
    poetry?.['dev-dependencies'],
    ...Object.values(poetry?.group ?? {}).map((g) => g.dependencies),
  ];
  for (const table of poetryTables) addTableDependencies(deps, table);
  deps.delete('python');
  return deps;
}

export const pipfileSchema = z.object({
  requires: z
    .object({ python_version: z.string().optional(), python_full_version: z.string().optional() })
    .optional(),
  packages: tomlTable.optional(),
  'dev-packages': tomlTable.optional(),
});

export function pipfileDependencies(pipfile: z.infer<typeof pipfileSchema>): Dependencies {
  const deps: Dependencies = new Map();
  addTableDependencies(deps, pipfile.packages);
  addTableDependencies(deps, pipfile['dev-packages']);
  return deps;
}

function addTableDependencies(
  deps: Dependencies,
  table: Record<string, unknown> | undefined,
): void {
  for (const [name, spec] of Object.entries(table ?? {})) {
    // Only exact pins carry a version; ranges such as `^1.2` or `*` are left out.
    const exact =
      typeof spec === 'string' && /^(==?)?\s*\d[\w.+-]*$/.test(spec)
        ? spec.replace(/^==?\s*/, '')
        : undefined;
    deps.set(normalisePythonName(name), exact);
  }
}
