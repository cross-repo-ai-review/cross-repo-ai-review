/**
 * URL templates as the HTTP client extractors write them (architecture: Linking consumers to
 * providers): `{param}` for a value that varies, `{env:NAME}` for an environment variable.
 * Shared by every language pack's `http-client`.
 */
/** A URL as written, with the parts that are not literal turned into `{name}` placeholders. */
export interface UrlTemplate {
  text: string;
  /** True when it starts with literal text or an env var, so a provider can be found from it. */
  anchored: boolean;
}

/** Drops the query string and fragment, joins a base URL, and tidies slashes. */
export function joinUrl(base: UrlTemplate | undefined, url: UrlTemplate): UrlTemplate {
  const absolute = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url.text) || url.text.startsWith('{env:');
  const full =
    base === undefined || absolute
      ? url
      : {
          text: `${base.text.replace(/\/+$/, '')}/${url.text.replace(/^\/+/, '')}`,
          anchored: base.anchored,
        };
  const cleaned = stripQuery(full.text).replace(/(?<!:)\/{2,}/g, '/');
  return {
    text: cleaned.length > 1 ? cleaned.replace(/\/$/, '') : cleaned,
    anchored: full.anchored,
  };
}

/** Cuts the query string and fragment, but not a `?` or `#` inside a `{placeholder}`. */
function stripQuery(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char === '{') depth += 1;
    else if (char === '}') depth = Math.max(0, depth - 1);
    else if ((char === '?' || char === '#') && depth === 0) return text.slice(0, i);
  }
  return text;
}

/** A URL that is only placeholders says nothing a provider could be matched on. */
export function hasLiteral(url: UrlTemplate): boolean {
  return /[^{}\s/]/.test(url.text.replace(/\{[^}]*\}/g, ''));
}
