import { parse, type SFCScriptBlock, type SFCTemplateBlock } from '@vue/compiler-sfc';
import ts from 'typescript';
import type { SyntaxIssue } from '../../../contracts/sdk.js';
import { syntaxIssuesOf } from './parse.js';

/** An attribute or directive on a template element, reduced to what extractors read. */
export interface TemplateAttr {
  /** `bind` for `:x` and `v-bind:x`, `on` for `@x`, `slot` for `#x`, `model`, …; `attr` for plain attributes. */
  name: string;
  /** The argument (`title` in `:title`), if any. */
  arg?: string;
  /** The argument is an expression (`:[key]`), so its name is unknown. */
  dynamicArg: boolean;
  /** `sync` in `:title.sync`, `native` in `@click.native`, … */
  modifiers: string[];
  /** The value text: an expression for directives, a literal for plain attributes. */
  value?: string;
}

export interface TemplateElement {
  tag: string;
  line: number;
  attrs: TemplateAttr[];
  children: TemplateElement[];
  /** Has text or an interpolation inside (whitespace and comments do not count). */
  hasText: boolean;
}

export interface ParsedVueFile {
  /** Repo-relative POSIX path. */
  path: string;
  /** The whole file, for snippets. */
  text: string;
  /** `<script>`, parsed as TypeScript; line numbers match the `.vue` file. */
  script?: ts.SourceFile;
  /** `<script setup>`, same rules. */
  setup?: ts.SourceFile;
  /** Root-level elements of the `<template>`; empty for render-function components. */
  template: TemplateElement[];
  syntaxIssues: SyntaxIssue[];
}

export function isVueFile(file: string): boolean {
  return file.endsWith('.vue');
}

/**
 * Splits a single-file component with the Vue 3 parser and parses each script block with
 * TypeScript (architecture: Language parsers). Vue 2 syntax the Vue 3 parser rejects comes
 * back as `syntaxIssues`, never as a throw.
 */
export function parseVueFile(file: string, text: string): ParsedVueFile {
  const issues: SyntaxIssue[] = [];
  const parsed: ParsedVueFile = { path: file, text, template: [], syntaxIssues: issues };
  try {
    const { descriptor, errors } = parse(text, { filename: file });
    for (const error of errors) {
      const start = 'loc' in error ? error.loc?.start : undefined;
      issues.push({ line: start?.line ?? 1, column: start?.column ?? 1, message: error.message });
    }
    for (const [block, key] of [
      [descriptor.script, 'script'],
      [descriptor.scriptSetup, 'setup'],
    ] as const) {
      // A `<script src="…">` block is empty here; the file it names is not followed.
      if (block === null) continue;
      const sourceFile = scriptSource(file, block);
      parsed[key] = sourceFile;
      issues.push(...syntaxIssuesOf(sourceFile));
    }
    if (descriptor.template !== null) parsed.template = templateElements(descriptor.template);
  } catch (error) {
    issues.push({
      line: 1,
      column: 1,
      message: error instanceof Error ? error.message : 'Could not parse the component',
    });
  }
  return parsed;
}

/** Leading blank lines keep every script line number equal to the line in the `.vue` file. */
function scriptSource(file: string, block: SFCScriptBlock): ts.SourceFile {
  const text = '\n'.repeat(block.loc.start.line - 1) + block.content;
  const kinds: Record<string, ts.ScriptKind> = {
    ts: ts.ScriptKind.TS,
    tsx: ts.ScriptKind.TSX,
    jsx: ts.ScriptKind.JSX,
  };
  const kind = kinds[block.lang ?? ''] ?? ts.ScriptKind.JS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

// compiler-core's node types are not exported by compiler-sfc; these are the `NodeTypes` values
// the parser (not the transformer) produces.
const ELEMENT = 1;
const TEXT = 2;
const INTERPOLATION = 5;
const ATTRIBUTE = 6;

/** Minimal view of a compiler-core node, enough to walk without importing its types. */
interface RawNode {
  type: number;
  tag?: string;
  props?: RawProp[];
  children?: RawNode[];
  loc: { start: { line: number } };
}
interface RawProp {
  type: number;
  name: string;
  value?: { content: string };
  arg?: { content: string; isStatic: boolean };
  modifiers?: (string | { content: string })[];
  exp?: { content: string };
}

function templateElements(template: SFCTemplateBlock): TemplateElement[] {
  const root = template.ast as RawNode | undefined;
  return (root?.children ?? []).filter((n) => n.type === ELEMENT).map(toElement);
}

function toElement(node: RawNode): TemplateElement {
  const children = node.children ?? [];
  return {
    tag: node.tag ?? '',
    line: node.loc.start.line,
    attrs: (node.props ?? []).map(toAttr),
    children: children.filter((c) => c.type === ELEMENT).map(toElement),
    // The parser already drops whitespace-only text around elements.
    hasText: children.some((c) => c.type === INTERPOLATION || c.type === TEXT),
  };
}

function toAttr(prop: RawProp): TemplateAttr {
  if (prop.type === ATTRIBUTE) {
    return {
      name: 'attr',
      arg: prop.name,
      dynamicArg: false,
      modifiers: [],
      ...(prop.value === undefined ? {} : { value: prop.value.content }),
    };
  }
  return {
    name: prop.name,
    ...(prop.arg === undefined ? {} : { arg: prop.arg.content }),
    dynamicArg: prop.arg !== undefined && !prop.arg.isStatic,
    // Vue 3.4 and later give modifiers as nodes, earlier versions as strings.
    modifiers: (prop.modifiers ?? []).map((m) => (typeof m === 'string' ? m : m.content)),
    ...(prop.exp === undefined ? {} : { value: prop.exp.content }),
  };
}
