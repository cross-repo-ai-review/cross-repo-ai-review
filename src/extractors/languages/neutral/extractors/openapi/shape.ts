/** A JSON Schema node reduced to what a caller depends on; any JSON value. */
export type Shape = Record<string, unknown>;

type Json = Record<string, unknown>;

const MAX_DEPTH = 8;
const MAX_PROPERTIES = 200;

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Follows `#/a/b` pointers inside one spec; anything else is not followed (never leaves the file). */
export function resolvePointer(root: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let node: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObject(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

export interface ShapeContext {
  root: unknown;
  /** Refs that could not be followed (other files, URLs, missing targets), for one problem per file. */
  unresolved: Set<string>;
}

/**
 * Reduces a schema to type, format, enum, nullability, properties, required, items and
 * alternatives. Descriptions and examples are dropped: they change often and never break a
 * caller. Local `$ref`s are inlined; a cycle or a deep chain keeps the `$ref` so the result
 * stays finite and deterministic.
 */
export function shapeOf(
  schema: unknown,
  ctx: ShapeContext,
  stack: readonly string[] = [],
): Shape | undefined {
  if (!isObject(schema)) return undefined;
  if (typeof schema.$ref === 'string') return followRef(schema.$ref, ctx, stack);

  const out: Shape = {};
  const type = schema.type;
  if (typeof type === 'string') out.type = type;
  else if (Array.isArray(type)) out.type = type.filter((t) => typeof t === 'string').sort();
  if (typeof schema.format === 'string') out.format = schema.format;
  if (schema.nullable === true) out.nullable = true;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;

  const properties = collectProperties(schema, ctx, stack);
  if (properties !== undefined) {
    out.properties = properties;
    // `allOf` inheritance often states the type only on a member.
    out.type ??= 'object';
  }
  const required = collectRequired(schema);
  if (required.length > 0) out.required = required;

  const items = shapeOf(schema.items, ctx, stack);
  if (items !== undefined) out.items = items;
  if (isObject(schema.additionalProperties)) {
    const extra = shapeOf(schema.additionalProperties, ctx, stack);
    if (extra !== undefined) out.additionalProperties = extra;
  } else if (typeof schema.additionalProperties === 'boolean') {
    out.additionalProperties = schema.additionalProperties;
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const alternatives = schema[key];
    if (!Array.isArray(alternatives)) continue;
    out[key] = alternatives.map((a) => shapeOf(a, ctx, stack) ?? {});
  }
  return out;
}

function followRef(ref: string, ctx: ShapeContext, stack: readonly string[]): Shape {
  if (stack.includes(ref) || stack.length >= MAX_DEPTH) return { $ref: ref };
  const target = resolvePointer(ctx.root, ref);
  if (target === undefined) {
    ctx.unresolved.add(ref);
    return { $ref: ref };
  }
  return shapeOf(target, ctx, [...stack, ref]) ?? { $ref: ref };
}

// `allOf` members contribute their properties to the object, which is how specs write inheritance.
function members(schema: Json): Json[] {
  const all = Array.isArray(schema.allOf) ? schema.allOf.filter(isObject) : [];
  return [schema, ...all];
}

function collectProperties(
  schema: Json,
  ctx: ShapeContext,
  stack: readonly string[],
): Record<string, Shape> | undefined {
  const collected: Record<string, Shape> = {};
  for (const member of members(schema)) {
    const resolved = typeof member.$ref === 'string' ? refTarget(member.$ref, ctx) : member;
    if (resolved === undefined) continue;
    const nextStack = typeof member.$ref === 'string' ? [...stack, member.$ref] : stack;
    if (typeof member.$ref === 'string' && stack.includes(member.$ref)) continue;
    const properties = resolved.properties;
    if (!isObject(properties)) continue;
    for (const key of Object.keys(properties).sort()) {
      if (Object.keys(collected).length >= MAX_PROPERTIES) break;
      collected[key] = shapeOf(properties[key], ctx, nextStack) ?? {};
    }
    // allOf inside a referenced member is rare, and one level keeps the result bounded.
  }
  return Object.keys(collected).length === 0 ? undefined : collected;
}

function collectRequired(schema: Json): string[] {
  const names = new Set<string>();
  for (const member of members(schema)) {
    if (!Array.isArray(member.required)) continue;
    for (const name of member.required) if (typeof name === 'string') names.add(name);
  }
  return [...names].sort();
}

function refTarget(ref: string, ctx: ShapeContext): Json | undefined {
  const target = resolvePointer(ctx.root, ref);
  if (isObject(target)) return target;
  ctx.unresolved.add(ref);
  return undefined;
}
