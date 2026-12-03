import ts from 'typescript';
import type { ParsedSvelteFile, SvelteElement, SvelteNode } from '../../parse/svelte.js';
import type { ImportBinding } from '../modules/imports.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** One use of another repo's component, with what it passes. */
export interface SvelteUse {
  specifier: string;
  name: string;
  line: number;
  details: UsageDetails;
  /** The use only makes sense in Svelte 3 and 4 (`let:`, `slot=`) or only in Svelte 5 (snippets). */
  style: 'legacy' | 'runes' | undefined;
}

/**
 * Template uses of imported components: `<Card>`, `<ui.Card>` (namespace import) and
 * `<svelte:component this={Card}>`. A tag finds its component among the script's imports.
 */
export function componentUses(
  parsed: ParsedSvelteFile,
  bindings: readonly ImportBinding[],
): SvelteUse[] {
  const byLocal = new Map(bindings.filter((b) => !b.typeOnly).map((b) => [b.local, b]));
  if (byLocal.size === 0) return [];
  const scripts = [parsed.instance, parsed.module].filter((s) => s !== undefined);
  const uses: SvelteUse[] = [];
  const visit = (nodes: readonly SvelteNode[]): void => {
    for (const node of nodes) {
      if ('render' in node) continue;
      if ('snippet' in node) {
        visit(node.children);
        continue;
      }
      const target = lookup(node, byLocal);
      if (target !== undefined) {
        const { details, style } = elementDetails(node, scripts);
        uses.push({
          specifier: target.binding.specifier,
          name: target.name,
          line: node.line,
          details,
          style,
        });
      }
      visit(node.children);
    }
  };
  visit(parsed.template);
  return uses;
}

function lookup(
  element: SvelteElement,
  byLocal: ReadonlyMap<string, ImportBinding>,
): { binding: ImportBinding; name: string } | undefined {
  const dynamic = /^svelte:component=(\w+)$/.exec(element.tag);
  if (dynamic !== null) return plain(byLocal.get(dynamic[1] ?? ''));
  if (!element.component) return undefined;
  // `<ui.Card>` reads `Card` from a namespace import `ui`.
  const dot = element.tag.indexOf('.');
  if (dot > 0) {
    const binding = byLocal.get(element.tag.slice(0, dot));
    return binding?.namespace === true ? { binding, name: element.tag.slice(dot + 1) } : undefined;
  }
  return plain(byLocal.get(element.tag));
}

function plain(
  binding: ImportBinding | undefined,
): { binding: ImportBinding; name: string } | undefined {
  return binding === undefined
    ? undefined
    : { binding, name: binding.namespace ? '*' : binding.name };
}

function elementDetails(
  element: SvelteElement,
  scripts: readonly ts.SourceFile[],
): { details: UsageDetails; style: SvelteUse['style'] } {
  const props = new Set<string>();
  const events = new Set<string>();
  const slotProps: { [slot: string]: string[] } = {};
  let spreadsProps = false;
  let ref: string | undefined;
  let legacy = false;
  for (const attr of element.attrs) {
    if (attr.kind === 'spread') spreadsProps = true;
    else if (attr.kind === 'attr') props.add(attr.name);
    else if (attr.kind === 'bind') {
      if (attr.name === 'this') ref = attr.value;
      else props.add(attr.name);
    } else if (attr.kind === 'on') events.add(attr.name);
    else if (attr.kind === 'let') {
      legacy = true;
      addSlotProp(slotProps, 'default', attr.name);
    }
  }
  const slots = new Set<string>();
  let content = element.hasText;
  let snippets = false;
  for (const child of element.children) {
    if ('render' in child) continue;
    if ('snippet' in child) {
      snippets = true;
      slots.add(child.snippet === 'children' ? 'default' : child.snippet);
      continue;
    }
    const slot = child.attrs.find((a) => a.kind === 'attr' && a.name === 'slot');
    if (slot?.value === undefined) {
      content = true;
      continue;
    }
    legacy = true;
    slots.add(slot.value);
    for (const attr of child.attrs) {
      if (attr.kind === 'let') addSlotProp(slotProps, slot.value, attr.name);
    }
  }
  if (content && (!slots.has('default') || !snippets)) slots.add('default');
  const details: UsageDetails = {
    props: [...props].sort(),
    events: [...events].sort(),
    slots: [...slots].sort(),
  };
  if (spreadsProps) details.spreadsProps = true;
  if (Object.keys(slotProps).length > 0) {
    details.slotProps = Object.fromEntries(
      Object.entries(slotProps).map(([name, list]) => [name, [...new Set(list)].sort()]),
    );
  }
  if (ref !== undefined) details.exposedUsed = refMembers(scripts, ref);
  return { details, style: snippets ? 'runes' : legacy ? 'legacy' : undefined };
}

function addSlotProp(into: { [slot: string]: string[] }, slot: string, prop: string): void {
  (into[slot] ??= []).push(prop);
}

/** Members called or read through `bind:this={dialog}`: `dialog.open()`, `dialog?.close()`. */
function refMembers(scripts: readonly ts.SourceFile[], ref: string): string[] {
  const members = new Set<string>();
  for (const sf of scripts) {
    const visit = (n: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === ref
      )
        members.add(n.name.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...members].sort();
}
