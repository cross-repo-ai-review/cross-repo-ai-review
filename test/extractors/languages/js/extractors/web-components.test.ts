import { describe, expect, it } from 'vitest';
import { diffSignature } from '../../../../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../../../../src/brain/documents.js';
import { assessImpact } from '../../../../../src/brain/impact.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';
import {
  parseHtmlTemplate,
  PLACEHOLDER,
} from '../../../../../src/extractors/languages/js/parse/html-template.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['web-components']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

function pkg(dep = '"lit": "^3.1.0"'): string {
  return `{ "name": "ui", "main": "index.ts", "dependencies": { ${dep}, "lib": "1.0.0" } }`;
}

/** The class `Thing`, exported from the package entry. */
async function exposed(source: string, dep?: string, file = 'thing.ts') {
  const result = await scan({
    'package.json': pkg(dep),
    'index.ts': `export { Thing } from './${file.replace(/\.[tj]sx?$/, '')}';`,
    [file]: source,
  });
  const found = result.exposes.find((e) => e.name === 'Thing');
  if (found === undefined) throw new Error(`not exposed: ${JSON.stringify(result.problems)}`);
  return {
    ...found,
    signature: found.signature as Record<string, unknown>,
    problems: result.problems,
  };
}

const lit = (members: string, head = "@customElement('x-thing')") =>
  `import { LitElement, html } from 'lit';\nimport { customElement, property } from 'lit/decorators.js';\n${head}\nexport class Thing extends LitElement {\n${members}\n}\n`;

describe('web component dialects', () => {
  it('reads Lit, Stencil and plain elements with the dialect their syntax says', async () => {
    expect((await exposed(lit('@property() a = 1;'))).dialect).toBe('lit');
    const stencil = await exposed(
      "@Component({ tag: 'x-thing' })\nexport class Thing {\n@Prop() a = 1;\n}\n",
      '"@stencil/core": "^4.0.0"',
    );
    expect(stencil.dialect).toBe('stencil');
    const plain = await exposed(
      "export class Thing extends HTMLElement {}\ncustomElements.define('x-thing', Thing);",
    );
    expect(plain.dialect).toBe('custom-elements');
  });

  it('reports an untested major and reads it as possible', async () => {
    const found = await exposed(lit('@property() a = 1;'), '"lit": "^4.0.0"');
    expect([found.dialect, found.confidence]).toEqual(['lit', 'possible']);
    expect(found.problems).toContainEqual({ path: '.', message: 'lit 4: untested version' });
  });
});

