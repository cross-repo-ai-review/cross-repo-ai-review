// The one place that spells out "control characters", so the lint rule that forbids them in a
// regular expression is waived once, here, and every check that refuses them reads the same.
// eslint-disable-next-line no-control-regex -- the point is to refuse control characters
const CONTROL = /[\u0000-\u001f\u007f]/;

/** True if the text has a C0 control character (including a line break or tab) or DEL. */
export function hasControlCharacters(value: string): boolean {
  return CONTROL.test(value);
}

/** True if the text has any whitespace or a control character. */
export function hasWhitespaceOrControl(value: string): boolean {
  return /\s/.test(value) || CONTROL.test(value);
}

/**
 * Cuts text at a limit counted in UTF-16 units (what `length` says, and the safer reading of
 * GitHub's limit), without leaving half of an emoji, and says so.
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  // A high surrogate at the cut has lost its pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}
