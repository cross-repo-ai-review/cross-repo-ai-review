import { normalisePythonName } from '../../detection/manifests.js';

/** One dependency as a manifest declares it. */
export interface DeclaredDependency {
  /** PEP 503 normalised distribution name. */
  name: string;
  /** The version specifier as written (`>=1.0,<2`, `^1.2` for Poetry), or `*` when none. */
  range: string;
  group: string;
  /** Points at a path, a URL or a VCS checkout, not a registry version. */
  local: boolean;
  /** Text to find the dependency's line by. */
  needle: string;
}

/**
 * One PEP 508 requirement: `fastapi[all]>=0.115,<1 ; python_version >= "3.9"`, or
 * `name @ https://…` (a direct reference, so local).
 */
export function parseRequirementLine(line: string, group: string): DeclaredDependency | undefined {
  const text = line.replace(/\s+#.*$/, '').trim();
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(text);
  if (match?.[1] === undefined) return undefined;
  const rest = (match[2] ?? '').split(';')[0]?.trim() ?? '';
  const direct = rest.startsWith('@');
  const range = rest === '' || direct ? '*' : rest.replace(/\s+/g, '');
  return { name: normalisePythonName(match[1]), range, group, local: direct, needle: match[1] };
}

/** Lines of a requirements file. Options (`-r other.txt`, `-e .`, `--hash`) are not dependencies. */
export function readRequirementsFile(text: string, group: string): DeclaredDependency[] {
  const out: DeclaredDependency[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('-e ') || line.startsWith('--editable')) continue;
    if (line.startsWith('-')) continue;
    // A bare path or URL is a local install, not a name.
    if (/^(?:\.{0,2}\/|[a-z+]+:\/\/)/i.test(line)) continue;
    const parsed = parseRequirementLine(line, group);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

/** Poetry's `^1.2`, `~1.2`, `1.*`, `>=1,<2` and `{ version = "^1", git = "…" }`. */
export function poetryDependency(
  name: string,
  spec: unknown,
  group: string,
): DeclaredDependency | undefined {
  if (name.toLowerCase() === 'python') return undefined;
  const table =
    typeof spec === 'object' && spec !== null && !Array.isArray(spec)
      ? (spec as Record<string, unknown>)
      : undefined;
  const version =
    typeof spec === 'string'
      ? spec
      : typeof table?.['version'] === 'string'
        ? table['version']
        : '*';
  const local = table !== undefined && ('git' in table || 'path' in table || 'url' in table);
  return {
    name: normalisePythonName(name),
    range: version.replace(/\s+/g, ''),
    group,
    local,
    needle: name,
  };
}
