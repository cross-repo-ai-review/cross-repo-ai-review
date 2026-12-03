import type { EnvDefinition } from './dotenv.js';

/**
 * The variables a Terraform file defines for a workload (plan M5, `env-config`). There is no HCL
 * parser here, so the file is scanned: strings, comments and heredocs are skipped over to find the
 * `resource "type" "name" { … }` blocks, and inside each, the shapes that carry an environment:
 *
 * - a block of `name` and `value`: `env { name = "A" value = "b" }` (Kubernetes, Cloud Run, Container Apps);
 * - a map: `variables = { A = "b" }` (Lambda), `environment_variables`, `env_vars`, `app_settings`, `environment`, `env`;
 * - a list of `"A=b"` strings (the Docker provider's `env`);
 * - objects of `name` and `value` inside `jsonencode` or a JSON string (an ECS task definition).
 *
 * A value that is a reference (`var.x`, `local.y`, `"${…}"`) has no value to keep. The service is the
 * resource's name.
 */
const MAP_KEYS = [
  'variables',
  'environment_variables',
  'env_vars',
  'app_settings',
  'environment',
  'env',
];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface Block {
  type: string;
  label: string;
  /** The text inside the braces and where it starts in the file. */
  body: string;
  offset: number;
}

/** The text of `text` with strings, comments and heredocs blanked out, keeping every offset. */
function skeleton(text: string): string {
  const out = text.split('');
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' ';
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '#' || (c === '/' && next === '/')) {
      const end = text.indexOf('\n', i);
      const to = end === -1 ? text.length : end;
      blank(i, to);
      i = to;
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const to = end === -1 ? text.length : end + 2;
      blank(i, to);
      i = to;
    } else if (c === '<' && next === '<') {
      // A heredoc `<<EOF` or `<<-EOF` runs to a line that is only its marker.
      const m = /^<<-?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\n/.exec(text.slice(i, i + 80));
      if (m?.[1] === undefined) {
        i += 2;
        continue;
      }
      const start = i + m[0].length;
      const end = new RegExp(`^\\s*${m[1]}\\s*$`, 'm').exec(text.slice(start));
      const to = end === null ? text.length : start + end.index + end[0].length;
      blank(i + m[0].length - 1, to);
      i = to;
    } else if (c === '"') {
      let j = i + 1;
      // Skip `${…}` as one piece, so a quote inside an interpolation does not end the string.
      let depth = 0;
      while (j < text.length) {
        const d = text[j];
        if (d === '\\') j += 2;
        else if (d === '$' && text[j + 1] === '{') {
          depth += 1;
          j += 2;
        } else if (d === '}' && depth > 0) {
          depth -= 1;
          j += 1;
        } else if (d === '"' && depth === 0) break;
        else j += 1;
      }
      blank(i + 1, Math.min(j, text.length));
      i = j + 1;
    } else i += 1;
  }
  return out.join('');
}

/** The `resource "type" "name" { … }` blocks, by their balanced braces. */
function resources(text: string): Block[] {
  const flat = skeleton(text);
  const found: Block[] = [];
  const header = /\bresource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g;
  for (let m = header.exec(flat); m !== null; m = header.exec(flat)) {
    const open = m.index + m[0].length;
    let depth = 1;
    let i = open;
    while (i < flat.length && depth > 0) {
      if (flat[i] === '{') depth += 1;
      else if (flat[i] === '}') depth -= 1;
      i += 1;
    }
    // The labels are read from the text itself: in the skeleton, a string's content is blank.
    const labels = /\bresource\s+"([^"]+)"\s+"([^"]+)"/.exec(text.slice(m.index, open));
    found.push({
      type: labels?.[1] ?? '',
      label: labels?.[2] ?? '',
      body: text.slice(open, i - 1),
      offset: open,
    });
    header.lastIndex = i;
  }
  return found;
}

