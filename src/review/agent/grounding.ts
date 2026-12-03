/**
 * Checks, made by code, that the model's text only says what the scan and the code it was shown
 * support (plan M3: quality bar for the AI text). A small local model writes fixes with invented
 * imports and cut-off code, and an overview with counts the scan never gave. These checks drop such
 * text rather than repair it: an AI note is optional, a wrong one costs the reader's trust.
 */

/** The names a fix must be about: the contract's own name and the fields the scan says changed. */
export function symbolsOf(finding: { contractId?: string | undefined; reason: string }): string[] {
  const names = new Set<string>();
  const id = finding.contractId ?? '';
  // `host:./ui#Button` names `Button`; an id without `#` names the part after the repo prefix.
  const tail = id.includes('#') ? id.slice(id.lastIndexOf('#') + 1) : id.slice(id.indexOf(':') + 1);
  for (const token of tail.split(/[^\w$]+/)) if (token.length >= 3) names.add(token);
  for (const match of finding.reason.matchAll(/\(([\w$]{3,})\)/g)) names.add(match[1] ?? '');
  names.delete('');
  return [...names];
}

/** Whether every bracket the text opens is closed in order; code that stops half way is not. */
export function isBalanced(code: string): boolean {
  const close: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const open: string[] = [];
  let quote: string | undefined;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code.charAt(i);
    if (quote !== undefined) {
      if (ch === '\\') i += 1;
      else if (ch === quote || (ch === '\n' && quote !== '`')) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) open.push(ch);
    else if (ch in close && open.pop() !== close[ch]) return false;
  }
  return open.length === 0 && quote === undefined;
}

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

/**
 * Whether the fix imports only from modules that appear in the code the model was shown or in the
 * description of the change: a module it names from nowhere is invented.
 */
export function importsAreKnown(snippet: string, shown: string): boolean {
  for (const match of snippet.matchAll(SPECIFIER)) {
    const specifier = match[2] ?? '';
    if (!shown.includes(specifier)) return false;
  }
  return true;
}

export interface FixGrounds {
  /** Everything the model was shown: the change, the provider's code and the consumers' code. */
  shown: string;
  symbols: readonly string[];
}

/** A fix is kept when it is about the change, is whole, and imports nothing invented. */
export function isGroundedFix(snippet: string, grounds: FixGrounds): boolean {
  if (grounds.symbols.length > 0 && !grounds.symbols.some((s) => snippet.includes(s))) return false;
  return isBalanced(snippet) && importsAreKnown(snippet, grounds.shown);
}

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];

function numbersIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const m of text.matchAll(/\b\d+\b/g)) found.add(Number(m[0]));
  for (const m of text.toLowerCase().matchAll(/\b[a-z]+\b/g)) {
    const at = NUMBER_WORDS.indexOf(m[0]);
    if (at >= 0) found.add(at);
  }
  return found;
}

/**
 * The overview may only use numbers the scan gave it. "A" and "an" are not counted, so a count the
 * model invents ("two repositories" for one) is caught; a number the findings really state is fine.
 */
export function overviewIsGrounded(overview: string, findingLines: readonly string[]): boolean {
  const given = numbersIn(findingLines.join('\n'));
  for (const n of numbersIn(overview)) if (!given.has(n)) return false;
  return true;
}
