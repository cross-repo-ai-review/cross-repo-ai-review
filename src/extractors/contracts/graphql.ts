/**
 * A small GraphQL reader for schemas (SDL) and operations, shared by the packs that find GraphQL in
 * `.graphql` files and in `gql` tags. It reads what the extractors need (types and their fields,
 * operations and what they select) and nothing else, never throws, and skips a definition it cannot
 * read without losing the ones after it.
 */
export interface GqlArgument {
  name: string;
  type: string;
  default?: string;
}

export interface GqlField {
  name: string;
  /** The type as written, `[String!]!`. Enum values have none. */
  type?: string;
  args: GqlArgument[];
  line: number;
}

export interface GqlType {
  kind: 'object' | 'interface' | 'input' | 'enum' | 'union' | 'scalar';
  name: string;
  fields: GqlField[];
  implements: string[];
  /** Members of a union. */
  members: string[];
  line: number;
}

export interface GqlSelection {
  name: string;
  /** The fragment a `...Name` spreads, when this is a spread. */
  spread?: string;
  selections: GqlSelection[];
  line: number;
}

export interface GqlOperation {
  kind: 'query' | 'mutation' | 'subscription';
  name?: string;
  variables: { name: string; type: string }[];
  selections: GqlSelection[];
  line: number;
}

export interface GqlFragment {
  name: string;
  on: string;
  selections: GqlSelection[];
  line: number;
}

export interface GqlDocument {
  types: GqlType[];
  operations: GqlOperation[];
  fragments: GqlFragment[];
  /** `schema { query: RootQuery }` names the root types; `Query`, `Mutation` and `Subscription` otherwise. */
  roots: Partial<Record<GqlOperation['kind'], string>>;
}

interface Token {
  kind: 'name' | 'punct' | 'string' | 'number';
  text: string;
  line: number;
}

function lex(source: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  while (i < source.length) {
    const c = source.charAt(i);
    if (c === '\n') {
      line += 1;
      i += 1;
    } else if (/[\s,\uFEFF]/.test(c)) {
      i += 1;
    } else if (c === '#') {
      while (i < source.length && source.charAt(i) !== '\n') i += 1;
    } else if (source.startsWith('"""', i)) {
      const end = source.indexOf('"""', i + 3);
      const stop = end === -1 ? source.length : end + 3;
      tokens.push({ kind: 'string', text: '', line });
      line += source.slice(i, stop).split('\n').length - 1;
      i = stop;
    } else if (c === '"') {
      let j = i + 1;
      while (j < source.length && source.charAt(j) !== '"' && source.charAt(j) !== '\n')
        j += source.charAt(j) === '\\' ? 2 : 1;
      tokens.push({ kind: 'string', text: source.slice(i + 1, j), line });
      i = j + 1;
    } else if (source.startsWith('...', i)) {
      tokens.push({ kind: 'punct', text: '...', line });
      i += 3;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < source.length && /\w/.test(source.charAt(j))) j += 1;
      tokens.push({ kind: 'name', text: source.slice(i, j), line });
      i = j;
    } else if (/[-\d]/.test(c)) {
      let j = i + 1;
      while (j < source.length && /[\d.eE+-]/.test(source.charAt(j))) j += 1;
      tokens.push({ kind: 'number', text: source.slice(i, j), line });
      i = j;
    } else {
      tokens.push({ kind: 'punct', text: c, line });
      i += 1;
    }
  }
  return tokens;
}

const DEFINITIONS = new Set([
  'type',
  'interface',
  'input',
  'enum',
  'union',
  'scalar',
  'extend',
  'directive',
  'schema',
  'query',
  'mutation',
  'subscription',
  'fragment',
]);

class Reader {
  pos = 0;
  constructor(readonly tokens: Token[]) {}

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }
  is(text: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t !== undefined && t.kind !== 'string' && t.text === text;
  }
  next(): Token | undefined {
    return this.tokens[this.pos++];
  }
  accept(text: string): boolean {
    if (!this.is(text)) return false;
    this.pos += 1;
    return true;
  }
  name(): string | undefined {
    const t = this.peek();
    if (t?.kind !== 'name') return undefined;
    this.pos += 1;
    return t.text;
  }
  /**
   * Whether a new definition starts here: a definition keyword that opens its line, with a name after
   * it on the same line and then `{`, `=`, `(`, `@`, `on` or `implements`. A selection that meets one
   * has lost its closing brace, so it ends and the definition is read on its own. A field called `type`
   * is not mistaken for one: it is followed by a new line, or by `}`.
   */
  atDefinition(): boolean {
    const t = this.peek();
    if (t?.kind !== 'name' || !DEFINITIONS.has(t.text)) return false;
    const before = this.peek(-1);
    if (before !== undefined && before.line === t.line) return false;
    const name = this.peek(1);
    const after = this.peek(2);
    if (name?.kind !== 'name' || name.line !== t.line || after === undefined) return false;
    return after.line === t.line && ['{', '=', '(', '@', 'on', 'implements'].includes(after.text);
  }
  /** Skips a balanced `(...)`, `{...}` or `[...]` group that starts here. */
  skipGroup(): void {
    const open = this.peek()?.text;
    const close = open === '(' ? ')' : open === '{' ? '}' : ']';
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const t = this.next();
      if (t?.kind !== 'punct') continue;
      if (t.text === open) depth += 1;
      else if (t.text === close && --depth === 0) return;
    }
  }
}

