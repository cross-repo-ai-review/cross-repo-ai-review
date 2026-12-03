import type { Signature } from './signatures.js';

/** What the Vue and Svelte extractors collect about one component, before it becomes JSON. */
export interface ComponentParts {
  props: ReadonlyMap<string, { name: string; required?: boolean; type?: string; default?: string }>;
  emits: ReadonlyMap<string, { name: string; payload?: string }>;
  /** Slot name → slot props (name → type, when known). */
  slots: ReadonlyMap<string, { props: ReadonlyMap<string, string | undefined> }>;
  exposed: ReadonlySet<string>;
  acceptsMoreProps: boolean;
}

/**
 * The stored component signature: props always, then `emits`, `slots` and `exposed` only when
 * there are any, everything sorted by name so the same component always gives the same JSON.
 */
export function componentSignature(parts: ComponentParts): Signature {
  const signature: Signature = {
    props: [...parts.props.values()].sort(byName).map((p) => {
      const entry: Signature = { name: p.name };
      if (p.required !== undefined) entry.required = p.required;
      if (p.type !== undefined) entry.type = p.type;
      if (p.default !== undefined) entry.default = p.default;
      return entry;
    }),
  };
  if (parts.emits.size > 0) {
    signature.emits = [...parts.emits.values()].sort(byName).map((e) => ({ ...e }));
  }
  if (parts.slots.size > 0) {
    signature.slots = [...parts.slots.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([name, slot]) => {
        const entry: Signature = { name };
        if (slot.props.size > 0) {
          entry.props = [...slot.props.entries()]
            .sort(([a], [b]) => compare(a, b))
            .map(([propName, type]) => ({
              name: propName,
              ...(type === undefined ? {} : { type }),
            }));
        }
        return entry;
      });
  }
  if (parts.exposed.size > 0) signature.exposed = [...parts.exposed].sort(compare);
  if (parts.acceptsMoreProps) signature.acceptsMoreProps = true;
  return signature;
}

function byName(a: { name: string }, b: { name: string }): number {
  return compare(a.name, b.name);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
