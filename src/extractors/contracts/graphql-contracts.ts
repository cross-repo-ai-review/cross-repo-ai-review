import type { Confidence, ConsumedContract, ExposedContract } from './contract.js';
import type { GqlDocument, GqlSelection, GqlType } from './graphql.js';
import type { UsageDetails } from './usage-details.js';

const BUILT_IN_SCALARS = new Set(['String', 'Int', 'Float', 'Boolean', 'ID']);
const MAX_PATHS = 200;
const MAX_USAGES = 50;
const ROOT_DEFAULTS = {
  query: 'Query',
  mutation: 'Mutation',
  subscription: 'Subscription',
} as const;

type Json = string | number | boolean | Json[] | { [key: string]: Json };

const bare = (type: string): string => type.replace(/[[\]!]/g, '').replace(/\s*=.*$/, '');

/** Collects GraphQL schemas and operations from any number of documents. */
export class GraphqlCollector {
  private readonly types = new Map<
    string,
    {
      type: GqlType;
      fields: Map<string, GqlType['fields'][number]>;
      where: { path: string; line: number };
    }
  >();
  private readonly uses = new Map<string, ConsumedContract>();

  constructor(private readonly dialect: string) {}

  /** Types of a schema. `extend type X` adds to `X`, as federation and schema stitching do. */
  addSchema(doc: GqlDocument, path: string, lineOffset = 0): void {
    for (const t of doc.types) {
      if (t.name.startsWith('__')) continue;
      const existing = this.types.get(t.name);
      if (existing === undefined) {
        this.types.set(t.name, {
          type: { ...t, members: [...t.members], implements: [...t.implements] },
          fields: new Map(t.fields.map((f) => [f.name, f])),
          where: { path, line: t.line + lineOffset },
        });
      } else {
        for (const f of t.fields) existing.fields.set(f.name, f);
        existing.type.members.push(...t.members.filter((m) => !existing.type.members.includes(m)));
        existing.type.implements.push(
          ...t.implements.filter((m) => !existing.type.implements.includes(m)),
        );
      }
    }
  }

  /** Operations as uses of the root types (the fields selected, as paths) and of input types used as variables. */
  addOperations(
    doc: GqlDocument,
    path: string,
    lineOffset = 0,
    confidence: Confidence = 'high',
  ): void {
    const fragments = new Map(doc.fragments.map((f) => [f.name, f]));
    for (const op of doc.operations) {
      const root = doc.roots[op.kind] ?? ROOT_DEFAULTS[op.kind];
      const paths: string[] = [];
      const walk = (
        selections: readonly GqlSelection[],
        prefix: string,
        seen: ReadonlySet<string>,
      ): void => {
        for (const s of selections) {
          if (paths.length >= MAX_PATHS) return;
          if (s.spread !== undefined) {
            const fragment = fragments.get(s.spread);
            if (fragment !== undefined && !seen.has(s.spread))
              walk(fragment.selections, prefix, new Set([...seen, s.spread]));
            continue;
          }
          if (s.name === '__typename') continue;
          const here = prefix === '' ? s.name : `${prefix}.${s.name}`;
          paths.push(here);
          walk(s.selections, here, seen);
        }
      };
      walk(op.selections, '', new Set());
      this.use(root, paths, { path, line: op.line + lineOffset }, confidence);
      for (const v of op.variables) {
        const name = bare(v.type);
        if (name !== '' && name !== '?' && !BUILT_IN_SCALARS.has(name))
          this.use(name, [], { path, line: op.line + lineOffset }, confidence);
      }
    }
  }

  private use(
    type: string,
    paths: string[],
    where: { path: string; line: number },
    confidence: Confidence,
  ): void {
    const usage = {
      location: where,
      ...(paths.length === 0
        ? {}
        : { details: { fieldsRead: [...new Set(paths)].sort() } satisfies UsageDetails }),
    };
    const existing = this.uses.get(type);
    if (existing === undefined) {
      this.uses.set(type, {
        kind: 'type',
        reference: { specifier: 'graphql', name: type },
        usages: [usage],
        confidence,
        evidence: 'graphql-operation',
        dialect: this.dialect,
      });
    } else if (existing.usages.length < MAX_USAGES) existing.usages.push(usage);
    if (confidence === 'high' && existing !== undefined) existing.confidence = 'high';
  }

  exposes(): ExposedContract[] {
    return [...this.types.values()]
      .sort((a, b) => a.type.name.localeCompare(b.type.name))
      .map(({ type, fields, where }) => ({
        kind: 'type' as const,
        name: type.name,
        location: where,
        signature: signatureOf(type, [...fields.values()]),
        exposedVia: 'graphql',
        confidence: 'high' as const,
        dialect: this.dialect,
      }));
  }

  consumes(): ConsumedContract[] {
    return [...this.uses.values()].sort((a, b) => a.reference.name.localeCompare(b.reference.name));
  }
}

function signatureOf(type: GqlType, fields: GqlType['fields']): { [key: string]: Json } {
  const sorted = [...fields].sort((a, b) => a.name.localeCompare(b.name));
  if (type.kind === 'enum') return { kind: 'enum', values: sorted.map((f) => f.name) };
  if (type.kind === 'union') return { kind: 'union', members: [...type.members].sort() };
  if (type.kind === 'scalar') return { kind: 'scalar' };
  if (type.kind === 'input')
    // A field with a default is not required: its type text then ends in the default, not `!`.
    return {
      kind: 'input',
      fields: sorted.map((f) => ({
        name: f.name,
        type: bare(f.type ?? '?'),
        list: (f.type ?? '').includes('['),
        required: (f.type ?? '').trimEnd().endsWith('!'),
      })),
    };
  return {
    kind: type.kind,
    fields: sorted.map((f) => ({
      name: f.name,
      type: (f.type ?? '?').trim(),
      ...(f.args.length === 0
        ? {}
        : {
            args: f.args.map((a) => ({
              name: a.name,
              type: a.type,
              required: a.type.endsWith('!') && a.default === undefined,
            })),
          }),
    })),
    ...(type.implements.length === 0 ? {} : { implements: [...type.implements].sort() }),
  };
}
