import ts from 'typescript';
import { parseHtmlTemplate, PLACEHOLDER, type HtmlElement } from '../../parse/html-template.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** One use of a custom element by tag in a template or in JSX. */
export interface ElementUse {
  /** The tag as written, e.g. `acme-button`. */
  tag: string;
  line: number;
  details: UsageDetails;
}

// Attributes every element takes; they are not properties of the custom element.
const NOT_PROPS = new Set([
  'class',
  'id',
  'style',
  'slot',
  'part',
  'hidden',
  'key',
  'ref',
  'children',
]);

/** Every custom element (a tag with a hyphen) written in the file, from `html` templates and JSX. */
export function elementsIn(sf: ts.SourceFile): HtmlElement[] {
  const out: HtmlElement[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(n) && /^(?:html|svg)$/.test(n.tag.getText(sf))) {
      const template = n.template;
      const text = ts.isNoSubstitutionTemplateLiteral(template)
        ? template.text
        : template.head.text +
          template.templateSpans.map((s) => PLACEHOLDER + s.literal.text).join('');
      const first = sf.getLineAndCharacterOfPosition(template.getStart(sf)).line + 1;
      out.push(...shifted(parseHtmlTemplate(text), first - 1));
    } else if (ts.isJsxSelfClosingElement(n) || ts.isJsxElement(n)) {
      const element = ts.isJsxElement(n) ? n : undefined;
      const opening = ts.isJsxElement(n) ? n.openingElement : n;
      if (opening.tagName.getText(sf).includes('-')) out.push(fromJsx(opening, element, sf));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function shifted(elements: HtmlElement[], by: number): HtmlElement[] {
  return elements.map((e) => ({ ...e, line: e.line + by, children: shifted(e.children, by) }));
}

function fromJsx(
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  element: ts.JsxElement | undefined,
  sf: ts.SourceFile,
): HtmlElement {
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const attrs: HtmlElement['attrs'] = [];
  for (const attribute of opening.attributes.properties) {
    if (!ts.isJsxAttribute(attribute)) continue;
    const name = attribute.name.getText(sf);
    const value =
      attribute.initializer !== undefined && ts.isStringLiteral(attribute.initializer)
        ? attribute.initializer.text
        : undefined;
    // Stencil and React 19 wire `onSaved={…}` to the `saved` event.
    const event = /^on([A-Z].*)$/.exec(name);
    if (event?.[1] !== undefined)
      attrs.push({ kind: 'event', name: event[1].charAt(0).toLowerCase() + event[1].slice(1) });
    else attrs.push({ kind: 'attr', name, ...(value === undefined ? {} : { value }) });
  }
  const children: HtmlElement[] = [];
  let hasText = false;
  for (const child of element?.children ?? []) {
    if (ts.isJsxText(child)) {
      if (child.text.trim() !== '') hasText = true;
    } else if (ts.isJsxExpression(child)) {
      hasText = true;
    } else if (ts.isJsxElement(child)) {
      children.push(fromJsx(child.openingElement, child, sf));
    } else if (ts.isJsxSelfClosingElement(child)) {
      children.push(fromJsx(child, undefined, sf));
    }
  }
  return { tag: opening.tagName.getText(sf), line: line(opening), attrs, children, hasText };
}

/**
 * Every custom element (a tag with a hyphen) written in the file that this package does not
 * register itself. Which element a tag is cannot be known here, because it is registered in
 * the provider's repo: the linker finds it by selector.
 */
export function elementUses(
  elements: readonly HtmlElement[],
  localTags: ReadonlySet<string>,
): ElementUse[] {
  const uses: ElementUse[] = [];
  const visit = (list: readonly HtmlElement[]): void => {
    for (const element of list) {
      if (element.tag.includes('-') && !localTags.has(element.tag))
        uses.push({ tag: element.tag, line: element.line, details: elementDetails(element) });
      visit(element.children);
    }
  };
  visit(elements);
  return uses;
}

function elementDetails(element: HtmlElement): UsageDetails {
  const props = new Set<string>();
  const events = new Set<string>();
  for (const attr of element.attrs) {
    if (attr.kind === 'event') events.add(attr.name);
    else if (!NOT_PROPS.has(attr.name)) props.add(attr.name);
  }
  const slots = new Set<string>();
  if (element.hasText) slots.add('default');
  for (const child of element.children) {
    const slot = child.attrs.find((a) => a.kind === 'attr' && a.name === 'slot')?.value;
    slots.add(slot === undefined || slot.includes(PLACEHOLDER) ? 'default' : slot);
  }
  return { props: [...props].sort(), events: [...events].sort(), slots: [...slots].sort() };
}