/** `[String!]!`, `ID`, `[[Int]]`. */
function readType(r: Reader): string | undefined {
  if (r.accept('[')) {
    const inner = readType(r);
    r.accept(']');
    return `[${inner ?? '?'}]${r.accept('!') ? '!' : ''}`;
  }
  const name = r.name();
  if (name === undefined) return undefined;
  return `${name}${r.accept('!') ? '!' : ''}`;
}

/** A value, as the short text a default shows; nested objects and lists are skipped whole. */
function readValue(r: Reader): string {
  const t = r.peek();
  if (t === undefined) return '';
  if (t.kind === 'punct' && (t.text === '{' || t.text === '[')) {
    r.skipGroup();
    return t.text === '{' ? '{…}' : '[…]';
  }
  if (t.text === '$') {
    r.next();
    return `$${r.name() ?? ''}`;
  }
  r.next();
  return t.kind === 'string' ? JSON.stringify(t.text) : t.text;
}

function skipDirectives(r: Reader): void {
  while (r.is('@')) {
    r.next();
    r.name();
    if (r.is('(')) r.skipGroup();
  }
}

function readArguments(r: Reader): GqlArgument[] {
  const args: GqlArgument[] = [];
  if (!r.accept('(')) return args;
  while (!r.is(')') && r.peek() !== undefined) {
    if (r.peek()?.kind === 'string') r.next();
    const name = r.name();
    if (name === undefined || !r.accept(':')) break;
    const type = readType(r);
    const arg: GqlArgument = { name, type: type ?? '?' };
    if (r.accept('=')) arg.default = readValue(r);
    skipDirectives(r);
    args.push(arg);
  }
  r.accept(')');
  return args;
}

function readFields(r: Reader, kind: GqlType['kind']): GqlField[] {
  const fields: GqlField[] = [];
  if (!r.accept('{')) return fields;
  while (!r.is('}') && r.peek() !== undefined) {
    if (r.atDefinition()) return fields;
    if (r.peek()?.kind === 'string') {
      r.next();
      continue;
    }
    const line = r.peek()?.line ?? 1;
    const name = r.name();
    if (name === undefined) {
      r.next();
      continue;
    }
    const args = kind === 'input' ? [] : readArguments(r);
    if (kind === 'enum') {
      skipDirectives(r);
      fields.push({ name, args: [], line });
      continue;
    }
    if (!r.accept(':')) continue;
    const type = readType(r);
    // An input field may have a default: it is then not required.
    let withDefault: string | undefined;
    if (r.accept('=')) withDefault = readValue(r);
    skipDirectives(r);
    fields.push({
      name,
      ...(type === undefined
        ? {}
        : { type: withDefault === undefined ? type : `${type} = ${withDefault}` }),
      args,
      line,
    });
  }
  r.accept('}');
  return fields;
}

function readSelections(r: Reader, depth: number): GqlSelection[] {
  const out: GqlSelection[] = [];
  if (!r.accept('{')) return out;
  while (!r.is('}') && r.peek() !== undefined) {
    if (r.atDefinition()) return out;
    const line = r.peek()?.line ?? 1;
    if (r.accept('...')) {
      if (r.is('on')) {
        r.next();
        r.name();
        skipDirectives(r);
        // An inline fragment's fields belong to the enclosing field's selection.
        out.push(...(depth < 20 ? readSelections(r, depth + 1) : []));
      } else if (r.peek()?.kind === 'name') {
        const spread = r.name() ?? '';
        skipDirectives(r);
        out.push({ name: `...${spread}`, spread, selections: [], line });
      } else {
        skipDirectives(r);
        out.push(...readSelections(r, depth + 1));
      }
      continue;
    }
    let name = r.name();
    if (name === undefined) {
      r.next();
      continue;
    }
    // `alias: field`: the schema's name is the second.
    if (r.accept(':')) name = r.name() ?? name;
    if (r.is('(')) r.skipGroup();
    skipDirectives(r);
    out.push({
      name,
      selections: r.is('{') && depth < 20 ? readSelections(r, depth + 1) : [],
      line,
    });
  }
  r.accept('}');
  return out;
}

