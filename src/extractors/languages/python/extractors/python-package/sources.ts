import { z } from 'zod';
import {
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { lastName, keyword, stringOf } from '../../call-args.js';
import { normalisePythonName } from '../../detection/manifests.js';
import { parseRequirementLine, poetryDependency, type DeclaredDependency } from './requirements.js';

/** What one manifest says about its own package and what it needs. */
export interface ManifestInfo {
  name?: string;
  /** The name as written, to find its line by. */
  written?: string;
  version?: string;
  requiresPython?: string;
  scripts: string[];
  dependencies: DeclaredDependency[];
}

const table = z.record(z.string(), z.unknown());
export const pyprojectSchema = z.looseObject({
  project: z
    .looseObject({
      name: z.string().optional(),
      version: z.string().optional(),
      'requires-python': z.string().optional(),
      dependencies: z.array(z.string()).optional(),
      'optional-dependencies': z.record(z.string(), z.array(z.string())).optional(),
      scripts: table.optional(),
      'gui-scripts': table.optional(),
    })
    .optional(),
  'dependency-groups': z.record(z.string(), z.array(z.unknown())).optional(),
  tool: z
    .looseObject({
      poetry: z
        .looseObject({
          name: z.string().optional(),
          version: z.string().optional(),
          dependencies: table.optional(),
          'dev-dependencies': table.optional(),
          group: z.record(z.string(), z.looseObject({ dependencies: table.optional() })).optional(),
          scripts: table.optional(),
        })
        .optional(),
      uv: z.looseObject({ 'dev-dependencies': z.array(z.string()).optional() }).optional(),
    })
    .optional(),
});

const requirement = (text: string, group: string): DeclaredDependency[] => {
  const parsed = parseRequirementLine(text, group);
  return parsed === undefined ? [] : [parsed];
};

export function readPyproject(data: z.infer<typeof pyprojectSchema>): ManifestInfo {
  const project = data.project;
  const poetry = data.tool?.poetry;
  const dependencies: DeclaredDependency[] = [
    ...(project?.dependencies ?? []).flatMap((d) => requirement(d, 'dependencies')),
    ...Object.entries(project?.['optional-dependencies'] ?? {}).flatMap(([extra, list]) =>
      list.flatMap((d) => requirement(d, `optional:${extra}`)),
    ),
    // PEP 735 groups may include other groups (`{ include-group = "x" }`), which are their own entries.
    ...Object.entries(data['dependency-groups'] ?? {}).flatMap(([group, list]) =>
      list.flatMap((d) => (typeof d === 'string' ? requirement(d, group) : [])),
    ),
    ...(data.tool?.uv?.['dev-dependencies'] ?? []).flatMap((d) => requirement(d, 'dev')),
    ...Object.entries(poetry?.dependencies ?? {}).flatMap(
      ([n, s]) => poetryDependency(n, s, 'dependencies') ?? [],
    ),
    ...Object.entries(poetry?.['dev-dependencies'] ?? {}).flatMap(
      ([n, s]) => poetryDependency(n, s, 'dev') ?? [],
    ),
    ...Object.entries(poetry?.group ?? {}).flatMap(([group, g]) =>
      Object.entries(g.dependencies ?? {}).flatMap(([n, s]) => poetryDependency(n, s, group) ?? []),
    ),
  ];
  const name = project?.name ?? poetry?.name;
  const version = project?.version ?? poetry?.version;
  return {
    ...(name === undefined ? {} : { name: normalisePythonName(name), written: name }),
    ...(version === undefined ? {} : { version }),
    ...(project?.['requires-python'] === undefined
      ? {}
      : { requiresPython: project['requires-python'] }),
    scripts: [
      ...Object.keys(project?.scripts ?? {}),
      ...Object.keys(project?.['gui-scripts'] ?? {}),
      ...Object.keys(poetry?.scripts ?? {}),
    ].sort(),
    dependencies,
  };
}

/** `setup.cfg`: `[metadata]`, `[options]` `install_requires`, `[options.extras_require]`, entry points. */
export function readSetupCfg(text: string): ManifestInfo {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  let key: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*[#;]/.test(raw) || raw.trim() === '') continue;
    const header = /^\[([^\]]+)\]\s*$/.exec(raw);
    if (header?.[1] !== undefined) {
      current = new Map();
      sections.set(header[1].trim(), current);
      key = undefined;
    } else if (/^\s/.test(raw) && key !== undefined && current !== undefined) {
      current.set(key, `${current.get(key) ?? ''}\n${raw.trim()}`);
    } else {
      const pair = /^([^=:\s][^=:]*?)\s*[=:]\s*(.*)$/.exec(raw);
      if (pair?.[1] !== undefined && current !== undefined) {
        key = pair[1].trim();
        current.set(key, (pair[2] ?? '').trim());
      }
    }
  }
  const lines = (v: string | undefined) =>
    (v ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
  const options = sections.get('options');
  const name = sections.get('metadata')?.get('name');
  const version = sections.get('metadata')?.get('version');
  const dependencies = [
    ...lines(options?.get('install_requires')).flatMap((d) => requirement(d, 'dependencies')),
    ...[...sections]
      .filter(([s]) => s === 'options.extras_require')
      .flatMap(([, extras]) =>
        [...extras].flatMap(([extra, list]) =>
          lines(list).flatMap((d) => requirement(d, `optional:${extra}`)),
        ),
      ),
  ];
  const scripts = lines(sections.get('options.entry_points')?.get('console_scripts'))
    .map((l) => l.split('=')[0]?.trim() ?? '')
    .filter((s) => s !== '');
  const requires = options?.get('python_requires');
  return {
    ...(name === undefined ? {} : { name: normalisePythonName(name), written: name }),
    ...(version === undefined || version.startsWith('attr:') || version.startsWith('file:')
      ? {}
      : { version }),
    ...(requires === undefined ? {} : { requiresPython: requires }),
    scripts: scripts.sort(),
    dependencies,
  };
}

/** `setup.py`: the literal keywords of the `setup(...)` call; anything computed is left out. */
export function readSetupPy(tree: PyNode): ManifestInfo {
  const info: ManifestInfo = { scripts: [], dependencies: [] };
  const call = nodesOfType(tree, 'Call').find(
    (c) => lastName(c['func']) === 'setup' && keyword(c, 'name') !== undefined,
  );
  if (call === undefined) return info;
  const name = stringOf(keyword(call, 'name'));
  const version = stringOf(keyword(call, 'version'));
  const requires = stringOf(keyword(call, 'python_requires'));
  if (name !== undefined) {
    info.name = normalisePythonName(name);
    info.written = name;
  }
  if (version !== undefined) info.version = version;
  if (requires !== undefined) info.requiresPython = requires;
  info.dependencies.push(
    ...strings(keyword(call, 'install_requires')).flatMap((d) => requirement(d, 'dependencies')),
  );
  const extras = keyword(call, 'extras_require');
  if (
    isPyNode(extras) &&
    extras._ === 'Dict' &&
    Array.isArray(extras['keys']) &&
    Array.isArray(extras['values'])
  )
    extras['keys'].forEach((k, i) => {
      const extra = stringOf(k);
      if (extra !== undefined)
        info.dependencies.push(
          ...strings(extras['values'] instanceof Array ? extras['values'][i] : undefined).flatMap(
            (d) => requirement(d, `optional:${extra}`),
          ),
        );
    });
  const entry = keyword(call, 'entry_points');
  if (
    isPyNode(entry) &&
    entry._ === 'Dict' &&
    Array.isArray(entry['keys']) &&
    Array.isArray(entry['values'])
  )
    entry['keys'].forEach((k, i) => {
      if (stringOf(k) === 'console_scripts')
        info.scripts.push(
          ...strings(entry['values'] instanceof Array ? entry['values'][i] : undefined)
            .map((s) => s.split('=')[0]?.trim() ?? '')
            .filter((s) => s !== ''),
        );
    });
  info.scripts.sort();
  return info;
}

function strings(node: PyValue | undefined): string[] {
  if (!isPyNode(node) || !Array.isArray(node['elts'])) return [];
  return node['elts'].flatMap((e) => {
    const s = stringOf(e);
    return s === undefined ? [] : [s];
  });
}
