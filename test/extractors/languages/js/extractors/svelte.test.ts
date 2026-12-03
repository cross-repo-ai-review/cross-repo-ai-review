import { describe, expect, it } from 'vitest';
import { diffSignature } from '../../../../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../../../../src/brain/documents.js';
import { assessImpact } from '../../../../../src/brain/impact.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>, extractors = ['svelte']) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(extractors),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

function pkg(svelte: string): string {
  return `{ "name": "ui", "main": "index.js", "dependencies": { "svelte": "${svelte}", "lib": "1.0.0" } }`;
}

/** One exposed component from a `.svelte` source, re-exported by name from the package entry. */
async function exposed(source: string, version = '5.0.0', extra: Record<string, string> = {}) {
  const result = await scan({
    'package.json': pkg(version),
    'index.js': "export { default as Thing } from './Thing.svelte';",
    'Thing.svelte': source,
    ...extra,
  });
  const found = result.exposes.find((e) => e.name === 'Thing');
  if (found === undefined) throw new Error(`not exposed: ${JSON.stringify(result.problems)}`);
  return { ...found, signature: found.signature as Record<string, unknown> };
}

/** The usage details of one component used from another package in `App.svelte`. */
async function used(markup: string, script = '', version = '5.0.0') {
  const result = await scan({
    'package.json': pkg(version),
    'App.svelte': `<script>\nimport { Card } from 'lib';\n${script}\n</script>\n${markup}\n`,
  });
  const found = result.consumes.find((c) => c.reference.name === 'Card');
  if (found === undefined) throw new Error(`not consumed: ${JSON.stringify(result.problems)}`);
  expect(found.usages).toHaveLength(1);
  return found.usages[0]?.details as Record<string, unknown>;
}

describe('svelte dialects', () => {
  const legacy = '<script>\n  export let a;\n</script>';
  const runes = '<script>\n  let { a } = $props();\n</script>';
  const neutral = '<p>hello</p>';

  it.each([
    ['3.59.2', neutral, 'legacy', 'high'],
    ['4.2.19', neutral, 'legacy', 'high'],
    ['5.57.2', neutral, 'runes', 'high'],
    ['6.0.0', neutral, 'runes', 'possible'],
  ])(
    'reads Svelte %s with the dialect its version says',
    async (version, source, dialect, confidence) => {
      const found = await exposed(source, version);
      expect([found.dialect, found.confidence]).toEqual([dialect, confidence]);
    },
  );

  it('lets syntax win over the declared version, both ways', async () => {
    expect((await exposed(runes, '4.2.19')).dialect).toBe('runes');
    expect((await exposed(legacy, '5.57.2')).dialect).toBe('legacy');
    expect(
      (
        await exposed(
          `${legacy}\n${runes}`.replace('<script>\n  export let a;\n</script>\n', ''),
          '4.2.19',
        )
      ).dialect,
    ).toBe('runes');
  });

  it('reads a snippet render as Svelte 5 and a slot as older', async () => {
    expect((await exposed('{@render children?.()}', '4.2.19')).dialect).toBe('runes');
    expect((await exposed('<slot />', '5.57.2')).dialect).toBe('legacy');
  });

  it('reports an untested major, and reads with runes when nothing says otherwise', async () => {
    const result = await scan({
      'package.json': '{ "name": "ui", "main": "index.js", "dependencies": { "svelte": "6.0.0" } }',
      'index.js': "export { default as Thing } from './Thing.svelte';",
      'Thing.svelte': neutral,
    });
    expect(result.problems).toContainEqual({ path: '.', message: 'svelte 6: untested version' });
    const unversioned = await scan({
      'package.json':
        '{ "name": "ui", "main": "index.js", "dependencies": { "svelte": "latest" } }',
      'index.js': "export { default as Thing } from './Thing.svelte';",
      'Thing.svelte': neutral,
    });
    expect(unversioned.exposes[0]).toMatchObject({ dialect: 'runes', confidence: 'possible' });
  });
});

