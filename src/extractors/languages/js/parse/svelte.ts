import { parse } from 'svelte/compiler';
import ts from 'typescript';
import type { SyntaxIssue } from '../../../contracts/sdk.js';
import { syntaxIssuesOf } from './parse.js';

/** An attribute or directive on a template element, reduced to what extractors read. */
export interface SvelteAttr {
  /** `attr` (plain, `{shorthand}` and `name={expr}`), `spread`, or a directive: `on`, `bind`, `let`, `use`, `class`, … */
  kind: string;
  /** The attribute or directive name; empty for a spread. */
  name: string;
  /** Source text of the value: an expression, or the static text of a plain attribute. */
  value?: string;
}

/** An element, component or special tag, with the elements nested in it (also inside blocks). */
export interface SvelteElement {
  /** `Button`, `ui.Button`, `div`, `slot`, `svelte:fragment`, `svelte:component`. */
  tag: string;
  /** Whether the tag names a component rather than an HTML element or special tag. */
  component: boolean;
  line: number;
  attrs: SvelteAttr[];
  children: SvelteNode[];
  /** Has text or an expression tag directly inside (whitespace does not count). */
  hasText: boolean;
}

/** `{#snippet name(params)}` inside an element. */
export interface SvelteSnippet {
  snippet: string;
  line: number;
  children: SvelteNode[];
}

/** `{@render name(args)}`. */
export interface SvelteRender {
  render: string;
  line: number;
  /** Source text of the arguments. */
  args: string[];
}

export type SvelteNode = SvelteElement | SvelteSnippet | SvelteRender;

export interface ParsedSvelteFile {
  /** Repo-relative POSIX path. */
  path: string;
  /** The whole file, for snippets. */
  text: string;
  /** `<script>` (the instance), parsed as TypeScript; line numbers match the `.svelte` file. */
  instance?: ts.SourceFile;
  /** `<script module>` or `<script context="module">`. */
  module?: ts.SourceFile;
  template: SvelteNode[];
  syntaxIssues: SyntaxIssue[];
}

export function isSvelteFile(file: string): boolean {
  return file.endsWith('.svelte');
}

/** Minimal view of the compiler's modern AST, enough to walk without importing its types. */
interface Raw {
  type: string;
  start: number;
  end: number;
  name?: string;
  [key: string]: unknown;
}

/**
 * Reads a component with the Svelte compiler's parser, which reads Svelte 3, 4 and 5 syntax,
 * and parses each script block with TypeScript (architecture: Language parsers). A file the
 * compiler rejects comes back as `syntaxIssues`, never as a throw.
 */
export function parseSvelteFile(file: string, text: string): ParsedSvelteFile {
  const issues: SyntaxIssue[] = [];
  const parsed: ParsedSvelteFile = { path: file, text, template: [], syntaxIssues: issues };
  try {
    const root = parse(text, { modern: true, filename: file }) as unknown as {
      instance?: Raw;
      module?: Raw;
      fragment: Raw;
    };
    for (const [block, key] of [
      [root.instance, 'instance'],
      [root.module, 'module'],
    ] as const) {
      if (block === undefined) continue;
      const sourceFile = scriptSource(file, text, block);
      parsed[key] = sourceFile;
      issues.push(...syntaxIssuesOf(sourceFile));
    }
    parsed.template = nodesOf(root.fragment, text);
  } catch (error) {
    const at = errorPosition(error);
    issues.push({
      line: at.line,
      column: at.column,
      message:
        error instanceof Error
          ? (error.message.split('\n')[0] ?? '')
          : 'Could not parse the component',
    });
  }
  return parsed;
}

