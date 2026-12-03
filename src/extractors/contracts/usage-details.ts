import { z } from 'zod';

/**
 * What an extractor records about one use of another repo's contract, in `usages[].details`
 * (architecture: Extractor contract). It is the whole vocabulary in one place: extractors build
 * their details against `UsageDetails`, so a misspelt key fails the type check, and the impact
 * rules read them through `parseUsageDetails`, so a key an extractor stops writing cannot
 * silently stop mattering. Stored JSON is exactly what it was; nothing here changes a stored
 * document, and no extractor's output changes.
 */
const strings = z.array(z.string());

const shape = {
  // Component, element and composable uses (React, Vue, Svelte, Angular, web components).
  /** Props passed, as written (JSX names, or template attributes). Absent when not reported. */
  props: strings,
  /** The use spreads an object over its props, which may carry any prop. */
  spreadsProps: z.boolean(),
  passesRef: z.boolean(),
  /** Listeners attached. Absent when the extractor does not report them (React). */
  events: strings,
  spreadsEvents: z.boolean(),
  /** Slots filled. Absent when the extractor does not report them. */
  slots: strings,
  /** Slots filled by a computed name, which may be any slot. */
  dynamicSlots: z.boolean(),
  /** Per slot, the props the filling template reads from it. */
  slotProps: z.record(z.string(), strings),
  /** Members of the component instance called through a template ref. */
  exposedUsed: strings,
  /** What a hook or composable's result is read for: the fields, and whether it is read whole. */
  fieldsRead: strings,
  readsAll: z.boolean(),
  destructuresArray: z.boolean(),
  /** How many items an array destructuring takes (`const [a, b] = useX()`). */
  items: z.number(),
  /** Per list field of a hook result, per item field, the lines that read it. */
  elementReads: z.record(z.string(), z.record(z.string(), z.array(z.number()))),

  // Module imports and Module Federation remotes.
  /** Names imported from a module or federation container. */
  members: strings,
  /**
   * This place is the import statement, not a reference to the name. A changed signature does
   * not hit it while the file references the name elsewhere: those references are the uses.
   */
  importStatement: z.boolean(),
  alias: z.string(),
  /** Remote entry URL per mode, and why one could not be worked out. */
  entries: z.record(z.string(), z.string()),
  unknownEntries: z.record(z.string(), z.string()),

  // Micro-frontend registrations (single-spa).
  loader: z.string(),
  activeWhen: z.string(),
  url: z.string(),
  layout: z.boolean(),

  // HTTP calls.
  /** The library the call goes through: `fetch`, `axios`, `ky`, `got`, `ofetch`, `superagent`. */
  client: z.string(),
  /** Per status code the code compares the response with, the lines of the comparisons. */
  statusChecks: z.record(z.string(), z.array(z.number())),
  /** Per request header the call sets (lower case), the lines where it is written. */
  sendsHeaders: z.record(z.string(), z.array(z.number())),
  /** Per request body field the code builds (`lines[].unitPrice`), the lines in this file where it is written. */
  sendsFields: z.record(z.string(), z.array(z.number())),
  /** Per field of the response body the code reads (`owner.name`), the lines in this file where it is read. */
  readsFields: z.record(z.string(), z.array(z.number())),
  /** The call's `headers` object spreads another, which may set any header. */
  spreadsHeaders: z.boolean(),
  /** Per query parameter the call sends (in its URL or its `params`), the lines where it is written. */
  sendsQuery: z.record(z.string(), z.array(z.number())),
  /** The call also sends query parameters the scan cannot name (a spread, a built query string). */
  spreadsQuery: z.boolean(),

  // Environment variable reads.
  /** False when the code has a fallback for a missing variable. */
  required: z.boolean(),

  // Database uses.
  /** What the code does with a table or column: select, insert, update, delete. */
  actions: strings,

  // Calls of functions and classes.
  /** How many positional arguments the call passes. */
  positional: z.number(),
  /** The keyword arguments the call passes, sorted. */
  keywords: strings,

  // Package manifests.
  group: z.string(),
  range: z.string(),
  resolved: z.string(),
  local: z.boolean(),
} as const;

export const usageDetailsSchema = z.object(shape).partial();
export type UsageDetails = z.infer<typeof usageDetailsSchema>;

/**
 * The details of a stored use, as far as they are well formed: each known key that has the right
 * shape is kept and anything else is dropped, so one odd value cannot hide the rest and an
 * unknown key is ignored. Never throws.
 */
export function parseUsageDetails(value: unknown): UsageDetails {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(shape)) {
    if (!(key in raw)) continue;
    const parsed = schema.safeParse(raw[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  // Each key was checked against its own schema above.
  return out;
}