describe('svelte props', () => {
  it('reads export let: required without a value, optional with one, types kept', async () => {
    const found = await exposed(
      '<script lang="ts">\n  export let id: number;\n  export let tone = "info";\n  export let size: "sm" | "lg" = "sm";\n  export let maybe = undefined;\n  let local = 1;\n</script>',
      '4.2.19',
    );
    expect(found.signature.props).toEqual([
      { name: 'id', required: true, type: 'number' },
      { name: 'maybe', required: false, default: 'undefined' },
      { name: 'size', required: false, type: '"sm" | "lg"', default: '"sm"' },
      { name: 'tone', required: false, default: '"info"' },
    ]);
  });

  it('reads export { local as name } as a prop when the local is a let, else as an exposed member', async () => {
    const found = await exposed(
      '<script>\n  let inner = 1;\n  function go() {}\n  export { inner as value, go as run };\n</script>',
      '4.2.19',
    );
    expect(found.signature.props).toEqual([{ name: 'value', required: true }]);
    expect(found.signature.exposed).toEqual(['run']);
  });

  it('reads $props destructuring with defaults, types and a rest', async () => {
    const found = await exposed(
      [
        '<script lang="ts">',
        '  interface Props { label: string; size?: "sm" | "lg"; count?: number }',
        '  let { label, size = "sm", ...rest }: Props = $props();',
        '</script>',
      ].join('\n'),
    );
    expect(found.signature).toEqual({
      props: [
        { name: 'count', required: false, type: 'number' },
        { name: 'label', required: true, type: 'string' },
        { name: 'size', required: false, type: '"sm" | "lg"', default: '"sm"' },
      ],
      acceptsMoreProps: true,
    });
  });

  it('reads untyped $props: a default makes a prop optional, no default leaves it unknown', async () => {
    const found = await exposed(
      '<script>\n  let { a, b = 2, c = $bindable(3), d = $bindable() } = $props();\n</script>',
    );
    expect(found.signature.props).toEqual([
      { name: 'a' },
      { name: 'b', required: false, default: '2' },
      { name: 'c', required: false, default: '3' },
      { name: 'd' },
    ]);
  });

  it('follows the props type through an import, and the generic form', async () => {
    const found = await exposed(
      '<script lang="ts">\n  import type { Props } from \'./types\';\n  let { a }: Props = $props();\n</script>',
      '5.0.0',
      { 'types.ts': 'export interface Props { a: string; b?: number }' },
    );
    expect(found.signature.props).toEqual([
      { name: 'a', required: true, type: 'string' },
      { name: 'b', required: false, type: 'number' },
    ]);
    const generic = await exposed(
      '<script lang="ts">\n  let { a } = $props<{ a: string }>();\n</script>',
    );
    expect(generic.signature.props).toEqual([{ name: 'a', required: true, type: 'string' }]);
  });

  it('says the props are incomplete when their type or holder cannot be read', async () => {
    const unknownType = await exposed(
      '<script lang="ts">\n  import type { Props } from \'elsewhere\';\n  let { a }: Props = $props();\n</script>',
    );
    expect(unknownType.signature.acceptsMoreProps).toBe(true);
    const whole = await exposed('<script>\n  let props = $props();\n</script>');
    expect(whole.signature.acceptsMoreProps).toBe(true);
    const legacyRest = await exposed(
      '<script>\n  export let a;\n</script>\n{$$restProps.x}',
      '4.2.19',
    );
    expect(legacyRest.signature.acceptsMoreProps).toBe(true);
    const plain = await exposed('<script>\n  export let a;\n</script>', '4.2.19');
    expect(plain.signature.acceptsMoreProps).toBeUndefined();
  });

  it('lists nothing for a component without a script', async () => {
    expect((await exposed('<p>hi</p>')).signature).toEqual({ props: [] });
  });
});

