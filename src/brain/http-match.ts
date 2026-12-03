/**
 * Matching an HTTP call to a route (architecture: Linking consumers to providers). Pure string
 * work on URL templates in the form the extractors write: `{param}` for a value that varies,
 * `{env:NAME}` for an environment variable whose value is not known here, `{?}` for a base that
 * could not be read at all.
 */

export interface ParsedUrl {
  /** `host` or `host:port`, lower case, when the URL is absolute and its host is literal. */
  host?: string;
  /** Path template without query, always starting with `/`; `/` for none. */
  path: string;
}

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/{}]+)(\/.*)?$/i;

/** Splits a URL template into its host (when literal) and its path. */
export function parseUrl(template: string): ParsedUrl {
  // The query starts at the first `?` or `#` outside braces: `{?}` is the placeholder for a base
  // the extractor could not read, not a query.
  const bare = template.replace(/^((?:\{[^}]*\}|[^{?#])*)[?#].*$/, '$1');
  const absolute = ABSOLUTE.exec(bare);
  if (absolute !== null)
    return { host: (absolute[1] ?? '').toLowerCase(), path: normalisePath(absolute[2] ?? '/') };
  // `{env:BASE}/v1/x` and `{origin}/x`: the base is unknown, the path after it is what is known.
  const afterBase = /^\{[^}]*\}(\/.*)?$/.exec(bare);
  if (afterBase !== null) return { path: normalisePath(afterBase[1] ?? '/') };
  // `https://{host}/x`: a scheme with an unknown host.
  const unknownHost = /^(?:[a-z][a-z0-9+.-]*:)?\/\/\{[^}]*\}(\/.*)?$/i.exec(bare);
  if (unknownHost !== null) return { path: normalisePath(unknownHost[1] ?? '/') };
  return { path: normalisePath(bare) };
}

function normalisePath(path: string): string {
  const joined = `/${path
    .split('/')
    .filter((s) => s !== '')
    .join('/')}`;
  return joined;
}

/** The host and base path of one `servers` entry of a spec; `{variables}` in the host are unknown. */
export function parseServer(url: string): ParsedUrl {
  return parseUrl(url);
}

const PARAM = /^\{[^}]*\}$/;

/** Two path templates match when every segment is equal or at least one side is a parameter. */
export function pathsMatch(a: string, b: string): boolean {
  const left = a.split('/').filter(Boolean);
  const right = b.split('/').filter(Boolean);
  return left.length === right.length && left.every((s, i) => segmentsMatch(s, right[i] ?? ''));
}

function segmentsMatch(a: string, b: string): boolean {
  if (a === b || PARAM.test(a) || PARAM.test(b)) return true;
  if (!a.includes('{') && !b.includes('{')) return false;
  // `user-{id}` against `user-42` or `user-{n}`: compare with the placeholders as wildcards.
  const pattern = (s: string) =>
    new RegExp(
      `^${s
        .split(/\{[^}]*\}/)
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]+')}$`,
    );
  return a.includes('{') ? pattern(a).test(b.replace(/\{[^}]*\}/g, 'x')) : pattern(b).test(a);
}

/** A route accepts a call's method when they are equal, or either side accepts any. */
export function methodsMatch(route: string, call: string): boolean {
  return route === call || route === 'ALL' || call === 'ANY';
}

/** The environment variable a URL template starts with: `{env:CATALOG_URL}/x` → `CATALOG_URL`. */
export function envBase(template: string): string | undefined {
  return /^\{env:([A-Za-z_]\w*)\}/.exec(template)?.[1];
}

/**
 * Hosts are equal when they match exactly, or when they match without the port because one side
 * does not name one (`catalog` and `catalog:4002`).
 */
export function hostsEqual(a: string, b: string): boolean {
  if (a === b) return true;
  const [hostA, portA] = a.split(':');
  const [hostB, portB] = b.split(':');
  return hostA === hostB && (portA === undefined || portB === undefined);
}

/**
 * A stored environment value as a URL: a URL stays as it is, `host:port` gets a scheme (only the
 * host and the path matter here).
 */
export function urlOfValue(value: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return /^[\w.-]+:\d{2,5}$/.test(value) ? `http://${value}` : undefined;
}
