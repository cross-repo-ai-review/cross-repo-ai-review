import { parseTemplate } from '@angular/compiler';
import type { SyntaxIssue } from '../../../contracts/sdk.js';

/** An element, `<ng-content>`, `<ng-template>` or component tag of an Angular template. */
export interface AngularElement {
  tag: string;
  /** 1-based line within the template text. */
  line: number;
  /** Names of bound inputs: `[title]`, `[(open)]` and `bind-title`. */
  inputs: string[];
  /** Names of bound outputs: `(save)`, and `openChange` for `[(open)]`. */
  outputs: string[];
  /** Static attributes (`kind="primary"`) with their values. */
  attributes: { name: string; value: string }[];
  /** `#ref` names. */
  references: string[];
  children: AngularElement[];
  /** Has text or an interpolation directly inside. */
  hasText: boolean;
}

export interface ParsedAngularTemplate {
  nodes: AngularElement[];
  syntaxIssues: SyntaxIssue[];
}

/** Minimal view of the compiler's template AST, enough to walk without importing its types. */
interface Raw {
  constructor: { name: string };
  name?: string;
  value?: unknown;
  sourceSpan?: { start: { line: number } };
  inputs?: Raw[];
  outputs?: Raw[];
  attributes?: Raw[];
  references?: Raw[];
  tagName?: string | null;
  [key: string]: unknown;
}

// Keys that hold child nodes in elements, `<ng-template>`s and control-flow blocks.
const CHILD_KEYS = [
  'children',
  'branches',
  'cases',
  'empty',
  'placeholder',
  'loading',
  'error',
  'defaultCase',
];

/**
 * Reads an Angular template with `@angular/compiler`, the same parser the Angular CLI uses.
 * Control-flow blocks (`@if`, `@for`, `@switch`, `@defer`) are looked through, and `*ngIf` and
 * friends are folded into the element they sit on. Errors come back as `syntaxIssues`.
 */
export function parseAngularTemplate(text: string, url: string): ParsedAngularTemplate {
  const issues: SyntaxIssue[] = [];
  try {
    const result = parseTemplate(text, url, { preserveWhitespaces: false });
    for (const error of result.errors ?? []) {
      const start = error.span.start;
      issues.push({ line: start.line + 1, column: start.col + 1, message: error.msg });
    }
    return { nodes: elementsOf(result.nodes), syntaxIssues: issues };
  } catch (error) {
    issues.push({
      line: 1,
      column: 1,
      message: error instanceof Error ? error.message : 'Could not parse the template',
    });
    return { nodes: [], syntaxIssues: issues };
  }
}

function elementsOf(nodes: unknown): AngularElement[] {
  const out: AngularElement[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const raw = value as Raw;
    const kind = raw.constructor.name;
    // `*ngIf` and other structural directives wrap an element in a `Template`; the element inside is what counts.
    if (kind === 'Template' && raw.tagName != null) {
      visit(raw.children);
      return;
    }
    if (kind === 'Element' || kind === 'Template' || kind === 'Content') {
      out.push(toElement(raw));
      return;
    }
    // Blocks and their branches: look through to the elements inside.
    for (const key of CHILD_KEYS) visit(raw[key]);
  };
  visit(nodes);
  return out;
}

function toElement(raw: Raw): AngularElement {
  const kind = raw.constructor.name;
  const children = (raw.children as unknown[] | undefined) ?? [];
  return {
    tag: kind === 'Content' ? 'ng-content' : kind === 'Template' ? 'ng-template' : (raw.name ?? ''),
    line: (raw.sourceSpan?.start.line ?? 0) + 1,
    inputs: (raw.inputs ?? []).map((i) => i.name ?? ''),
    outputs: (raw.outputs ?? []).map((o) => o.name ?? ''),
    attributes: (raw.attributes ?? []).map((a) => ({
      name: a.name ?? '',
      value: typeof a.value === 'string' ? a.value : '',
    })),
    references: (raw.references ?? []).map((r) => r.name ?? ''),
    children: elementsOf(children),
    hasText: children.some(
      (c) =>
        typeof c === 'object' &&
        c !== null &&
        ['BoundText', 'Text'].includes((c as Raw).constructor.name) &&
        ((c as Raw).constructor.name === 'BoundText' || String((c as Raw).value).trim() !== ''),
    ),
  };
}
