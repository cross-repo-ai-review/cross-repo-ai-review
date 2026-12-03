/**
 * The fields of a message payload, from a JSON Schema or an Avro schema (plan M5, "AsyncAPI, Avro
 * and JSON Schema"). Paths are the ones the body readers use: `address.city`, `lines[].sku`, each
 * parent as a path of its own. Both walkers only read what is written in the schema (and in the files
 * it points at inside the repo): nothing is fetched and nothing is run.
 */
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const MAX_DEPTH = 6;
const MAX_FIELDS = 500;

/** What the walkers ask of the world: the schema a `$ref` stands for, wherever it is written. */
export interface RefResolver {
  /** `{ schema, resolver }` for a reference seen in a schema, or `undefined` when it cannot be read. */
  resolve(ref: string): Promise<{ schema: unknown; resolver: RefResolver } | undefined>;
}

const join = (base: string, name: string) => (base === '' ? name : `${base}.${name}`);

/** The fields of a JSON Schema: `properties`, `items`, `allOf`, `oneOf`/`anyOf` (their fields, not required), `$ref`. */
export async function jsonSchemaFields(schema: unknown, resolver: RefResolver): Promise<string[]> {
  const found = new Set<string>();
  const walk = async (
    node: unknown,
    base: string,
    depth: number,
    res: RefResolver,
  ): Promise<void> => {
    if (depth > MAX_DEPTH || !isObject(node) || found.size >= MAX_FIELDS) return;
    if (typeof node['$ref'] === 'string') {
      const target = await res.resolve(node['$ref']);
      if (target !== undefined) await walk(target.schema, base, depth + 1, target.resolver);
      return;
    }
    for (const key of ['allOf', 'oneOf', 'anyOf']) {
      const list = node[key];
      if (Array.isArray(list)) for (const part of list) await walk(part, base, depth + 1, res);
    }
    if (isObject(node['properties']))
      for (const [name, value] of Object.entries(node['properties']).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        const path = join(base, name);
        found.add(path);
        await walk(value, path, depth + 1, res);
      }
    if (node['items'] !== undefined) await walk(node['items'], `${base}[]`, depth + 1, res);
  };
  await walk(schema, '', 0, resolver);
  return [...found].sort();
}

const PRIMITIVES = new Set([
  'null',
  'boolean',
  'int',
  'long',
  'float',
  'double',
  'bytes',
  'string',
]);

/** The fields of an Avro schema: a record's fields, nested records and arrays of records, named types by name. */
export function avroFields(schema: unknown): string[] {
  const named = new Map<string, unknown>();
  const register = (node: unknown, namespace: string, depth: number): void => {
    if (depth > 12) return;
    if (Array.isArray(node)) {
      for (const n of node) register(n, namespace, depth + 1);
      return;
    }
    if (!isObject(node)) return;
    const ns = typeof node['namespace'] === 'string' ? node['namespace'] : namespace;
    if (
      typeof node['name'] === 'string' &&
      ['record', 'enum', 'fixed', 'error'].includes(String(node['type']))
    ) {
      named.set(node['name'], node);
      named.set(`${ns}.${node['name']}`, node);
    }
    if (Array.isArray(node['fields']))
      for (const f of node['fields']) if (isObject(f)) register(f['type'], ns, depth + 1);
    register(node['items'], ns, depth + 1);
    register(node['values'], ns, depth + 1);
  };
  register(schema, '', 0);

  const found = new Set<string>();
  const walk = (type: unknown, base: string, depth: number): void => {
    if (depth > MAX_DEPTH || found.size >= MAX_FIELDS) return;
    if (Array.isArray(type)) {
      // A union: the non-null branches.
      for (const branch of type) if (branch !== 'null') walk(branch, base, depth + 1);
      return;
    }
    if (typeof type === 'string') {
      if (PRIMITIVES.has(type)) return;
      const target = named.get(type);
      if (target !== undefined) walk(target, base, depth + 1);
      return;
    }
    if (!isObject(type)) return;
    const kind = type['type'];
    if (kind === 'record' || kind === 'error') {
      for (const f of Array.isArray(type['fields']) ? type['fields'] : []) {
        if (!isObject(f) || typeof f['name'] !== 'string') continue;
        const path = join(base, f['name']);
        found.add(path);
        walk(f['type'], path, depth + 1);
      }
    } else if (kind === 'array') walk(type['items'], `${base}[]`, depth + 1);
    else if (isObject(kind) || Array.isArray(kind)) walk(kind, base, depth + 1);
  };
  walk(schema, '', 0);
  return [...found].sort();
}

/** Whether a payload is written as an Avro schema, by its declared format or by its shape. */
export function looksLikeAvro(schema: unknown, format: string | undefined): boolean {
  if (format !== undefined && /avro/i.test(format)) return true;
  return isObject(schema) && schema['type'] === 'record' && Array.isArray(schema['fields']);
}