describe('svelte events', () => {
  it('reads the dispatcher type and dispatch calls; null payloads carry nothing', async () => {
    const found = await exposed(
      [
        '<script lang="ts">',
        '  import { createEventDispatcher } from "svelte";',
        '  const send = createEventDispatcher<{ save: number; close: null; reset: never }>();',
        '  function go() { send("open"); send("save", 1); }',
        '</script>',
      ].join('\n'),
      '4.2.19',
    );
    expect(found.signature.emits).toEqual([
      { name: 'close' },
      { name: 'open' },
      { name: 'reset' },
      { name: 'save', payload: 'number' },
    ]);
  });

  it('reads an untyped dispatcher from its calls, and ignores other functions', async () => {
    const found = await exposed(
      '<script>\n  import { createEventDispatcher } from "svelte";\n  const dispatch = createEventDispatcher();\n  function other(x) {}\n  dispatch("a");\n  other("b");\n</script>',
      '4.2.19',
    );
    expect(found.signature.emits).toEqual([{ name: 'a' }]);
  });

  it('reads on: directives without a handler as forwarded events', async () => {
    const found = await exposed(
      '<button on:click>x</button><input on:input={handle} /><Inner on:custom />',
      '4.2.19',
    );
    expect(found.signature.emits).toEqual([{ name: 'click' }, { name: 'custom' }]);
  });
});

describe('svelte slots and exposed members', () => {
  it('reads <slot> tags with their props, inside blocks too', async () => {
    const found = await exposed(
      '{#if ok}<slot {item} count={2} />{/if}<slot name="footer" total={1} />{#each xs as x}<slot name="row" {x} />{/each}',
      '4.2.19',
    );
    expect(found.signature.slots).toEqual([
      { name: 'default', props: [{ name: 'count' }, { name: 'item' }] },
      { name: 'footer', props: [{ name: 'total' }] },
      { name: 'row', props: [{ name: 'x' }] },
    ]);
  });

  it('reads snippet props rendered in the template as slots, not as props', async () => {
    const found = await exposed(
      [
        '<script lang="ts">',
        '  import type { Snippet } from "svelte";',
        '  let { title, children, header, footer }: { title: string; children: Snippet; header?: Snippet<[string]>; footer?: Snippet } = $props();',
        '</script>',
        '{@render header?.(title)}',
        '{@render children()}',
      ].join('\n'),
    );
    expect(found.signature).toEqual({
      props: [{ name: 'title', required: true, type: 'string' }],
      slots: [{ name: 'default' }, { name: 'footer' }, { name: 'header' }],
    });
  });

  it('reads untyped snippet props from the render tags', async () => {
    const found = await exposed(
      '<script>\n  let { children, row, title } = $props();\n</script>\n{@render children()}\n{@render row(title)}',
    );
    expect(found.signature).toEqual({
      props: [{ name: 'title' }],
      slots: [{ name: 'default' }, { name: 'row' }],
    });
  });

  it('exposes exported functions, consts and classes of the instance script only', async () => {
    const found = await exposed(
      '<script module>\n  export function shared() {}\n</script>\n<script>\n  export function open() {}\n  export const version = 2;\n  export class Box {}\n  function hidden() {}\n</script>',
    );
    expect(found.signature.exposed).toEqual(['Box', 'open', 'version']);
  });
});

describe('svelte exposure through modules', () => {
  it('follows barrel files and maps src/lib build output', async () => {
    const result = await scan(
      {
        'package.json':
          '{ "name": "ui", "exports": { ".": { "svelte": "./dist/index.js" } }, "dependencies": { "svelte": "5.0.0" } }',
        'src/lib/index.js': "export { default as Chip } from './Chip.svelte';",
        'src/lib/Chip.svelte': '<script>\n  let { label } = $props();\n</script>',
      },
      ['svelte', 'js-modules'],
    );
    expect(result.exposes.map((e) => [e.name, e.producedBy.split('@')[0], e.confidence])).toEqual([
      ['Chip', 'svelte', 'possible'],
    ]);
  });

  it('reports script lines as lines of the .svelte file', async () => {
    const found = await exposed(
      '<p>top</p>\n\n\n<script>\n  let a = 1;\n  let { b } = $props();\n</script>',
    );
    expect(found.location.line).toBe(6);
  });
});