/** A string literal's value, or `undefined` for anything else (a reference, an expression, a number). */
function literal(expr: string | undefined): string | undefined {
  if (expr === undefined) return undefined;
  const m = /^\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/.exec(expr);
  if (m?.[1] === undefined || m[1].includes('${')) return undefined;
  return m[1].replace(/\\(["\\])/g, '$1');
}

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

export function readTerraform(text: string): EnvDefinition[] {
  const found: EnvDefinition[] = [];
  for (const block of resources(text)) {
    const body = block.body;
    const flat = skeleton(body);
    const add = (name: string, at: number, raw: string | undefined) => {
      if (NAME.test(name))
        found.push({ name, line: lineAt(text, block.offset + at), raw, service: block.label });
    };
    // 1. `env { name = "A" value = "b" }` (also `environment_variable`, `env_var`)
    for (const m of flat.matchAll(/\b(?:env|env_var|environment_variable)\s*\{/g)) {
      const open = m.index + m[0].length;
      let depth = 1;
      let i = open;
      while (i < flat.length && depth > 0) {
        if (flat[i] === '{') depth += 1;
        else if (flat[i] === '}') depth -= 1;
        i += 1;
      }
      const inner = body.slice(open, i - 1);
      const name = /(^|\n)\s*name\s*=\s*"([^"]*)"/.exec(inner);
      if (name?.[2] === undefined) continue;
      const value = /(^|\n)\s*value\s*=\s*(.*)/.exec(inner);
      add(name[2], m.index, literal(value?.[2]));
    }
    // 2. maps: `variables = { A = "b" }`
    for (const key of MAP_KEYS) {
      for (const m of flat.matchAll(new RegExp(`\\b${key}\\s*=\\s*\\{`, 'g'))) {
        const open = m.index + m[0].length;
        let depth = 1;
        let i = open;
        while (i < flat.length && depth > 0) {
          if (flat[i] === '{') depth += 1;
          else if (flat[i] === '}') depth -= 1;
          i += 1;
        }
        const inner = body.slice(open, i - 1);
        // Only the entries at this level: a nested `{` is another structure.
        const top = skeleton(inner);
        let level = 0;
        let start = 0;
        const lines: { text: string; at: number }[] = [];
        for (let k = 0; k <= top.length; k += 1) {
          const c = top[k];
          if (c === '{' || c === '[' || c === '(') level += 1;
          else if (c === '}' || c === ']' || c === ')') level -= 1;
          if ((c === '\n' || k === top.length) && level === 0) {
            lines.push({ text: inner.slice(start, k), at: open + start });
            start = k + 1;
          }
        }
        for (const l of lines) {
          const kv = /^\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*=\s*(.*)$/.exec(l.text);
          const name = kv?.[1] ?? kv?.[2];
          if (name !== undefined) add(name, l.at, literal(kv?.[3]));
        }
      }
    }
    // 3. a list of `"A=b"`: `env = ["A=b"]`
    for (const m of flat.matchAll(/\benv\s*=\s*\[/g)) {
      const open = m.index + m[0].length;
      const close = flat.indexOf(']', open);
      const inner = body.slice(open, close === -1 ? body.length : close);
      for (const s of inner.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
        const eq = (s[1] ?? '').indexOf('=');
        if (eq > 0)
          add(
            (s[1] ?? '').slice(0, eq),
            open + s.index,
            literal(`"${(s[1] ?? '').slice(eq + 1)}"`),
          );
      }
    }
    // 4. ECS: `{ name = "A", value = "b" }` or JSON `{"name": "A", "value": "b"}`
    if (/environment/.test(body))
      for (const m of body.matchAll(
        /\{\s*"?name"?\s*[:=]\s*"([^"\n]+)"\s*,\s*"?value"?\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)")?/g,
      ))
        add(m[1] ?? '', m.index, m[2] === undefined || m[2].includes('${') ? undefined : m[2]);
  }
  // The same variable found by two of the shapes at one place is one definition.
  const seen = new Set<string>();
  return found.filter((d) => {
    const key = `${d.service ?? ''}\u0000${d.name}\u0000${String(d.line)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
