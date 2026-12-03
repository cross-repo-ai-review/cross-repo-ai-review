/**
 * Values produced by evaluating a config file statically (without running it).
 * Calls that are not evaluated, such as `federation({...})`, are kept as `call` values so
 * extractors can read their arguments. Anything that cannot be worked out is `unknown`.
 */
export type StaticValue =
  | { type: 'literal'; value: string | number | boolean | null | undefined }
  | { type: 'array'; items: StaticValue[] }
  | {
      type: 'object';
      entries: Map<string, StaticValue>;
      /** True when keys may exist that are not listed (an unknown spread, environment variables). */
      open?: boolean;
    }
  | {
      type: 'call';
      /** The callee as written, e.g. `federation` or `container.ModuleFederationPlugin`. */
      callee: string;
      /** Package the callee was imported or required from, if any. */
      importedFrom?: string;
      isNew: boolean;
      args: StaticValue[];
      line: number;
    }
  /** A path inside the repo, relative to its root (from `__dirname`, `path.resolve`, …). */
  | { type: 'path'; path: string }
  /** Something only known when the code runs, such as a non-literal function. */
  | { type: 'opaque'; reason: string; line: number };

export const literal = (value: string | number | boolean | null | undefined): StaticValue => ({
  type: 'literal',
  value,
});

export const opaque = (reason: string, line: number): StaticValue => ({
  type: 'opaque',
  reason,
  line,
});

export function objectOf(entries: Record<string, StaticValue>): StaticValue {
  return { type: 'object', entries: new Map(Object.entries(entries)) };
}

/** Reads a nested property such as `resolve.alias`; `undefined` when any step is missing. */
export function getPath(value: StaticValue | undefined, dotted: string): StaticValue | undefined {
  let current = value;
  for (const key of dotted.split('.')) {
    if (current?.type !== 'object') return undefined;
    current = current.entries.get(key);
  }
  return current;
}

export function asString(value: StaticValue | undefined): string | undefined {
  return value?.type === 'literal' && typeof value.value === 'string' ? value.value : undefined;
}

/** JS truthiness for values known statically; `undefined` when it cannot be known. */
export function truthiness(value: StaticValue): boolean | undefined {
  switch (value.type) {
    case 'literal':
      return Boolean(value.value);
    case 'array':
    case 'object':
    case 'path':
      return true;
    default:
      return undefined;
  }
}

/** Converts to plain JSON for tests, logs and storage. Opaque parts keep their reason. */
export function toJson(value: StaticValue): unknown {
  switch (value.type) {
    case 'literal':
      return value.value;
    case 'array':
      return value.items.map(toJson);
    case 'object': {
      const entries = Object.fromEntries([...value.entries].map(([k, v]) => [k, toJson(v)]));
      return value.open === true ? { ...entries, $open: true } : entries;
    }
    case 'call':
      return {
        $call: value.callee,
        ...(value.importedFrom === undefined ? {} : { from: value.importedFrom }),
        ...(value.isNew ? { new: true } : {}),
        args: value.args.map(toJson),
      };
    case 'path':
      return { $path: value.path };
    case 'opaque':
      return { $opaque: value.reason };
  }
}