describe('svelte problems', () => {
  it('reports a file the compiler rejects, and keeps reading the others', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'index.js':
        "export { default as Bad } from './Bad.svelte';\nexport { default as Good } from './Good.svelte';",
      'Bad.svelte': '<script>let = ;</script><div',
      'Good.svelte': '<script>\n  let { a } = $props();\n</script>',
    });
    expect(result.exposes.map((e) => e.name)).toContain('Good');
    expect(
      result.problems.some((p) => p.path === 'Bad.svelte' && /Syntax error at 1:/.test(p.message)),
    ).toBe(true);
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
  });

  it('reports a TypeScript error inside a script with the line of the .svelte file', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'index.js': "export { default as Bad } from './Bad.svelte';",
      'Bad.svelte': '<p>x</p>\n<script lang="ts">\n  const = ;\n</script>',
    });
    expect(result.problems.find((p) => p.path === 'Bad.svelte')?.message).toMatch(
      /Syntax error at 3:/,
    );
  });

  it('does not fail on an empty file or one with only styles', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'index.js':
        "export { default as A } from './A.svelte';\nexport { default as B } from './B.svelte';",
      'A.svelte': '',
      'B.svelte': '<style>p { color: red }</style>',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['A', 'B']);
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
  });
});

describe('svelte component uses', () => {
  it('reads props, bindings and spread of a use; events from on: only', async () => {
    const details = await used(
      '<Card title="t" {open} count={n} bind:value on:save={f} on:close {...rest} />',
    );
    expect(details).toEqual({
      props: ['count', 'open', 'title', 'value'],
      events: ['close', 'save'],
      slots: [],
      spreadsProps: true,
    });
  });

  it('reads Svelte 5 callback props as props', async () => {
    expect((await used('<Card onclose={f} onsave={g} />')).props).toEqual(['onclose', 'onsave']);
  });

  it('reads the slots a use fills: default content, named, fragments and snippets', async () => {
    expect(await used('<Card>text</Card>')).toMatchObject({ slots: ['default'] });
    expect(await used('<Card><b>x</b></Card>')).toMatchObject({ slots: ['default'] });
    expect(await used('<Card>   \n  </Card>')).toMatchObject({ slots: [] });
    expect(
      await used('<Card><p slot="a">1</p><svelte:fragment slot="b">2</svelte:fragment></Card>'),
    ).toMatchObject({
      slots: ['a', 'b'],
    });
    expect(await used('<Card>{#snippet header(x)}h{/snippet}</Card>')).toMatchObject({
      slots: ['header'],
    });
    expect(await used('<Card>{#snippet header(x)}h{/snippet}body</Card>')).toMatchObject({
      slots: ['default', 'header'],
    });
    expect(await used('<Card>{#snippet children()}c{/snippet}</Card>')).toMatchObject({
      slots: ['default'],
    });
    expect(await used('<Card>{#if ok}<p>x</p>{/if}</Card>')).toMatchObject({ slots: ['default'] });
  });

  it('reads let: directives as the slot props a use reads', async () => {
    const details = await used(
      '<Card let:row let:index><svelte:fragment slot="cell" let:value let:id>{value}</svelte:fragment><p slot="x" let:a>{a}</p></Card>',
    );
    expect(details).toMatchObject({
      slotProps: { default: ['index', 'row'], cell: ['id', 'value'], x: ['a'] },
    });
  });

  it('reads the members called through bind:this', async () => {
    const details = await used(
      '<Card bind:this={dialog} />',
      'let dialog;\nfunction go() { dialog.open(); dialog?.close(); other.skip(); }',
    );
    expect(details.exposedUsed).toEqual(['close', 'open']);
  });

  it('finds namespace members and dynamic components, and nested components', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'App.svelte': [
        '<script>',
        "import * as ui from 'lib/ui';",
        "import { Card, Item } from 'lib';",
        "import Other from 'lib/Other.svelte';",
        '</script>',
        '<ui.Badge n={1} />',
        '<svelte:component this={Other} a={1} />',
        '{#each xs as x}<Card><Item {x} /></Card>{/each}',
      ].join('\n'),
    });
    expect(result.consumes.map((c) => [c.reference.specifier, c.reference.name])).toEqual([
      ['lib', 'Card'],
      ['lib', 'Item'],
      ['lib/Other.svelte', 'default'],
      ['lib/ui', 'Badge'],
    ]);
  });

  it('ignores components of this repo, type-only imports, aliases and html elements', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'Local.svelte': '<p />',
      'App.svelte': [
        '<script lang="ts">',
        "import Local from './Local.svelte';",
        "import type { Card } from 'lib';",
        "import Lib from '$lib/Thing.svelte';",
        "import Self from 'ui';",
        '</script>',
        '<Local /><Card /><Lib /><Self /><div />',
      ].join('\n'),
    });
    expect(result.consumes).toEqual([]);
  });

  it('merges several uses under one contract with the line of each tag', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'App.svelte':
        "<script>\nimport { Card } from 'lib';\n</script>\n<Card a={1} />\n<div>\n  <Card b={2} />\n</div>",
    });
    expect(result.consumes[0]?.usages.map((u) => [u.location.line, u.snippet])).toEqual([
      [4, '<Card a={1} />'],
      [6, '<Card b={2} />'],
    ]);
  });

  it('keeps at most 500 uses of one component', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'App.svelte': `<script>\nimport { Card } from 'lib';\n</script>\n${'<Card />\n'.repeat(520)}`,
    });
    expect(result.consumes[0]?.usages).toHaveLength(500);
  });

  it('chooses the dialect of a use from the syntax it is written in', async () => {
    const legacy = await scan({
      'package.json': pkg('5.0.0'),
      'App.svelte': "<script>\nimport { Card } from 'lib';\n</script>\n<Card let:row>{row}</Card>",
    });
    expect(legacy.consumes[0]?.dialect).toBe('legacy');
    const runes = await scan({
      'package.json': pkg('4.2.19'),
      'App.svelte':
        "<script>\nimport { Card } from 'lib';\n</script>\n<Card>{#snippet header()}h{/snippet}</Card>",
    });
    expect(runes.consumes[0]?.dialect).toBe('runes');
  });
});

