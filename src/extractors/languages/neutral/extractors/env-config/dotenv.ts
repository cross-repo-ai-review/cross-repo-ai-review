export interface EnvDefinition {
  name: string;
  line: number;
  raw: string | undefined;
  service?: string;
}

/** `KEY=value`, `export KEY=value` and `KEY=` lines; comments and blank lines are skipped. */
export function readDotenv(text: string): EnvDefinition[] {
  const found: EnvDefinition[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) return;
    const [, name, rest] = match;
    if (name === undefined) return;
    // An unquoted value ends at ` #`; a quoted one ends at its closing quote.
    const quoted = /^(['"])(.*?)\1/.exec(rest ?? '');
    const raw = quoted === null ? (rest ?? '').replace(/\s+#.*$/, '') : (quoted[2] ?? '');
    found.push({ name, line: index + 1, raw });
  });
  return found;
}

/** `ENV KEY=value KEY2=value`, `ENV KEY value` and `ARG KEY=default`. */
export function readDockerfile(text: string): EnvDefinition[] {
  const found: EnvDefinition[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const match = /^\s*(ENV|ARG)\s+(.+)$/i.exec(line);
    const rest = match?.[2];
    if (rest === undefined) return;
    const pairs = [...rest.matchAll(/([A-Za-z_][A-Za-z0-9_]*)(?:=("[^"]*"|'[^']*'|\S*))?/g)];
    if (!rest.includes('=')) {
      // The old form: `ENV KEY some value`.
      const [name, ...value] = rest.trim().split(/\s+/);
      if (name !== undefined && /^[A-Za-z_]\w*$/.test(name))
        found.push({ name, line: index + 1, raw: value.length > 0 ? value.join(' ') : undefined });
      return;
    }
    for (const pair of pairs) {
      if (pair[1] === undefined || pair[2] === undefined) continue;
      found.push({ name: pair[1], line: index + 1, raw: pair[2] });
    }
  });
  return found;
}