function errorPosition(error: unknown): { line: number; column: number } {
  const start = (error as { start?: { line?: number; column?: number } } | undefined)?.start;
  return { line: start?.line ?? 1, column: (start?.column ?? 0) + 1 };
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** Leading blank lines keep every script line number equal to the line in the `.svelte` file. */
function scriptSource(file: string, text: string, block: Raw): ts.SourceFile {
  const content = block.content as Raw;
  const lang = (block.attributes as Raw[] | undefined)?.find((a) => a.name === 'lang')?.value as
    Raw[] | undefined;
  const isTs = lang?.[0]?.data === 'ts';
  const code =
    '\n'.repeat(lineAt(text, content.start) - 1) + text.slice(content.start, content.end);
  return ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    isTs ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
}

const ELEMENT_TYPES = new Set([
  'Component',
  'RegularElement',
  'SlotElement',
  'SvelteFragment',
  'SvelteComponent',
  'SvelteElement',
  'SvelteSelf',
]);

/**
 * The elements, snippets and render tags in a fragment. Blocks (`{#if}`, `{#each}`, `{#await}`,
 * `{#key}`) are looked through, so an element nested in one is a child of the enclosing element.
 */
function nodesOf(node: unknown, text: string): SvelteNode[] {
  const out: SvelteNode[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const raw = value as Raw;
    if (typeof raw.type !== 'string') {
      for (const item of Object.values(raw)) visit(item);
      return;
    }
    if (ELEMENT_TYPES.has(raw.type)) {
      out.push(toElement(raw, text));
    } else if (raw.type === 'SnippetBlock') {
      out.push({
        snippet: (raw.expression as Raw).name ?? '',
        line: lineAt(text, raw.start),
        children: nodesOf(raw.body, text),
      });
    } else if (raw.type === 'RenderTag') {
      out.push(toRender(raw, text));
    } else if (BLOCK_PARTS.has(raw.type) || raw.type === 'Fragment') {
      for (const key of [
        'nodes',
        'body',
        'consequent',
        'alternate',
        'pending',
        'then',
        'catch',
        'fallback',
        'fragment',
      ]) {
        visit(raw[key]);
      }
    }
  };
  visit(node);
  return out;
}

const BLOCK_PARTS = new Set(['IfBlock', 'EachBlock', 'AwaitBlock', 'KeyBlock']);

function toElement(raw: Raw, text: string): SvelteElement {
  const fragment = raw.fragment as Raw | undefined;
  const nodes = (fragment?.nodes as Raw[] | undefined) ?? [];
  const tag = tagOf(raw, text);
  return {
    tag,
    component: raw.type === 'Component',
    line: lineAt(text, raw.start),
    attrs: ((raw.attributes as Raw[] | undefined) ?? []).map((a) => toAttr(a, text)),
    children: nodesOf(fragment, text),
    hasText: hasText(nodes),
  };
}

function tagOf(raw: Raw, text: string): string {
  if (raw.type === 'SvelteComponent') {
    const expression = raw.expression as Raw | undefined;
    return expression === undefined
      ? 'svelte:component'
      : `svelte:component=${text.slice(expression.start, expression.end)}`;
  }
  if (raw.type === 'SvelteFragment') return 'svelte:fragment';
  if (raw.type === 'SvelteSelf') return 'svelte:self';
  return raw.name ?? '';
}

/** Text and expression tags directly in a fragment, also inside blocks, but not inside elements. */
function hasText(nodes: readonly Raw[]): boolean {
  return nodes.some((n) => {
    if (n.type === 'Text') return typeof n.data === 'string' && n.data.trim() !== '';
    if (n.type === 'ExpressionTag' || n.type === 'HtmlTag') return true;
    if (BLOCK_PARTS.has(n.type)) {
      return [
        'consequent',
        'alternate',
        'body',
        'pending',
        'then',
        'catch',
        'fallback',
        'fragment',
      ].some((key) => {
        // A block's missing branch (`{#if}` without `{:else}`) is `null`.
        const part = n[key] as Raw | null | undefined;
        return hasText((part?.nodes as Raw[] | undefined) ?? []);
      });
    }
    return false;
  });
}

function toAttr(raw: Raw, text: string): SvelteAttr {
  const slice = (node: unknown) => {
    const r = node as Raw;
    return text.slice(r.start, r.end);
  };
  switch (raw.type) {
    case 'SpreadAttribute':
      return { kind: 'spread', name: '' };
    case 'Attribute': {
      const value = raw.value;
      const parts = Array.isArray(value) ? (value as Raw[]) : [];
      const first = parts[0];
      if (value === true) return { kind: 'attr', name: raw.name ?? '' };
      if (!Array.isArray(value)) {
        return { kind: 'attr', name: raw.name ?? '', value: slice((value as Raw).expression) };
      }
      if (first?.type === 'ExpressionTag' && parts.length === 1)
        return { kind: 'attr', name: raw.name ?? '', value: slice(first.expression) };
      return {
        kind: 'attr',
        name: raw.name ?? '',
        value: parts.map((p) => (p.type === 'Text' ? String(p.data) : '')).join(''),
      };
    }
    case 'OnDirective': {
      // Without an expression the event is forwarded (`<button on:click>`).
      const expression = raw.expression as Raw | null | undefined;
      return {
        kind: 'on',
        name: raw.name ?? '',
        ...(expression === null || expression === undefined ? {} : { value: slice(expression) }),
      };
    }
    case 'BindDirective':
      return { kind: 'bind', name: raw.name ?? '', value: slice(raw.expression) };
    case 'LetDirective': {
      const expression = raw.expression as Raw | null | undefined;
      return {
        kind: 'let',
        name: raw.name ?? '',
        ...(expression === null || expression === undefined ? {} : { value: slice(expression) }),
      };
    }
    default:
      return { kind: raw.type.replace(/Directive$/, '').toLowerCase(), name: raw.name ?? '' };
  }
}

function toRender(raw: Raw, text: string): SvelteRender {
  const expression = raw.expression as Raw;
  // `{@render children?.()}` wraps the call in an optional chain; `{@render header(item)}` is the call.
  const call = (expression.type === 'ChainExpression' ? expression.expression : expression) as Raw;
  const callee = call.callee as Raw | undefined;
  const args = ((call.arguments as Raw[] | undefined) ?? []).map((a) => text.slice(a.start, a.end));
  return {
    render: callee?.type === 'Identifier' ? (callee.name ?? '') : '',
    line: lineAt(text, raw.start),
    args,
  };
}