describe('svelte contracts through diff and impact', () => {
  const base = `<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  export let label: string;
  const dispatch = createEventDispatcher<{ save: number; close: null }>();
  export function focus() {}
  export function reset() {}
</script>
<slot />
<slot name="footer" />`;
  const head = `<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  export let label: string;
  export let tone: string;
  const dispatch = createEventDispatcher<{ close: null }>();
  export function reset() {}
</script>
<slot />`;

  it('breaks the call sites that use what the provider removed, and only those', async () => {
    const before = await exposed(base, '4.2.19');
    const after = await exposed(head, '4.2.19');
    const changes = diffSignature(before.signature, after.signature);
    const consumer = await scan({
      'package.json': pkg('4.2.19'),
      'Page.svelte': [
        '<script>',
        "  import { Card } from 'lib';",
        '  let card;',
        '  function go() { card.focus(); }',
        '</script>',
        '<Card bind:this={card} label="a" tone="x" on:save={f}><p slot="footer">f</p></Card>',
        '<Card label="b" tone="y" on:close={g}>text</Card>',
        '<Card label="c" />',
      ].join('\n'),
    });
    const stored = consumer.consumes[0];
    if (stored === undefined) throw new Error('no consumer');
    const entry: ReverseIndexConsumer = { ...stored, repo: 'shop', version: 1 };
    const report = assessImpact(
      [
        {
          contractId: 'repo:component:Thing',
          kind: 'component',
          name: 'Thing',
          change: 'changed',
          severity: 'breaking',
          changes,
        },
      ],
      () => [entry],
    );
    const lines = report.changes.flatMap((c) =>
      c.consumers.flatMap((k) =>
        k.usages.map((u) => `${u.line} ${u.verdict} ${u.reasons.join(' | ')}`),
      ),
    );
    expect(lines).toEqual([
      '6 breaks-now calls focus through a ref, which the component no longer exposes | fills slot footer, which was removed | listens to save, which is no longer emitted',
      '8 breaks-now does not pass prop tone, which is now required',
    ]);
  });
});

