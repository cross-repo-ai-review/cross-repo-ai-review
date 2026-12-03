/**
 * Everything in a comment that came from scanned code, a PR or a model goes through here first
 * (architecture: Security, Markdown and notification safety): it is escaped, @mentions are
 * defused, and links are removed, so a hostile repo cannot ping people, plant a link or break the
 * layout of the comment.
 */

export { truncate } from '../lib/text.js';

const ZERO_WIDTH_SPACE = '​';
const URL_PATTERN = /\b(?:https?|ftp|ssh|git):\/\/\S+/gi;
// Markdown, HTML and table syntax that can act inside a flattened line. Characters that only
// matter at the start of a line (`-`, `+`, `=`) are safe because text is always put after a label.
// `#` and `@` are handled apart because GitHub links them.
const SPECIAL = /[\\`*_[\]<>&|~]/g;
// eslint-disable-next-line no-control-regex -- the point is to match control characters
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Plain text for a sentence, a table cell or a title. Line breaks become spaces. */
export function escapeText(text: string): string {
  return (
    text
      .replace(CONTROL, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(SPECIAL, (c) => `\\${c}`)
      // After escaping, so the marker's own brackets stay plain; a link needs `](`, which is escaped.
      .replace(URL_PATTERN, '[link removed]')
      .replace(/@/g, `@${ZERO_WIDTH_SPACE}`)
      .replace(/#(?=\d)/g, '\\#')
  );
}

/** An inline code span (paths, names). Code is not parsed for mentions or links, only for backticks. */
export function codeSpan(text: string): string {
  const flat = text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const fence = '`'.repeat(longestRun(flat, '`') + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** A fenced block whose fence is longer than any run of backticks inside, so the content cannot close it. */
export function codeBlock(code: string, info = ''): string {
  const body = code.replace(CONTROL, ' ').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const fence = '`'.repeat(Math.max(3, longestRun(body, '`') + 1));
  return `${fence}${info}\n${body}\n${fence}`;
}

function longestRun(text: string, char: string): number {
  let longest = 0;
  let run = 0;
  for (const c of text) {
    run = c === char ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}
