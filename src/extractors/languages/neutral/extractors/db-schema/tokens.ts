/** One SQL token. Strings and comments are tokens or skipped, so a `;` or `(` inside them never counts. */
export interface Token {
  kind: 'word' | 'id' | 'string' | 'number' | 'sym';
  /** Words and symbols as written; quoted identifiers without their quotes. */
  text: string;
  /** Offsets into the source, to slice a column type exactly as written. */
  start: number;
  end: number;
  line: number;
}

const WORD = /[A-Za-z_\u0080-￿][\w$\u0080-￿]*/y;
const NUMBER = /\d+(?:\.\d+)?/y;

/**
 * Splits SQL into tokens, skipping `--` and `/* *\/` comments, and reading `'strings'`,
 * `"quoted"`, `` `quoted` `` and `$tag$dollar quoted$tag$` text as single tokens. Never throws: an
 * unterminated quote runs to the end of the input.
 */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  const push = (kind: Token['kind'], text: string, start: number, end: number) =>
    tokens.push({ kind, text, start, end, line });
  while (i < sql.length) {
    const c = sql.charAt(i);
    if (c === '\n') {
      line += 1;
      i += 1;
    } else if (/\s/.test(c)) {
      i += 1;
    } else if (c === '-' && sql.charAt(i + 1) === '-') {
      while (i < sql.length && sql.charAt(i) !== '\n') i += 1;
    } else if (c === '/' && sql.charAt(i + 1) === '*') {
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? sql.length : close + 2;
      line += sql.slice(i, end).split('\n').length - 1;
      i = end;
    } else if (c === "'" || c === '"' || c === '`') {
      const end = quoteEnd(sql, i, c);
      const body = sql.slice(i + 1, Math.max(i + 1, end - 1)).replaceAll(c + c, c);
      push(c === "'" ? 'string' : 'id', body, i, end);
      line += sql.slice(i, end).split('\n').length - 1;
      i = end;
    } else if (c === '$' && /^\$[A-Za-z_]*\$/.test(sql.slice(i, i + 40))) {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 40))?.[0] ?? '$$';
      const close = sql.indexOf(tag, i + tag.length);
      const end = close === -1 ? sql.length : close + tag.length;
      push('string', '', i, end);
      line += sql.slice(i, end).split('\n').length - 1;
      i = end;
    } else if (c === ':' && sql.charAt(i + 1) === ':') {
      push('sym', '::', i, i + 2);
      i += 2;
    } else {
      WORD.lastIndex = i;
      NUMBER.lastIndex = i;
      const word = WORD.exec(sql)?.[0];
      const number = word === undefined ? NUMBER.exec(sql)?.[0] : undefined;
      const text = word ?? number ?? c;
      push(
        word !== undefined ? 'word' : number !== undefined ? 'number' : 'sym',
        text,
        i,
        i + text.length,
      );
      i += text.length;
    }
  }
  return tokens;
}

function quoteEnd(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql.charAt(i) === quote) {
      if (sql.charAt(i + 1) !== quote) return i + 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return sql.length;
}

/**
 * Statements: the tokens between `;`. Strings and comments are already single tokens, and valid SQL
 * has no `;` inside parentheses, so every `;` ends a statement. That also means a statement with an
 * unclosed `(` cannot swallow the rest of the file.
 */
export function statements(tokens: readonly Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  for (const t of tokens) {
    if (t.kind === 'sym' && t.text === ';') {
      if (current.length > 0) out.push(current);
      current = [];
    } else {
      current.push(t);
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** A word compared case-insensitively; a quoted identifier is never a keyword. */
export const isWord = (t: Token | undefined, ...words: string[]): boolean =>
  t?.kind === 'word' && words.includes(t.text.toUpperCase());