function recover(r: Reader): void {
  // Skip to the next token that starts a definition at the top level.
  let depth = 0;
  while (r.peek() !== undefined) {
    const t = r.peek();
    if (t?.kind === 'punct' && (t.text === '{' || t.text === '(')) depth += 1;
    else if (t?.kind === 'punct' && (t.text === '}' || t.text === ')'))
      depth = Math.max(0, depth - 1);
    else if (depth === 0 && t?.kind === 'name' && DEFINITIONS.has(t.text)) return;
    r.next();
  }
}

/** Reads a GraphQL document: schema definitions, operations and fragments. */
export function parseGraphql(source: string): GqlDocument {
  const doc: GqlDocument = { types: [], operations: [], fragments: [], roots: {} };
  const r = new Reader(lex(source));
  while (r.peek() !== undefined) {
    const start = r.pos;
    try {
      readDefinition(r, doc);
    } catch {
      // A definition that cannot be read costs only itself.
    }
    if (r.pos === start) r.next();
    else if (r.pos <= start) recover(r);
  }
  return doc;
}

function readDefinition(r: Reader, doc: GqlDocument): void {
  if (r.peek()?.kind === 'string') {
    r.next();
    return;
  }
  const line = r.peek()?.line ?? 1;
  if (r.is('{')) {
    doc.operations.push({ kind: 'query', variables: [], selections: readSelections(r, 0), line });
    return;
  }
  const keyword = r.name();
  if (keyword === undefined) return;
  if (keyword === 'extend') {
    readDefinition(r, doc);
    return;
  }
  if (keyword === 'query' || keyword === 'mutation' || keyword === 'subscription') {
    const name = r.peek()?.kind === 'name' ? r.name() : undefined;
    const variables: GqlOperation['variables'] = [];
    if (r.accept('(')) {
      while (!r.is(')') && r.peek() !== undefined) {
        if (!r.accept('$')) {
          r.next();
          continue;
        }
        const v = r.name();
        r.accept(':');
        const type = readType(r);
        if (r.accept('=')) readValue(r);
        skipDirectives(r);
        if (v !== undefined) variables.push({ name: v, type: type ?? '?' });
      }
      r.accept(')');
    }
    skipDirectives(r);
    doc.operations.push({
      kind: keyword,
      ...(name === undefined ? {} : { name }),
      variables,
      selections: readSelections(r, 0),
      line,
    });
    return;
  }
  if (keyword === 'fragment') {
    const name = r.name() ?? '';
    r.name(); // on
    const on = r.name() ?? '';
    skipDirectives(r);
    doc.fragments.push({ name, on, selections: readSelections(r, 0), line });
    return;
  }
  if (keyword === 'schema') {
    skipDirectives(r);
    if (!r.accept('{')) return;
    while (!r.is('}') && r.peek() !== undefined) {
      const op = r.name();
      r.accept(':');
      const type = r.name();
      if ((op === 'query' || op === 'mutation' || op === 'subscription') && type !== undefined)
        doc.roots[op] = type;
    }
    r.accept('}');
    return;
  }
  if (keyword === 'directive') {
    r.accept('@');
    r.name();
    readArguments(r);
    while (
      r.peek() !== undefined &&
      !(
        r.peek()?.kind === 'name' &&
        DEFINITIONS.has(r.peek()?.text ?? '') &&
        r.peek(-1)?.text !== 'on' &&
        r.peek(-1)?.text !== '|'
      )
    )
      r.next();
    return;
  }
  const kind = keyword === 'type' ? 'object' : keyword;
  if (
    kind !== 'object' &&
    kind !== 'interface' &&
    kind !== 'input' &&
    kind !== 'enum' &&
    kind !== 'union' &&
    kind !== 'scalar'
  )
    return;
  const name = r.name();
  if (name === undefined) return;
  const implementsList: string[] = [];
  if (r.is('implements')) {
    r.next();
    r.accept('&');
    for (let n = r.name(); n !== undefined; n = r.accept('&') ? r.name() : undefined)
      implementsList.push(n);
  }
  skipDirectives(r);
  const type: GqlType = { kind, name, fields: [], implements: implementsList, members: [], line };
  if (kind === 'union') {
    if (r.accept('=')) {
      r.accept('|');
      for (let m = r.name(); m !== undefined; m = r.accept('|') ? r.name() : undefined)
        type.members.push(m);
    }
  } else if (kind !== 'scalar') {
    type.fields = readFields(r, kind);
  }
  doc.types.push(type);
}
