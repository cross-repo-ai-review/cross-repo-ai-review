import type { AngularElement } from '../../parse/angular.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** One use of a component by tag in a template. */
export interface AngularUse {
  /** The tag as written, e.g. `acme-card`. */
  tag: string;
  /** 1-based line within the template text. */
  line: number;
  details: UsageDetails;
}

// Attributes every element takes; they are never inputs of the component.
const NOT_INPUTS = new Set(['class', 'id', 'style', 'slot']);

// Hyphenated names that are plain HTML, SVG or MathML elements, not custom ones.
const STANDARD_TAGS = new Set([
  'annotation-xml',
  'color-profile',
  'font-face',
  'font-face-format',
  'font-face-name',
  'font-face-src',
  'font-face-uri',
  'missing-glyph',
]);

/**
 * Every custom element (a tag with a hyphen) a template writes that this package does not
 * declare itself. Which component a tag is cannot be known here, because its selector lives in
 * the provider's repo: the linker finds it.
 */
export function templateUses(
  nodes: readonly AngularElement[],
  localSelectors: ReadonlySet<string>,
): AngularUse[] {
  const uses: AngularUse[] = [];
  const visit = (list: readonly AngularElement[]): void => {
    for (const element of list) {
      const tag = element.tag;
      if (
        tag.includes('-') &&
        !tag.startsWith('ng-') &&
        !STANDARD_TAGS.has(tag) &&
        !localSelectors.has(tag)
      )
        uses.push({ tag, line: element.line, details: elementDetails(element) });
      visit(element.children);
    }
  };
  visit(nodes);
  return uses;
}

function elementDetails(element: AngularElement): UsageDetails {
  const props = new Set(element.inputs);
  for (const attribute of element.attributes) {
    if (!NOT_INPUTS.has(attribute.name) && !/^(?:i18n|ng)/.test(attribute.name))
      props.add(attribute.name);
  }
  return {
    props: [...props].sort(),
    events: [...new Set(element.outputs)].sort(),
    slots: [...filledSlots(element)].sort(),
  };
}

/**
 * What a use projects into the component: its default slot for text or elements, and for each
 * child element its tag, its attribute names and its classes, which is what `select` matches on.
 */
function filledSlots(element: AngularElement): Set<string> {
  const slots = new Set<string>();
  if (element.hasText || element.children.length > 0) slots.add('default');
  for (const child of element.children) {
    slots.add(child.tag);
    for (const attribute of child.attributes) {
      if (attribute.name === 'class') {
        for (const name of attribute.value.split(/\s+/)) if (name !== '') slots.add(`.${name}`);
      } else slots.add(attribute.name);
    }
    for (const input of child.inputs) slots.add(input);
  }
  return slots;
}
