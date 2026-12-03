import type { Confidence, ConsumedContract, ExposedContract } from './contract.js';
import type { UsageDetails } from './usage-details.js';

/**
 * How micro-frontends and other scripts of one page share state with each other: a `window` global,
 * a `localStorage` or `sessionStorage` key, a DOM event by name, a `BroadcastChannel`, or a
 * `postMessage` message type, or a state store (Redux, NgRx, Zustand, Pinia). An item is one `browser-state` contract per family and name, named
 * `family:name` and reached through `browser:<family>`.
 */
export type BrowserFamily =
  | 'window'
  | 'localStorage'
  | 'sessionStorage'
  | 'event'
  | 'channel'
  | 'message'
  /** A Redux slice by its key in the root state. */
  | 'redux'
  /** An NgRx feature by its key in the root state. */
  | 'ngrx'
  /** A Zustand or Pinia store by the hook a package exports (`useCartStore`). */
  | 'store';

export interface BrowserWhere {
  path: string;
  line: number;
  snippet?: string;
}

const MAX_USAGES = 50;

/** Collects what a package writes (exposed) and reads (used) of the shared browser state. */
export class BrowserStateCollector {
  private readonly written = new Map<
    string,
    { family: BrowserFamily; where: BrowserWhere; fields: Set<string>; confidence: Confidence }
  >();
  private readonly read = new Map<string, ConsumedContract>();

  constructor(private readonly dialect: string) {}

  write(
    family: BrowserFamily,
    name: string,
    where: BrowserWhere,
    options: { fields?: readonly string[]; confidence?: Confidence } = {},
  ): void {
    const key = `${family}:${name}`;
    const existing = this.written.get(key);
    if (existing === undefined) {
      this.written.set(key, {
        family,
        where,
        fields: new Set(options.fields ?? []),
        confidence: options.confidence ?? 'high',
      });
      return;
    }
    for (const f of options.fields ?? []) existing.fields.add(f);
    if (options.confidence === 'high') existing.confidence = 'high';
  }

  use(
    family: BrowserFamily,
    name: string,
    where: BrowserWhere,
    options: { fieldsRead?: readonly string[]; confidence?: Confidence } = {},
  ): void {
    const key = `${family}:${name}`;
    const usage = {
      location: { path: where.path, line: where.line },
      ...(where.snippet === undefined
        ? {}
        : { snippet: where.snippet.replace(/\s+/g, ' ').trim().slice(0, 200) }),
      ...(options.fieldsRead === undefined || options.fieldsRead.length === 0
        ? {}
        : {
            details: { fieldsRead: [...new Set(options.fieldsRead)].sort() } satisfies UsageDetails,
          }),
    };
    const existing = this.read.get(key);
    if (existing === undefined) {
      this.read.set(key, {
        kind: 'browser-state',
        reference: { specifier: family, name },
        usages: [usage],
        confidence: options.confidence ?? 'high',
        evidence: 'browser-state-use',
        dialect: this.dialect,
      });
      return;
    }
    if (existing.usages.length < MAX_USAGES) existing.usages.push(usage);
    if (options.confidence !== 'possible') existing.confidence = 'high';
  }

  exposes(): ExposedContract[] {
    return [...this.written.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, w]) => ({
        kind: 'browser-state' as const,
        name: key,
        location: { path: w.where.path, line: w.where.line },
        signature: {
          family: w.family,
          ...(w.fields.size === 0 ? {} : { fields: [...w.fields].sort() }),
        },
        exposedVia: `browser:${w.family}`,
        confidence: w.confidence,
        dialect: this.dialect,
      }));
  }

  consumes(): ConsumedContract[] {
    return [...this.read.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, c]) => c);
  }
}
