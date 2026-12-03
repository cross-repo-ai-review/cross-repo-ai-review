/** The lines of one file that a pull request comment may be placed on, by side of the diff. */
export interface CommentableLines {
  /** Lines of the new file that are in a hunk: added and unchanged lines. */
  head: Set<number>;
  /** Lines of the old file that are in a hunk: removed and unchanged lines. */
  base: Set<number>;
  /** The first line the PR actually changed: an added line (new file) or a removed one (old file). */
  firstChange?: { side: 'base' | 'head'; line: number };
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Reads the `patch` GitHub returns for a changed file. GitHub refuses an inline comment on a line
 * that is not in the diff, so the lines are worked out first and findings elsewhere stay in the
 * summary. A file without a patch (binary, or too large for GitHub to show) has no commentable
 * lines.
 */
export function commentableLines(patch: string | undefined): CommentableLines {
  const lines: CommentableLines = { head: new Set(), base: new Set() };
  if (patch === undefined) return lines;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const text of patch.split('\n')) {
    const hunk = HUNK.exec(text);
    if (hunk !== null) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    const mark = text.charAt(0);
    if (mark === '+') {
      lines.firstChange ??= { side: 'head', line: newLine };
      lines.head.add(newLine++);
    } else if (mark === '-') {
      lines.firstChange ??= { side: 'base', line: oldLine };
      lines.base.add(oldLine++);
    } else if (mark === ' ') {
      lines.head.add(newLine++);
      lines.base.add(oldLine++);
    }
    // A blank string (the end of the patch) and `\ No newline at end of file` are no line.
  }
  return lines;
}