describe('web component contracts', () => {
  it('reads the tag from the three places it can be registered', async () => {
    expect((await exposed(lit(''))).signature.selector).toBe('x-thing');
    const stencil = await exposed(
      "@Component({ tag: 'y-thing' })\nexport class Thing {}\n",
      '"@stencil/core": "^4.0.0"',
    );
    expect(stencil.signature.selector).toBe('y-thing');
    const defined = await exposed(
      "export class Thing extends HTMLElement {}\ncustomElements.define('z-thing', Thing);",
    );
    expect(defined.signature.selector).toBe('z-thing');
  });

  it('exposes only classes registered as custom elements', async () => {
    const result = await scan({
      'package.json': pkg(),
      'index.ts': "export { Plain } from './plain';",
      'plain.ts':
        'export class Plain {}\ncustomElements.define("x-other", class extends HTMLElement {});',
    });
    expect(result.exposes).toEqual([]);
  });

  it('reads Lit properties: decorators with attribute names, static properties, observedAttributes', async () => {
    const found = await exposed(
      lit(
        "@property({ attribute: 'data-x' }) x = 1;\n@property({ type: Number }) n: number;\nstatic properties = { s: { type: String }, t: { attribute: 'tt' } };\nstatic get observedAttributes() { return ['o1', 'o2']; }",
      ),
    );
    expect(found.signature.props).toEqual([
      { name: 'data-x', required: false, default: '1' },
      { name: 'n', required: false, type: 'number' },
      { name: 'o1', required: false },
      { name: 'o2', required: false },
      { name: 's', required: false, type: 'String' },
      { name: 'tt', required: false },
    ]);
  });

  it('reads static get properties() like the static field', async () => {
    const found = await exposed(lit('static get properties() { return { a: { type: String } }; }'));
    expect(found.signature.props).toEqual([{ name: 'a', required: false, type: 'String' }]);
  });

  it('reads Stencil props, events, methods and slots', async () => {
    const found = await exposed(
      [
        "import { Component, Prop, Event, EventEmitter, Method, h } from '@stencil/core';",
        "@Component({ tag: 'x-thing' })",
        'export class Thing {',
        "  @Prop({ attribute: 'the-title' }) heading: string = 'x';",
        '  @Event() changed: EventEmitter<number>;',
        "  @Event({ eventName: 'done' }) finished: EventEmitter<void>;",
        '  @Method() async open() {}',
        '  render() { return <div><slot name="a" /><slot /></div>; }',
        '}',
      ].join('\n'),
      '"@stencil/core": "^4.0.0"',
      'thing.tsx',
    );
    expect(found.signature).toEqual({
      props: [{ name: 'the-title', required: false, type: 'string', default: "'x'" }],
      emits: [{ name: 'changed', payload: 'number' }, { name: 'done' }],
      slots: [{ name: 'a' }, { name: 'default' }],
      exposed: ['open'],
      selector: 'x-thing',
    });
  });

  it('reads dispatched events: CustomEvent with payload type and plain Event, and not other calls', async () => {
    const found = await exposed(
      lit(
        "go() {\nthis.dispatchEvent(new CustomEvent<string>('a'));\nthis.dispatchEvent(new Event('b'));\nother(new Event('c'));\nthis.x(new CustomEvent('d'));\n}",
      ),
    );
    expect(found.signature.emits).toEqual([{ name: 'a', payload: 'string' }, { name: 'b' }]);
  });

  it('reads <slot> in template strings: named, default and several in one string', async () => {
    const found = await exposed(
      lit(
        'render() { return html`<slot name="x"></slot><p><slot></slot></p><slot name=\'y\'/>`; }',
      ),
    );
    expect(found.signature.slots).toEqual([{ name: 'default' }, { name: 'x' }, { name: 'y' }]);
  });

  it('says inherited properties are unknown for a base class it cannot read, not for the usual ones', async () => {
    const unknown = await exposed(
      "import { Base } from './base';\n@customElement('x-thing')\nexport class Thing extends Base {}\n",
    );
    expect(unknown.signature.acceptsMoreProps).toBe(true);
    const mixin = await exposed(
      "@customElement('x-thing')\nexport class Thing extends Mixin(LitElement) {}\n",
    );
    expect(mixin.signature.acceptsMoreProps).toBe(true);
    expect((await exposed(lit(''))).signature.acceptsMoreProps).toBeUndefined();
  });
});

describe('html template reader', () => {
  it('reads tags, attribute kinds, nesting, text and lines', () => {
    const tree = parseHtmlTemplate(
      `<x-a title="t" .prop=${PLACEHOLDER} ?on=${PLACEHOLDER} @evt=${PLACEHOLDER} bare unq=v>\n  <b slot="s">x</b>\n  hello\n</x-a>`,
    );
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({
      tag: 'x-a',
      line: 1,
      hasText: true,
      attrs: [
        { kind: 'attr', name: 'title', value: 't' },
        { kind: 'prop', name: 'prop', value: PLACEHOLDER },
        { kind: 'bool', name: 'on', value: PLACEHOLDER },
        { kind: 'event', name: 'evt', value: PLACEHOLDER },
        { kind: 'attr', name: 'bare' },
        { kind: 'attr', name: 'unq', value: 'v' },
      ],
    });
    expect(tree[0]?.children[0]).toMatchObject({ tag: 'b', line: 2, hasText: true });
  });

  it('skips comments, closes void and self-closed tags, and survives unclosed markup', () => {
    const tree = parseHtmlTemplate('<!-- <x-no> --><x-a><br><input><x-b/>after</x-a><x-c><x-d>');
    expect(tree.map((e) => e.tag)).toEqual(['x-a', 'x-c']);
    expect(tree[0]?.children.map((e) => e.tag)).toEqual(['br', 'input', 'x-b']);
    expect(tree[0]?.hasText).toBe(true);
    expect(tree[1]?.children.map((e) => e.tag)).toEqual(['x-d']);
    expect(parseHtmlTemplate('<x-a [x=')).toHaveLength(1);
    expect(parseHtmlTemplate('')).toEqual([]);
  });
});

/** The usage of the tag `shared-card` in a Lit template or JSX. */
async function used(body: string, file = 'page.ts') {
  const result = await scan({
    'package.json': pkg(),
    [file]: `import { SharedCard } from 'lib';\n${body}`,
  });
  const found = result.consumes.find((c) => c.reference.specifier === 'selector:shared-card');
  if (found === undefined) throw new Error(`not consumed: ${JSON.stringify(result.problems)}`);
  expect(found.usages).toHaveLength(1);
  return found.usages[0];
}

