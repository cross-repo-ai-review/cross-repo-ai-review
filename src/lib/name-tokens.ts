/**
 * The names a line of code or config uses, for the name search. One tokenizer for
 * every language, so a name is read the same way where it is defined and where it is used:
 * identifiers of four or more characters, and inside string literals the keys, paths and topics
 * a contract is written with (`orders.created`, `/api/orders/{id}`, `x-internal-key`). Names are
 * case-sensitive. Nothing here knows a language beyond what quotes and identifiers look like.
 */

export const MIN_NAME_LENGTH = 4;
/** Below this length a name is searched only when it is a contract's name or field. */
export const SHORT_NAME_LENGTH = 6;
const MAX_NAME_LENGTH = 200;

const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/g;
// A quoted string on one line: '…', "…" or `…` without line breaks.
const STRING = /'([^'\\\n]|\\.)*'|"([^"\\\n]|\\.)*"|`([^`\\\n]|\\.)*`/g;
// Inside a string: a path, a dotted, kebab, snake or colon name; at least one letter.
const STRING_NAME = /^[A-Za-z0-9_$./:{}\-@]+$/;

/** Keywords and words too common to tell anything apart. Lower case; compared case-insensitively. */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  [
    // JavaScript, TypeScript, Python, SQL, YAML and shell keywords and built-ins.
    'abstract async await break case catch class const continue debugger declare default delete else enum export extends false finally from function global implements import interface keyof lambda let module namespace never new none null nonlocal object pass private protected public raise readonly require return self static super switch this throw true type typeof undefined unknown void while with yield elif except assert print values select insert update where join left right inner outer group order limit offset table column create alter drop index primary foreign references constraint unique begin commit rollback echo then done fi esac',
    // Words too common to point at one contract.
    'data value values name names type types status state items item list error errors result results response request req res config options option params param args arg props prop event events message messages body json text html http https string number boolean bool float integer date time true false main test tests spec mock mocks util utils helper helpers handler handlers service services client server api apis model models schema schemas user users info id ids key keys label title description content default defaults index count total size length page limit sort filter query path paths file files url urls host port env node src lib dist build public app application component components module modules package version this that from into with when what then else',
  ]
    .join(' ')
    .split(/\s+/),
);

/** Whether a name is worth searching for at all, apart from its length rule. */
export function isDistinctive(name: string): boolean {
  if (name.length < MIN_NAME_LENGTH || name.length > MAX_NAME_LENGTH) return false;
  if (!/[A-Za-z]/.test(name)) return false;
  if (/^\d/.test(name) && !name.includes('/')) return false;
  return !STOP_WORDS.has(name.toLowerCase());
}

/**
 * A line that holds only a comment (`//`, `#`, `/*`, a block comment's `*` line, `<!--`, `--` in
 * SQL). What a comment names cannot break anything, so the name search reads neither side of it.
 */
export function isCommentLine(line: string): boolean {
  return /^\s*(?:\/\/|#|\/\*|\*|<!--|--\s)/.test(line);
}

/** The names written inside a line's strings: keys, paths, topics, headers (`'x-tenant-id'`). */
export function quotedNamesIn(line: string): string[] {
  const found = new Set<string>();
  for (const m of line.matchAll(STRING)) {
    const inner = m[0].slice(1, -1).trim();
    if (inner.length >= MIN_NAME_LENGTH && STRING_NAME.test(inner) && isDistinctive(inner))
      found.add(inner);
    if (inner.includes('/'))
      for (const part of inner.split('/'))
        if (/^[A-Za-z][\w-]*$/.test(part) && isDistinctive(part)) found.add(part);
    // A plain word in quotes is a key too (`'customerId'`): only when it reads as one name.
  }
  return [...found];
}

/** The names a line uses: its identifiers, and the names written inside its strings. */
export function namesIn(line: string): string[] {
  const found = new Set<string>();
  for (const m of line.matchAll(STRING)) {
    const inner = m[0].slice(1, -1).trim();
    if (inner.length >= MIN_NAME_LENGTH && STRING_NAME.test(inner) && isDistinctive(inner))
      found.add(inner);
    // A path's segments are names too: `/orders/{id}/lines` gives `orders` and `lines`.
    if (inner.includes('/'))
      for (const part of inner.split('/'))
        if (/^[A-Za-z][\w-]*$/.test(part) && isDistinctive(part)) found.add(part);
  }
  for (const m of line.matchAll(IDENTIFIER)) if (isDistinctive(m[0])) found.add(m[0]);
  return [...found];
}
