/** An attribute of an element in an HTML template. */
export interface HtmlAttr {
  /** `attr`, `prop` for `.value=${…}`, `bool` for `?disabled=${…}`, `event` for `@click=${…}`. */
  kind: 'attr' | 'prop' | 'bool' | 'event';
  name: string;
  /** The value as written (static text, or the placeholder for an expression), if any. */
  value?: string;
}

export interface HtmlElement {
  tag: string;
  /** 1-based line within the template text. */
  line: number;
  attrs: HtmlAttr[];
  children: HtmlElement[];
  /** Has text or an expression directly inside (whitespace does not count). */
  hasText: boolean;
}

const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

// Where a `${…}` expression was cut out of a tagged template.
export const PLACEHOLDER = '\u0000';

/**
 * A tolerant reader for the HTML inside `html` tagged templates: tags, attributes (with Lit's
 * `.prop`, `?bool` and `@event` prefixes) and nesting. It does not validate; malformed markup
 * gives whatever was readable. Expressions must already be replaced by `PLACEHOLDER`.
 */
export function parseHtmlTemplate(text: string): HtmlElement[] {
  const roots: HtmlElement[] = [];
  const stack: HtmlElement[] = [];
  const lineAt = (offset: number) => {
    let line = 1;
    for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
    return line;
  };
  const add = (element: HtmlElement) => {
    const parent = stack[stack.length - 1];
    if (parent === undefined) roots.push(element);
    else parent.children.push(element);
  };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text[i] === '<' && text[i + 1] === '/') {
      const end = text.indexOf('>', i);
      const name = text
        .slice(i + 2, end === -1 ? text.length : end)
        .trim()
        .toLowerCase();
      const at = stack.map((e) => e.tag.toLowerCase()).lastIndexOf(name);
      if (at !== -1) stack.length = at;
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (text[i] === '<' && /[A-Za-z]/.test(text[i + 1] ?? '')) {
      const start = i;
      i++;
      let tag = '';
      while (i < text.length && !/[\s/>]/.test(text[i] ?? '')) tag += text.charAt(i++);
      const element: HtmlElement = {
        tag,
        line: lineAt(start),
        attrs: [],
        children: [],
        hasText: false,
      };
      let selfClosed = false;
      while (i < text.length && text[i] !== '>') {
        if (/\s/.test(text[i] ?? '')) {
          i++;
        } else if (text[i] === '/') {
          selfClosed = true;
          i++;
        } else {
          let name = '';
          while (i < text.length && !/[\s=/>]/.test(text[i] ?? '')) name += text.charAt(i++);
          let value: string | undefined;
          while (/\s/.test(text[i] ?? '')) i++;
          if (text[i] === '=') {
            i++;
            while (/\s/.test(text[i] ?? '')) i++;
            const quote = text[i];
            if (quote === '"' || quote === "'") {
              const end = text.indexOf(quote, i + 1);
              value = text.slice(i + 1, end === -1 ? text.length : end);
              i = end === -1 ? text.length : end + 1;
            } else {
              let raw = '';
              while (i < text.length && !/[\s>]/.test(text[i] ?? '')) raw += text.charAt(i++);
              value = raw;
            }
          }
          if (name !== '' && name !== PLACEHOLDER) element.attrs.push(attrOf(name, value));
        }
      }
      if (text[i] === '>') i++;
      add(element);
      if (!selfClosed && !VOID.has(tag.toLowerCase())) stack.push(element);
      continue;
    }
    // Text up to the next tag.
    let next = text.indexOf('<', i + 1);
    if (next === -1) next = text.length;
    const parent = stack[stack.length - 1];
    if (parent !== undefined && text.slice(i, next).trim() !== '') parent.hasText = true;
    i = next;
  }
  return roots;
}

function attrOf(name: string, value: string | undefined): HtmlAttr {
  const kind = name.startsWith('.')
    ? 'prop'
    : name.startsWith('?')
      ? 'bool'
      : name.startsWith('@')
        ? 'event'
        : 'attr';
  const plain = kind === 'attr' ? name : name.slice(1);
  return { kind, name: plain, ...(value === undefined ? {} : { value }) };
}
