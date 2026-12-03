/** Lines of code shown on each side of a use. */
export const SNIPPET_RADIUS = 10;
/** The most characters one snippet may have, so one long line cannot use up the model's window. */
export const MAX_SNIPPET_CHARS = 2_500;

/**
 * The code around a line, with line numbers, for showing the agent how a contract is used. Lines
 * are numbered from 1; a line past the end gives nothing. Very long lines are cut, and the whole
 * snippet is cut at `MAX_SNIPPET_CHARS`, so what is sent is bounded whatever the file holds.
 */
export function snippetAround(
  text: string,
  line: number,
  radius = SNIPPET_RADIUS,
): string | undefined {
  const lines = text.split(/\r\n|\r|\n/);
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return undefined;
  const from = Math.max(1, line - radius);
  const to = Math.min(lines.length, line + radius);
  const width = String(to).length;
  const out: string[] = [];
  let size = 0;
  for (let n = from; n <= to; n += 1) {
    const raw = lines[n - 1] ?? '';
    const shown = raw.length > 240 ? `${raw.slice(0, 240)}…` : raw;
    const row = `${n === line ? '>' : ' '} ${String(n).padStart(width)} | ${shown}`;
    if (size + row.length + 1 > MAX_SNIPPET_CHARS) {
      out.push('  … (cut)');
      break;
    }
    out.push(row);
    size += row.length + 1;
  }
  return out.join('\n');
}
