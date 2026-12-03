import { LineCounter, parseDocument, type Document } from 'yaml';
import type { EnvDefinition } from './dotenv.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The variables a Docker Compose file sets per service: `environment` as a map or as a list of
 * `KEY=value`, and `build.args`. A list entry with no `=` takes its value from the shell, so it is
 * defined with no value. `env_file` is not followed here: those files are read as `.env` files.
 */
export function readCompose(text: string): EnvDefinition[] | { problem: string } {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines });
  if (document.errors.length > 0)
    return {
      problem: `Could not parse the Compose file: ${document.errors[0]?.message ?? 'invalid'}`,
    };
  let data: unknown;
  try {
    data = document.toJS({ maxAliasCount: 100 });
  } catch {
    return { problem: 'Could not read the Compose file: too many aliases' };
  }
  const services = isObject(data) && isObject(data['services']) ? data['services'] : {};
  const found: EnvDefinition[] = [];
  for (const service of Object.keys(services).sort()) {
    const config = services[service];
    if (!isObject(config)) continue;
    const build = isObject(config['build']) ? config['build'] : {};
    for (const [path, group] of [
      [['environment'], config['environment']],
      [['build', 'args'], build['args']],
    ] as const) {
      collect(group, ['services', service, ...path], document, lines, service, found);
    }
  }
  return found;
}

function collect(
  group: unknown,
  path: string[],
  document: Document.Parsed,
  lines: LineCounter,
  service: string,
  found: EnvDefinition[],
): void {
  const lineAt = (key: string | number): number => {
    const node = document.getIn([...path, key], true);
    const range = isObject(node) && 'range' in node ? (node.range as number[] | null) : null;
    return range?.[0] === undefined ? 1 : lines.linePos(range[0]).line;
  };
  if (Array.isArray(group)) {
    group.forEach((entry, index) => {
      if (typeof entry !== 'string') return;
      const eq = entry.indexOf('=');
      const name = eq === -1 ? entry : entry.slice(0, eq);
      if (/^[A-Za-z_]\w*$/.test(name))
        found.push({
          name,
          line: lineAt(index),
          raw: eq === -1 ? undefined : entry.slice(eq + 1),
          service,
        });
    });
  } else if (isObject(group)) {
    for (const name of Object.keys(group).sort()) {
      const value = group[name];
      const raw =
        typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
      found.push({ name, line: lineAt(name), raw, service });
    }
  }
}