describe('web component uses', () => {
  it('reads a Lit template use: attributes, property and boolean bindings, listeners, slots', async () => {
    const usage = await used(
      'const t = html`\n<shared-card title="t" .items=${a} ?open=${b} @selected=${c} class="k" id="i">\n<h1 slot="header">x</h1>text</shared-card>`;',
    );
    expect(usage?.location.line).toBe(3);
    expect(usage?.details).toEqual({
      props: ['items', 'open', 'title'],
      events: ['selected'],
      slots: ['default', 'header'],
    });
  });

  it('reads a use in JSX: attributes, onEvent props and slots', async () => {
    const usage = await used(
      'export const P = () => <shared-card title="x" count={3} onItemPicked={f} key="k"><b slot="top">t</b>text</shared-card>;',
      'page.tsx',
    );
    expect(usage?.details).toEqual({
      props: ['count', 'title'],
      events: ['itemPicked'],
      slots: ['default', 'top'],
    });
  });

  it('reads a self-closing JSX use and one with an expression child', async () => {
    expect(
      (await used('export const P = () => <shared-card a="1" />;', 'page.tsx'))?.details,
    ).toMatchObject({
      props: ['a'],
      slots: [],
    });
    expect(
      (await used('export const P = () => <shared-card>{x}</shared-card>;', 'page.tsx'))?.details,
    ).toMatchObject({ slots: ['default'] });
  });

  it('finds the nested use inside an element and inside a nested template', async () => {
    const result = await scan({
      'package.json': pkg(),
      'page.ts':
        "import { SharedCard } from 'lib';\nconst t = html`<div><shared-card a=${1}></shared-card>${cond ? html`<shared-card b=${2}></shared-card>` : ''}</div>`;",
    });
    expect(result.consumes[0]?.usages.map((u) => u.details)).toHaveLength(2);
  });

  it('reports each custom tag once per package, with every use under it', async () => {
    const result = await scan({
      'package.json': pkg(),
      'page.ts':
        'const t = html`<x-card></x-card><card></card><x-card></x-card><my-list-item></my-list-item><div></div>`;',
    });
    expect(
      result.consumes.map((c) => [c.reference.specifier, c.usages.length, c.confidence]),
    ).toEqual([
      ['selector:my-list-item', 1, 'high'],
      ['selector:x-card', 2, 'high'],
    ]);
  });

  it('does not report tags the package registers itself', async () => {
    const result = await scan({
      'package.json': pkg(),
      'own.ts':
        "@customElement('own-a')\nexport class A extends LitElement {}\nexport class B extends HTMLElement {}\ncustomElements.define('own-b', B);\nexport class C extends HTMLElement {}\nC.define('own-c');\n",
      'page.ts':
        'const t = html`<own-a></own-a><own-b></own-b><own-c></own-c><other-d></other-d>`;',
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['selector:other-d']);
  });

  it('keeps at most 500 uses of one element', async () => {
    const result = await scan({
      'package.json': pkg(),
      'page.ts': `import { SharedCard } from 'lib';\nconst t = html\`${'<shared-card></shared-card>\n'.repeat(520)}\`;`,
    });
    expect(result.consumes[0]?.usages).toHaveLength(500);
  });
});

describe('web component contracts through diff and impact', () => {
  const base = lit(
    "@property() label = '';\ngo() { this.dispatchEvent(new CustomEvent('save')); }\nrender() { return html`<slot></slot><slot name=\"footer\"></slot>`; }",
  );
  const head = lit(
    "@property() label = '';\n@property() tone = '';\nrender() { return html`<slot></slot>`; }",
  );

  it('breaks the uses of what the provider removed', async () => {
    const before = await exposed(base);
    const after = await exposed(head);
    const changes = diffSignature(before.signature, after.signature);
    const consumer = await scan({
      'package.json': pkg(),
      'page.ts':
        'import { SharedCard } from \'lib\';\nconst t = html`\n<shared-card label="a" @save=${f}><b slot="footer">f</b></shared-card>\n<shared-card label="b">text</shared-card>`;',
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
      '3 breaks-now fills slot footer, which was removed | listens to save, which is no longer emitted',
    ]);
  });
});

describe('web component edge cases', () => {
  async function exposedNames(files: Record<string, string>, dep?: string) {
    const result = await scan({ 'package.json': pkg(dep), ...files });
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
    return result.exposes.map((e) => e.name);
  }

  it('takes a tag only from the right decorator and the right define call', async () => {
    expect(
      await exposedNames({
        'index.ts': "export { A, B, C } from './x';",
        'x.ts': [
          "@deprecated('x-a')\nexport class A extends HTMLElement {}",
          'export class B extends HTMLElement {}',
          'export class C extends HTMLElement {}',
          "customElements.define('x-b', C);",
          "customElements.attach('x-other', B);",
        ].join('\n'),
      }),
    ).toEqual(['C']);
  });

  it('reads static properties only when static, and only dispatched custom events', async () => {
    const found = await exposed(
      lit(
        "properties = { notStatic: { type: String } };\ngo() { this.dispatchEvent(new KeyboardEvent('keydown')); this.dispatchEvent(new CustomEvent('ok')); }",
      ),
    );
    expect(found.signature.props).toEqual([]);
    expect(found.signature.emits).toEqual([{ name: 'ok' }]);
  });

  it('reads a LitElement subclass as Lit even when the package declares Stencil', async () => {
    const found = await exposed(
      "export class Thing extends LitElement {}\ncustomElements.define('x-thing', Thing);",
      '"@stencil/core": "^4.0.0"',
    );
    expect(found.dialect).toBe('lit');
  });

  it('does not fail on exports that are not classes', async () => {
    expect(
      await exposedNames({
        'index.ts': "export { helper, Thing } from './x';",
        'x.ts': `export function helper() {}\n${lit('')}`,
      }),
    ).toEqual(['Thing']);
  });

  it('reads an element used with a dynamic slot name, whitespace-only bodies and only html templates', async () => {
    const result = await scan({
      'package.json': pkg(),
      'page.tsx': [
        "import { SharedCard, helper } from 'lib';",
        'const a = html`<shared-card><b slot=${name}>x</b></shared-card>`;',
        'const b = css`<shared-card></shared-card>`;',
        'export const P = () => <x-helper>\n  </x-helper>;',
      ].join('\n'),
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual([
      'selector:shared-card',
      'selector:x-helper',
    ]);
    expect(result.consumes[0]?.usages).toHaveLength(1);
    expect(result.consumes[0]?.usages[0]?.details).toMatchObject({ slots: ['default'] });
    expect(result.consumes[1]?.usages[0]?.details).toMatchObject({ slots: [] });
    const jsx = await scan({
      'package.json': pkg(),
      'page.tsx':
        "import { SharedCard } from 'lib';\nexport const P = () => <shared-card>\n  </shared-card>;",
    });
    expect(jsx.consumes[0]?.usages[0]?.details).toMatchObject({ slots: [] });
  });

  it('finds a tag registered in another file, by define() or by a static define helper', async () => {
    const result = await scan({
      'package.json': pkg(),
      'index.ts': "export { A } from './a.component';\nexport { B } from './b.component';",
      'a.component.ts': 'export class A extends HTMLElement {}',
      'a.ts': "import { A } from './a.component';\ncustomElements.define('x-a', A);",
      'b.component.ts': 'export class B extends HTMLElement {}',
      'b.ts': "import { B } from './b.component';\nB.define('x-b');",
    });
    expect(
      result.exposes.map((e) => [e.name, (e.signature as { selector: string }).selector]),
    ).toEqual([
      ['A', 'x-a'],
      ['B', 'x-b'],
    ]);
  });

  it('exposes every Stencil component of the package, exported or not, and not other classes', async () => {
    const result = await scan({
      'package.json': pkg('"@stencil/core": "^4.0.0"'),
      'index.ts': 'export {};',
      'a.tsx':
        "@Component({ tag: 'x-a' })\nexport class A {}\n@Component({ tag: 'x-b' })\nclass B {}\nexport class Plain {}\n",
      'b.tsx': "@Component({ tag: 'x-c' })\nexport default class C {}\n",
    });
    expect(result.exposes.map((e) => [e.name, e.confidence, e.exposedVia])).toEqual([
      ['A', 'possible', 'package:ui'],
      ['B', 'possible', 'package:ui'],
      ['C', 'possible', 'package:ui'],
    ]);
  });

  it('exposes unexported classes only for Stencil packages and only Stencil components', async () => {
    const stencilPkg = await scan({
      'package.json': pkg('"@stencil/core": "^4.0.0"'),
      'a.tsx':
        "@customElement('x-lit')\nclass L extends LitElement {}\n@Component({ tag: 'x-d' })\nexport default class {}\n",
    });
    expect(stencilPkg.runs.every((r) => r.status === 'ok')).toBe(true);
    expect(stencilPkg.exposes).toEqual([]);
    const litPkg = await scan({
      'package.json': pkg(),
      'a.tsx': "@Component({ tag: 'x-s' })\nclass S {}\n",
    });
    expect(litPkg.exposes).toEqual([]);
  });

  it('names where an unnamed Stencil package exposes its components from', async () => {
    const result = await scan({
      'package.json': '{ "dependencies": { "@stencil/core": "^4.0.0" } }',
      'a.tsx': "@Component({ tag: 'x-s' })\nclass S {}\n",
    });
    expect(result.exposes.map((e) => e.exposedVia)).toEqual(['stencil:x-s']);
  });
});