describe('svelte edge cases', () => {
  it('reads other runes and legacy markers as the syntax of the file', async () => {
    expect((await exposed('<script>\n  let n = $state(0);\n</script>', '4.2.19')).dialect).toBe(
      'runes',
    );
    expect(
      (await exposed('<script>\n  let a = 1;\n  $: b = a * 2;\n</script>', '5.57.2')).dialect,
    ).toBe('legacy');
    expect(
      (
        await exposed(
          '<script>\n  import { createEventDispatcher } from "svelte";\n  const d = createEventDispatcher();\n</script>',
          '5.57.2',
        )
      ).dialect,
    ).toBe('legacy');
    expect(
      (await exposed('<script>\n  let { a } = $props();\n</script>\n<slot />', '4.2.19')).dialect,
    ).toBe('runes');
  });

  it('tells a let from a const when reading export lists', async () => {
    const found = await exposed(
      '<script>\n  let l = 1;\n  const k = 2;\n  export { l as lp, k as kc };\n  export { foo } from "./other";\n</script>',
      '4.2.19',
    );
    expect(found.signature.props).toEqual([{ name: 'lp', required: true }]);
    expect(found.signature.exposed).toEqual(['kc']);
  });

  it('says the props are incomplete for a destructured export let', async () => {
    const found = await exposed('<script>\n  export let { a, b } = source;\n</script>', '4.2.19');
    expect(found.signature.acceptsMoreProps).toBe(true);
  });

  it('reads a renamed $props field under its prop name, and a default overrides the type', async () => {
    const found = await exposed(
      '<script lang="ts">\n  let { label: text = "x", size }: { label: string; size: number } = $props();\n</script>',
    );
    expect(found.signature.props).toEqual([
      { name: 'label', required: false, type: 'string', default: '"x"' },
      { name: 'size', required: true, type: 'number' },
    ]);
  });

  it('reads types from a module script', async () => {
    const found = await exposed(
      '<script module lang="ts">\n  export interface Props { a: string }\n</script>\n<script lang="ts">\n  let { a }: Props = $props();\n</script>',
    );
    expect(found.signature).toEqual({ props: [{ name: 'a', required: true, type: 'string' }] });
  });

  it('reads slots from untyped renders, optional or not, and not from local snippets', async () => {
    const found = await exposed(
      '{@render children()}\n{@render icon?.()}\n{#snippet local()}x{/snippet}\n{@render local()}',
    );
    expect(found.signature.slots).toEqual([{ name: 'default' }]);
    const optional = await exposed('{@render children?.()}');
    expect(optional.signature.slots).toEqual([{ name: 'default' }]);
  });

  it('keeps slot props to named attributes, and finds slots and events inside snippets', async () => {
    const found = await exposed(
      '<slot name="s" {...rest} on:x={h} a={1} />{#snippet inner()}<button on:click>x</button>{/snippet}',
      '4.2.19',
    );
    expect(found.signature.slots).toEqual([{ name: 's', props: [{ name: 'a' }] }]);
    expect(found.signature.emits).toEqual([{ name: 'click' }]);
  });
});

describe('svelte edge cases in uses', () => {
  it('reads an expression or text inside a block as default content', async () => {
    expect(await used('<Card>{value}</Card>')).toMatchObject({ slots: ['default'] });
    expect(await used('<Card>{#if ok}words{/if}</Card>')).toMatchObject({ slots: ['default'] });
    expect(await used('<Card>{#if ok}{:else}   {/if}</Card>')).toMatchObject({ slots: [] });
  });

  it('does not take a directive named slot for the slot attribute', async () => {
    expect(await used('<Card><p class:slot={x}>y</p></Card>')).toMatchObject({
      slots: ['default'],
    });
    expect(await used('<Card><p bind:slot={x}>y</p></Card>')).toMatchObject({
      slots: ['default'],
    });
  });

  it('ignores html elements named like an import, and members of named imports', async () => {
    const result = await scan({
      'package.json': pkg('5.0.0'),
      'App.svelte':
        "<script>\nimport { button, Card } from 'lib';\n</script>\n<button /><Card.Item />",
    });
    expect(result.consumes).toEqual([]);
  });
});
