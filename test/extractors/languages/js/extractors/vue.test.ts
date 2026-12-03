import { describe, expect, it } from 'vitest';
import { diffSignature } from '../../../../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../../../../src/brain/documents.js';
import { assessImpact } from '../../../../../src/brain/impact.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>, extractors = ['vue']) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(extractors),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

function pkg(vue: string, extra = ''): string {
  return `{ "name": "ui", "main": "index.js", "dependencies": { "vue": "${vue}", "lib": "1.0.0"${extra} } }`;
}

/** One exposed component from a `.vue` source, with the package re-exporting it by name. */
async function exposed(source: string, version = '3.5.0') {
  const result = await scan({
    'package.json': pkg(version),
    'index.js': "export { default as Thing } from './Thing.vue';",
    'Thing.vue': source,
  });
  const found = result.exposes.find((e) => e.name === 'Thing');
  if (found === undefined) throw new Error(`not exposed: ${JSON.stringify(result.problems)}`);
  return { ...found, signature: found.signature as Record<string, unknown> };
}

/** The usage details of one component used from another package in `App.vue`. */
async function used(template: string, script = '', version = '3.5.0') {
  const result = await scan({
    'package.json': pkg(version),
    'App.vue': `<script setup>\nimport { Card } from 'lib';\n${script}\n</script>\n<template>\n${template}\n</template>\n`,
  });
  const found = result.consumes.find((c) => c.reference.name === 'Card');
  if (found === undefined) throw new Error(`not consumed: ${JSON.stringify(result.problems)}`);
  expect(found.usages).toHaveLength(1);
  return found.usages[0]?.details as Record<string, unknown>;
}

describe('vue dialects', () => {
  it.each([
    ['2.6.14', 'vue2', 'high'],
    ['2.7.16', 'vue2-7', 'high'],
    ['3.5.0', 'vue3', 'high'],
    ['4.0.0', 'vue3', 'possible'],
  ])('reads Vue %s with the %s dialect', async (version, dialect, confidence) => {
    const found = await exposed('<script>\nexport default { props: ["a"] };\n</script>', version);
    expect([found.dialect, found.confidence]).toEqual([dialect, confidence]);
  });

  it('reports an untested major for coverage', async () => {
    const result = await scan({
      'package.json': pkg('4.0.0'),
      'index.js': "export { default as Thing } from './Thing.vue';",
      'Thing.vue': '<script setup>\n</script>',
    });
    expect(result.problems).toContainEqual({ path: '.', message: 'vue 4: untested version' });
  });

  it('syntax wins over the version: defineModel is Vue 3 whatever the package declares', async () => {
    const found = await exposed(
      '<script setup lang="ts">\nconst m = defineModel<string>();\n</script>',
      '2.7.16',
    );
    expect(found.dialect).toBe('vue3');
  });

  it('reads Vue.extend and filters as Vue 2, in the 2.x family the package declares', async () => {
    const source =
      "<script>\nimport Vue from 'vue';\nexport default Vue.extend({ props: ['a'] });\n</script>";
    expect((await exposed(source, '2.6.14')).dialect).toBe('vue2');
    expect((await exposed(source, '2.7.16')).dialect).toBe('vue2-7');
    expect((await exposed(source, '3.5.0')).dialect).toBe('vue2');
  });

  it('reads <script setup> under a 2.6 declaration as 2.7', async () => {
    const found = await exposed('<script setup>\ndefineProps(["a"]);\n</script>', '2.6.14');
    expect(found.dialect).toBe('vue2-7');
  });

  it('takes the dialect from Nuxt when the package declares no vue', async () => {
    const nuxt = (version: string) =>
      scan({
        'package.json': `{ "name": "ui", "main": "index.js", "dependencies": { "nuxt": "${version}" } }`,
        'index.js': "export { default as Thing } from './Thing.vue';",
        'Thing.vue': '<script setup>\ndefineProps(["a"]);\n</script>',
      });
    expect((await nuxt('^3.13.0')).exposes[0]?.dialect).toBe('vue3');
    expect((await nuxt('4.0.1')).exposes[0]?.dialect).toBe('vue3');
    expect((await nuxt('2.17.0')).exposes[0]?.dialect).toBe('vue2-7');
  });

  it('reads with Vue 3 when nothing says otherwise, as possible', async () => {
    const result = await scan({
      'package.json': '{ "name": "ui", "main": "Thing.vue", "dependencies": { "vue": "latest" } }',
      'Thing.vue': '<script>\nexport default { props: ["a"] };\n</script>',
    });
    expect(result.exposes[0]).toMatchObject({ dialect: 'vue3', confidence: 'possible' });
  });
});

describe('vue props', () => {
  it('reads a type-only defineProps with defaults from withDefaults', async () => {
    const found = await exposed(
      [
        '<script setup lang="ts">',
        'interface Props { label: string; size?: "sm" | "lg"; count?: number }',
        'withDefaults(defineProps<Props>(), { size: "sm" });',
        '</script>',
      ].join('\n'),
    );
    expect(found.signature.props).toEqual([
      { name: 'count', required: false, type: 'number' },
      { name: 'label', required: true, type: 'string' },
      { name: 'size', required: false, type: '"sm" | "lg"', default: '"sm"' },
    ]);
  });

  it('reads defaults from a reactive props destructure', async () => {
    const found = await exposed(
      '<script setup lang="ts">\nconst { tone = "info" } = defineProps<{ tone?: string; id: number }>();\n</script>',
    );
    expect(found.signature.props).toEqual([
      { name: 'id', required: true, type: 'number' },
      { name: 'tone', required: false, type: 'string', default: '"info"' },
    ]);
  });

  it('reads runtime props: array, constructors, objects and PropType', async () => {
    const found = await exposed(
      [
        '<script lang="ts">',
        "import type { PropType } from 'vue';",
        'export default {',
        '  props: {',
        '    id: { type: Number, required: true },',
        '    tags: { type: Array as PropType<string[]>, default: () => [] },',
        '    mode: [String, Number],',
        '    flag: Boolean,',
        '    off: { type: Boolean, required: false },',
        '  },',
        '};',
        '</script>',
      ].join('\n'),
    );
    expect(found.signature.props).toEqual([
      { name: 'flag', required: false, type: 'Boolean' },
      { name: 'id', required: true, type: 'Number' },
      { name: 'mode', required: false, type: 'String | Number' },
      { name: 'off', required: false, type: 'Boolean' },
      { name: 'tags', required: false, type: 'string[]', default: '() => []' },
    ]);
  });

  it('reads props of defineComponent in a plain module', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'index.js': "export { Box } from './box.js';",
      'box.js':
        "import { defineComponent } from 'vue';\nexport const Box = defineComponent({ props: { w: { type: Number, required: true } }, emits: ['grow'] });\n",
    });
    expect(result.exposes[0]).toMatchObject({
      kind: 'component',
      name: 'Box',
      signature: {
        props: [{ name: 'w', required: true, type: 'Number' }],
        emits: [{ name: 'grow' }],
      },
    });
  });

  it('says the props cannot be listed when their type or options are not in the file', async () => {
    const typed = await exposed(
      '<script setup lang="ts">\nimport type { Props } from \'./props\';\ndefineProps<Props>();\n</script>',
    );
    expect(typed.signature.acceptsMoreProps).toBe(true);
    const mixed = await exposed(
      "<script>\nimport base from './base';\nexport default { mixins: [base], props: ['a'] };\n</script>",
    );
    expect(mixed.signature.acceptsMoreProps).toBe(true);
    const spread = await exposed(
      "<script>\nimport shared from './shared';\nexport default { props: { ...shared, a: String } };\n</script>",
    );
    expect(spread.signature.acceptsMoreProps).toBe(true);
    const plain = await exposed(
      "<script>\nexport default { mixins: [], props: ['a'] };\n</script>",
    );
    expect(plain.signature.acceptsMoreProps).toBeUndefined();
  });

  it('adds the model prop and its update event for defineModel', async () => {
    const found = await exposed(
      [
        '<script setup lang="ts">',
        'const value = defineModel<string>({ required: true });',
        "const open = defineModel<boolean>('open');",
        '</script>',
      ].join('\n'),
    );
    expect(found.signature.props).toEqual([
      { name: 'modelValue', required: true, type: 'string' },
      { name: 'open', required: false, type: 'boolean' },
    ]);
    expect(found.signature.emits).toEqual([
      { name: 'update:modelValue', payload: 'string' },
      { name: 'update:open', payload: 'boolean' },
    ]);
  });
});

describe('vue events', () => {
  it('reads the call-signature, tuple and runtime forms of defineEmits', async () => {
    const call = await exposed(
      "<script setup lang=\"ts\">\ndefineEmits<{ (e: 'save', id: number, now: Date): void; (e: 'close'): void }>();\n</script>",
    );
    expect(call.signature.emits).toEqual([
      { name: 'close' },
      { name: 'save', payload: 'id: number, now: Date' },
    ]);
    const tuple = await exposed(
      '<script setup lang="ts">\ndefineEmits<{ change: [value: string]; reset: []; \'row-click\': [id: number] }>();\n</script>',
    );
    expect(tuple.signature.emits).toEqual([
      { name: 'change', payload: 'value: string' },
      { name: 'reset' },
      { name: 'row-click', payload: 'id: number' },
    ]);
    const runtime = await exposed("<script setup>\ndefineEmits(['a', 'b']);\n</script>");
    expect(runtime.signature.emits).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('follows an interface or alias in the same file', async () => {
    const found = await exposed(
      '<script setup lang="ts">\ninterface Events { (e: \'done\'): void }\ndefineEmits<Events>();\n</script>',
    );
    expect(found.signature.emits).toEqual([{ name: 'done' }]);
  });

  it('reads the emits option, and finds $emit calls in methods and template handlers', async () => {
    const found = await exposed(
      [
        '<script>',
        'export default {',
        '  emits: { opened: (v) => !!v },',
        "  methods: { go() { this.$emit('moved', 1); } },",
        '};',
        '</script>',
        '<template><button @click="$emit(\'clicked\')">x</button></template>',
      ].join('\n'),
    );
    expect(found.signature.emits).toEqual([
      { name: 'clicked' },
      { name: 'moved' },
      { name: 'opened' },
    ]);
  });
});

describe('vue slots and exposed members', () => {
  it('reads <slot> tags with their props and skips computed slot names', async () => {
    const found = await exposed(
      [
        '<template>',
        '  <div>',
        '    <slot :item-id="1" label="x" v-bind="rest" />',
        '    <slot name="footer" :total="2" />',
        '    <slot :name="dynamic" />',
        '  </div>',
        '</template>',
      ].join('\n'),
    );
    expect(found.signature.slots).toEqual([
      { name: 'default', props: [{ name: 'itemId' }, { name: 'label' }] },
      { name: 'footer', props: [{ name: 'total' }] },
    ]);
  });

  it('merges defineSlots types with the template, keeping the declared prop types', async () => {
    const found = await exposed(
      [
        '<script setup lang="ts">',
        'defineSlots<{ row(props: { item: string; index: number }): unknown; empty?: () => unknown; cell: (p: { v: 1 }) => unknown }>();',
        '</script>',
        '<template><slot name="row" :item="x" :extra="1" /></template>',
      ].join('\n'),
    );
    expect(found.signature.slots).toEqual([
      { name: 'cell', props: [{ name: 'v', type: '1' }] },
      { name: 'empty' },
      {
        name: 'row',
        props: [
          { name: 'extra' },
          { name: 'index', type: 'number' },
          { name: 'item', type: 'string' },
        ],
      },
    ]);
  });

  it('reads defineExpose and the expose option', async () => {
    const setup = await exposed(
      '<script setup>\nfunction open() {}\nconst close = () => {};\ndefineExpose({ open, close, size: 1, reset() {} });\n</script>',
    );
    expect(setup.signature.exposed).toEqual(['close', 'open', 'reset', 'size']);
    const options = await exposed("<script>\nexport default { expose: ['focus'] };\n</script>");
    expect(options.signature.exposed).toEqual(['focus']);
  });

  it('leaves out fields a component does not have', async () => {
    const found = await exposed('<script setup>\n</script>');
    expect(found.signature).toEqual({ props: [] });
  });
});

describe('vue global registration', () => {
  /** The component uses the package's templates make of `lib`, as `file:line` with the props passed. */
  async function uses(files: Record<string, string>) {
    const result = await scan({ 'package.json': pkg('3.5.0'), ...files });
    return result.consumes
      .filter((c) => c.kind === 'component')
      .flatMap((c) =>
        c.usages.map((u) => [
          `${c.reference.specifier}#${c.reference.name}`,
          `${u.location.path}:${u.location.line}`,
          (u.details as { props?: string[] }).props,
        ]),
      );
  }
  const main = (call: string) =>
    `import { createApp } from 'vue';\nimport Select from 'lib';\nimport App from './App.vue';\n${call}\n`;
  const tag = '<template><acme-select :options="[]" searchable /></template>';

  it('links a tag to the component the app registers, in another file and without an import', async () => {
    expect(
      await uses({
        'src/main.js': main("createApp(App).component('acme-select', Select).mount('#app');"),
        'src/App.vue': tag,
      }),
    ).toEqual([['lib#default', 'src/App.vue:1', ['options', 'searchable']]]);
  });

  it('reads Vue.component of Vue 2 and a registration made on an app variable', async () => {
    for (const call of [
      "Vue.component('acme-select', Select);",
      "const app = createApp(App);\napp.component('AcmeSelect', Select);",
    ])
      expect(await uses({ 'src/main.js': main(call), 'src/App.vue': tag }), call).toHaveLength(1);
  });

  it('finds the tag under any casing of the registered name', async () => {
    for (const template of ['<AcmeSelect />', '<acme-select />', '<acmeSelect />'])
      expect(
        await uses({
          'src/main.js': main("app.component('acme-select', Select);"),
          'src/App.vue': `<template>${template}</template>`,
        }),
        template,
      ).toHaveLength(1);
  });

  it('leaves a component the file imports or registers itself alone', async () => {
    const global = main("app.component('acme-select', Select);");
    // A relative import of the same name, and a components: entry, both hide the global one.
    expect(
      await uses({
        'src/main.js': global,
        'src/Local.vue': '<template><div /></template>',
        'src/App.vue':
          "<script setup>import AcmeSelect from './Local.vue';</script><template><AcmeSelect /></template>",
      }),
    ).toEqual([]);
    expect(
      await uses({
        'src/main.js': global,
        'src/Local.vue': '<template><div /></template>',
        'src/App.vue':
          "<script>import Mine from './Local.vue';\nexport default { components: { AcmeSelect: Mine } };</script><template><acme-select /></template>",
      }),
    ).toEqual([]);
  });

  it('ignores a registration of a component that is not from another package', async () => {
    expect(
      await uses({
        'src/main.js':
          "import { createApp } from 'vue';\nimport Mine from './Mine.vue';\ncreateApp({}).component('acme-select', Mine);\n",
        'src/Mine.vue': '<template><div /></template>',
        'src/App.vue': tag,
      }),
    ).toEqual([]);
  });

  it('does not link a tag nobody registered', async () => {
    expect(
      await uses({
        'src/main.js': main("app.component('other-thing', Select);"),
        'src/App.vue': tag,
      }),
    ).toEqual([]);
  });
});

describe('vue composables', () => {
  it('exposes use… functions with their return shape', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'index.js': "export { useToggle } from './toggle.js';",
      'toggle.js':
        "import { ref } from 'vue';\nexport function useToggle(initial = false) {\n  const on = ref(initial);\n  return { on, flip: () => (on.value = !on.value) };\n}\n",
    });
    expect(result.exposes[0]).toMatchObject({
      kind: 'function',
      name: 'useToggle',
      signature: { returns: { fields: ['flip', 'on'] } },
    });
  });
});

describe('vue exposure through modules', () => {
  it('follows barrel files to .vue components, and js-modules leaves them to vue', async () => {
    const result = await scan(
      {
        'package.json': pkg('3.5.0'),
        'index.js': "export * from './parts/index.js';",
        'parts/index.js': "export { default as Chip } from './Chip.vue';",
        'parts/Chip.vue': '<script setup>\ndefineProps(["label"]);\n</script>',
      },
      ['vue', 'js-modules'],
    );
    expect(result.exposes.map((e) => [e.kind, e.name, e.producedBy])).toEqual([
      ['component', 'Chip', expect.stringMatching(/^vue@/) as string],
    ]);
  });

  it('exposes a .vue file that is itself the package entry', async () => {
    const result = await scan({
      'package.json': '{ "name": "chip", "main": "Chip.vue", "dependencies": { "vue": "3.5.0" } }',
      'Chip.vue': '<script setup>\ndefineProps(["label"]);\n</script>',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['default']);
  });

  it('reports script lines as lines of the .vue file', async () => {
    const found = await exposed(
      '<template>\n  <p />\n</template>\n\n<script setup lang="ts">\n\n\nconst e = defineEmits<{ (x: "a"): void }>();\n</script>',
    );
    expect(found.location.line).toBe(8);
  });
});

describe('vue problems', () => {
  it('reports a component the Vue 3 parser rejects, and keeps reading the others', async () => {
    const result = await scan({
      'package.json': pkg('2.6.14'),
      'index.js':
        "export { default as Bad } from './Bad.vue';\nexport { default as Good } from './Good.vue';",
      'Bad.vue': '<template><div></template>\n<script>\nexport default { props: ["a"] }\n</script>',
      'Good.vue': '<script>\nexport default { props: ["b"] };\n</script>',
    });
    expect(result.exposes.map((e) => e.name)).toContain('Good');
    expect(
      result.problems.some((p) => p.path === 'Bad.vue' && /Syntax error/.test(p.message)),
    ).toBe(true);
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
  });

  it('reports a syntax error inside a script block with the line in the .vue file', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'index.js': "export { default as Bad } from './Bad.vue';",
      'Bad.vue': '<template><p /></template>\n<script setup lang="ts">\nconst = ;\n</script>',
    });
    expect(result.problems.find((p) => p.path === 'Bad.vue')?.message).toMatch(
      /Syntax error at 3:/,
    );
  });

  it('does not fail on an empty or template-less file', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'index.js':
        "export { default as A } from './A.vue';\nexport { default as B } from './B.vue';",
      'A.vue': '',
      'B.vue': '<style>p { color: red }</style>',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['A', 'B']);
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
  });
});

describe('vue component uses', () => {
  it('reads props, listeners and v-model of a Vue 3 use', async () => {
    const details = await used(
      '<Card title="t" :item-id="1" v-model="a" v-model:open="b" @save-item="f" @close="g" />',
    );
    expect(details).toEqual({
      props: ['itemId', 'modelValue', 'open', 'title'],
      events: ['close', 'save-item', 'saveItem', 'update:modelValue', 'update:open'],
      slots: [],
    });
  });

  it('reads v-model as value and input in Vue 2, and .sync as an update event', async () => {
    const details = await used(
      '<Card v-model="a" :size.sync="s" @scroll.native="x" />',
      '',
      '2.7.16',
    );
    expect(details).toEqual({
      props: ['size', 'value'],
      events: ['input', 'update:size'],
      slots: [],
    });
  });

  it('reads Vue 2 template syntax as Vue 2 whatever the declared version', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue':
        '<script setup>\nimport { Card } from \'lib\';\n</script>\n<template><Card v-model="a"><p slot="top">x</p></Card></template>',
    });
    const usage = result.consumes[0];
    expect(usage?.dialect).toBe('vue2-7');
    expect(usage?.usages[0]?.details).toMatchObject({ props: ['value'], slots: ['top'] });
  });

  it('marks spread props and listeners and computed prop names', async () => {
    const details = await used('<Card v-bind="all" v-on="handlers" :[key]="1" />');
    expect(details).toMatchObject({
      props: [],
      events: [],
      spreadsProps: true,
      spreadsEvents: true,
    });
  });

  it('lets a v-bind object carry listeners in Vue 3, where they are attributes, but not in Vue 2', async () => {
    expect(await used('<Card v-bind="all" />')).toMatchObject({
      spreadsProps: true,
      spreadsEvents: true,
    });
    const vue2 = await used('<Card v-bind="all" />', '', '2.7.16');
    expect(vue2).toMatchObject({ spreadsProps: true });
    expect(vue2).not.toHaveProperty('spreadsEvents');
    // A named binding is a prop and never a listener.
    expect(await used('<Card :title="t" />')).not.toHaveProperty('spreadsEvents');
  });

  it('ignores key, ref, class and style', async () => {
    const details = await used('<Card key="1" class="c" :style="s" :class="k" id="x" />');
    expect(details.props).toEqual(['id']);
  });

  it('reads the slots a use fills: named, default content, v-slot and Vue 2 forms', async () => {
    expect(
      await used(
        '<Card><template #header="{ title, level }">h</template><template #footer>f</template></Card>',
      ),
    ).toMatchObject({
      slots: ['footer', 'header'],
      slotProps: { header: ['level', 'title'] },
    });
    expect(await used('<Card>text</Card>')).toMatchObject({ slots: ['default'] });
    expect(await used('<Card><p>x</p></Card>')).toMatchObject({ slots: ['default'] });
    expect(await used('<Card v-slot="{ row }"><b>{{ row }}</b></Card>')).toMatchObject({
      slots: ['default'],
      slotProps: { default: ['row'] },
    });
    expect(
      await used('<Card><template slot="a" slot-scope="{ x }">1</template><i slot="b" /></Card>'),
    ).toMatchObject({ slots: ['a', 'b'], slotProps: { a: ['x'] } });
    expect(await used('<Card />')).toMatchObject({ slots: [] });
  });

  it('marks slots filled by a computed name', async () => {
    const details = await used('<Card><template v-slot:[name]>x</template></Card>');
    expect(details).toMatchObject({ slots: [], dynamicSlots: true });
  });

  it('reads the members called through a template ref', async () => {
    const script =
      "import { ref, useTemplateRef } from 'vue';\nconst card = ref(null);\nconst other = useTemplateRef('card');\nfunction go() { card.value?.open(); other.value.close(); card.value.$el.focus(); }";
    const details = await used('<Card ref="card" />', script);
    expect(details.exposedUsed).toEqual(['close', 'open']);
  });

  it('reads $refs access in the Options API', async () => {
    const result = await scan({
      'package.json': pkg('2.6.14'),
      'App.vue':
        "<script>\nimport { Card } from 'lib';\nexport default { components: { Card }, methods: { go() { this.$refs.box.reset(); this.$refs['box'].fill(); } } };\n</script>\n<template><Card ref=\"box\" /></template>",
    });
    expect(result.consumes[0]?.usages[0]?.details).toMatchObject({
      exposedUsed: ['fill', 'reset'],
    });
  });

  it('finds components by kebab-case, registered names, namespaces and async imports', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue': [
        '<script setup>',
        "import { DataGrid } from 'lib';",
        "import * as ui from 'lib/ui';",
        "import { defineAsyncComponent } from 'vue';",
        "const Remote = defineAsyncComponent(() => import('remote/Panel'));",
        '</script>',
        '<template>',
        '  <data-grid /><ui.Button /><Remote />',
        '</template>',
      ].join('\n'),
      'Old.vue': [
        '<script>',
        "import Widget from 'lib/Widget.vue';",
        "export default { components: { 'my-widget': Widget } };",
        '</script>',
        '<template><my-widget /></template>',
      ].join('\n'),
    });
    expect(result.consumes.map((c) => [c.reference.specifier, c.reference.name])).toEqual([
      ['lib', 'DataGrid'],
      ['lib/Widget.vue', 'default'],
      ['lib/ui', 'Button'],
      ['remote/Panel', 'default'],
    ]);
  });

  it('ignores components of this repo and built-in tags', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'Local.vue': '<template><p /></template>',
      'App.vue': [
        '<script setup>',
        "import Local from './Local.vue';",
        "import { Transition } from 'vue';",
        '</script>',
        '<template><Local /><Transition /><component :is="x" /></template>',
      ].join('\n'),
    });
    expect(result.consumes).toEqual([]);
  });

  it('merges several uses of one component under one contract, with the line of each tag', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue':
        '<script setup>\nimport { Card } from \'lib\';\n</script>\n<template>\n  <Card a="1" />\n  <div>\n    <Card b="2" />\n  </div>\n</template>',
    });
    expect(result.consumes[0]?.usages.map((u) => [u.location.line, u.snippet])).toEqual([
      [5, '<Card a="1" />'],
      [7, '<Card b="2" />'],
    ]);
  });
});

describe('vue composable uses', () => {
  it('reads fields taken from a composable in a script block and in a module', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue':
        "<script setup>\nimport { useCart } from 'lib';\nconst { items, add } = useCart();\n</script>",
      'store.ts':
        "import { useCart } from 'lib';\nconst cart = useCart();\nexport const n = cart.total;\n",
    });
    expect(result.consumes).toHaveLength(1);
    expect(result.consumes[0]).toMatchObject({
      kind: 'function',
      evidence: 'composable-call',
      reference: { specifier: 'lib', name: 'useCart' },
    });
    expect(result.consumes[0]?.usages.map((u) => [u.location.path, u.details])).toEqual([
      ['App.vue', { fieldsRead: ['add', 'items'] }],
      ['store.ts', { fieldsRead: ['total'] }],
    ]);
  });
});

describe('vue event renames through diff and impact', () => {
  it('breaks a listener, flags a v-bind object that may carry one, and leaves the rest', async () => {
    const source = (events: string) => `<script setup lang="ts">
defineProps<{ label: string }>();
const emit = defineEmits<{ ${events} }>();
</script>`;
    const before = await exposed(source("(e: 'select', v: string): void; (e: 'close'): void"));
    const after = await exposed(source("(e: 'selected', v: string): void; (e: 'close'): void"));
    const consumer = await scan({
      'package.json': pkg('3.5.0'),
      'Page.vue': [
        '<script setup lang="ts">',
        "import { Card } from 'lib';",
        '</script>',
        '<template>',
        '  <Card label="a" @select="f" />',
        '  <Card v-bind="forwarded" />',
        '  <Card label="b" @close="g" />',
        '  <Card label="c" />',
        '</template>',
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
          changes: diffSignature(before.signature, after.signature),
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
      '5 breaks-now listens to select, which is no longer emitted',
      '6 at-risk spreads listeners, which may include select, no longer emitted',
    ]);
  });
});

describe('vue contracts through diff and impact', () => {
  const provider = (source: string) => exposed(source);
  const base = `<script setup lang="ts">
defineProps<{ label: string }>();
const emit = defineEmits<{ (e: 'save', id: number): void; (e: 'close'): void }>();
defineSlots<{ default(): unknown; footer(): unknown }>();
defineExpose({ focus() {}, reset() {} });
</script>`;
  const head = `<script setup lang="ts">
defineProps<{ label: string; tone: string }>();
const emit = defineEmits<{ (e: 'close'): void }>();
defineSlots<{ default(): unknown }>();
defineExpose({ reset() {} });
</script>`;

  it('breaks the call sites that use what the provider removed, and only those', async () => {
    const before = await provider(base);
    const after = await provider(head);
    const changes = diffSignature(before.signature, after.signature);
    const consumer = await scan({
      'package.json': pkg('3.5.0'),
      'Page.vue': [
        '<script setup lang="ts">',
        "import { Card } from 'lib';",
        "import { ref } from 'vue';",
        'const card = ref(null);',
        'function go() { card.value.focus(); }',
        '</script>',
        '<template>',
        '  <Card ref="card" label="a" tone="x" @save="f"><template #footer>f</template></Card>',
        '  <Card label="b" tone="y" @close="g">text</Card>',
        '  <Card label="c" />',
        '</template>',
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
      '8 breaks-now calls focus through a ref, which the component no longer exposes | fills slot footer, which was removed | listens to save, which is no longer emitted',
      '10 breaks-now does not pass prop tone, which is now required',
    ]);
  });
});

describe('vue edge cases', () => {
  it('lists no props for an empty type, and unknown ones for a type from elsewhere', async () => {
    const found = await exposed('<script setup lang="ts">\ndefineProps<{}>();\n</script>');
    expect(found.signature).toEqual({ props: [] });
  });

  it('keeps a declared payload when the same event is also emitted without one', async () => {
    const found = await exposed(
      [
        '<script setup lang="ts">',
        "defineEmits<{ (e: 'save', id: number): void }>();",
        '</script>',
        '<template><button @click="$emit(\'save\')">x</button></template>',
      ].join('\n'),
    );
    expect(found.signature.emits).toEqual([{ name: 'save', payload: 'id: number' }]);
  });

  it('gives a computed slot name no props of its own, and camelizes plain slot attributes', async () => {
    const found = await exposed(
      '<template><slot :name="dynamic" :leak="1" /><slot plain-attr="x" /></template>',
    );
    expect(found.signature.slots).toEqual([{ name: 'default', props: [{ name: 'plainAttr' }] }]);
  });

  it('reads extends as unknown props, and filters as Vue 2 syntax', async () => {
    const extended = await exposed(
      "<script>\nimport Base from './base';\nexport default { extends: Base, props: ['a'] };\n</script>",
    );
    expect(extended.signature.acceptsMoreProps).toBe(true);
    const filtered = await exposed(
      '<script>\nexport default { props: ["a"], filters: { up: (v) => v } };\n</script>',
    );
    expect(filtered.dialect).toBe('vue2');
  });

  it('exposes only components and composables from the entry, not other exports', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'index.js': "export { helper, Box } from './mix.jsx';",
      'mix.jsx':
        'export function helper(a) { return a; }\nexport function Box() { return <div />; }\n',
    });
    expect(result.exposes).toEqual([]);
  });

  it('counts a block with only a src as empty', async () => {
    const found = await exposed('<script setup src="./setup.ts"></script>');
    expect(found.signature).toEqual({ props: [] });
  });
});

describe('vue edge cases in uses', () => {
  it('treats a computed listener name as spread listeners', async () => {
    expect(await used('<Card @[evt]="go" />')).toMatchObject({ events: [], spreadsEvents: true });
  });

  it('does not report the default slot for content inside a named v-slot tag', async () => {
    expect(await used('<Card #header="{ a, ...rest }">x</Card>')).toMatchObject({
      slots: ['header'],
      slotProps: { header: ['a'] },
    });
  });

  it('reads a whitespace-only body as no content', async () => {
    expect(await used('<Card>\n   \n</Card>')).toMatchObject({ slots: [] });
  });

  it('keeps refs apart: optional chains count, other refs do not', async () => {
    const script =
      "import { ref, useTemplateRef } from 'vue';\nconst card = ref(null);\nconst other = useTemplateRef('other');\nfunction go() { card?.value.open(); other.value.close(); }";
    expect((await used('<Card ref="card" />', script)).exposedUsed).toEqual(['open']);
  });

  it('only reads members of namespace imports as components', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue':
        "<script setup>\nimport { Card } from 'lib';\n</script>\n<template><Card.Item /></template>",
    });
    expect(result.consumes).toEqual([]);
  });

  it('ignores type-only imports and the package own name', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue':
        "<script setup lang=\"ts\">\nimport type { Card } from 'lib';\nimport { Self } from 'ui';\n</script>\n<template><Card /><Self /></template>",
    });
    expect(result.consumes).toEqual([]);
  });

  it('names the member an async import takes from its module', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue': [
        '<script setup>',
        "import { defineAsyncComponent } from 'vue';",
        "const Panel = defineAsyncComponent(() => import('remote/ui').then((m) => m.Panel));",
        '</script>',
        '<template><Panel /></template>',
      ].join('\n'),
    });
    expect(result.consumes.map((c) => [c.reference.specifier, c.reference.name])).toEqual([
      ['remote/ui', 'Panel'],
    ]);
  });

  it('reads .sync and .native as Vue 2 template syntax on their own', async () => {
    for (const attribute of [':a.sync="x"', '@click.native="x"']) {
      const result = await scan({
        'package.json': pkg('3.5.0'),
        'App.vue': `<script setup>\nimport { Card } from 'lib';\n</script>\n<template><Card ${attribute} /></template>`,
      });
      expect(result.consumes[0]?.dialect).toBe('vue2-7');
    }
  });

  it('keeps at most 500 uses of one component', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue': `<script setup>\nimport { Card } from 'lib';\n</script>\n<template>\n${'<Card />\n'.repeat(520)}</template>`,
    });
    expect(result.consumes[0]?.usages).toHaveLength(500);
  });
});

describe('vue shared declarations', () => {
  const lib = (files: Record<string, string>) =>
    scan({
      'package.json': pkg('3.5.0'),
      'index.js': "export { default as Thing } from './Thing.vue';",
      ...files,
    });

  it('reads props and events from option objects and types in other files', async () => {
    const result = await lib({
      'Thing.vue': [
        '<script setup lang="ts">',
        "import { thingProps, thingEmits } from './thing';",
        "import type { ThingSlots } from './thing';",
        'defineProps(thingProps);',
        'defineEmits(thingEmits);',
        'defineSlots<ThingSlots>();',
        '</script>',
      ].join('\n'),
      'thing.ts': [
        'export const thingProps = buildProps({ size: { type: String, default: "md" }, ...common } as const);',
        'const common = { id: Number };',
        'export const thingEmits = ["open", "close"];',
        'export interface ThingSlots { row(props: { item: string }): unknown }',
      ].join('\n'),
    });
    expect(result.exposes[0]?.signature).toEqual({
      props: [{ name: 'size', required: false, type: 'String', default: '"md"' }],
      emits: [{ name: 'close' }, { name: 'open' }],
      slots: [{ name: 'row', props: [{ name: 'item', type: 'string' }] }],
      acceptsMoreProps: true,
    });
  });

  it('follows spreads of known objects, and reports a spread it cannot follow', async () => {
    const result = await lib({
      'Thing.vue': [
        '<script setup>',
        "import { base } from './base';",
        'defineProps({ ...base, own: String, ...makeProps() });',
        '</script>',
      ].join('\n'),
      'base.js': 'export const base = { id: Number };',
    });
    expect(result.exposes[0]?.signature).toEqual({
      props: [
        { name: 'id', required: false, type: 'Number' },
        { name: 'own', required: false, type: 'String' },
      ],
      acceptsMoreProps: true,
    });
  });

  it('follows an interface with extends and an intersection, and says when a part is missing', async () => {
    const result = await lib({
      'Thing.vue': [
        '<script setup lang="ts">',
        "import type { Base } from './types';",
        'interface Own extends Base { b: number }',
        'type All = Own & { c?: string };',
        'defineProps<All>();',
        '</script>',
      ].join('\n'),
      'types.ts': 'export interface Base { a: string }',
    });
    expect(result.exposes[0]?.signature).toEqual({
      props: [
        { name: 'a', required: true, type: 'string' },
        { name: 'b', required: true, type: 'number' },
        { name: 'c', required: false, type: 'string' },
      ],
    });
    const partial = await lib({
      'Thing.vue': [
        '<script setup lang="ts">',
        "import type { Elsewhere } from 'other-package';",
        'interface Own extends Elsewhere { b: number }',
        'defineProps<Own>();',
        '</script>',
      ].join('\n'),
    });
    expect(partial.exposes[0]?.signature).toMatchObject({
      props: [{ name: 'b' }],
      acceptsMoreProps: true,
    });
  });

  it('does not loop on types or options that refer to each other', async () => {
    const result = await lib({
      'Thing.vue': [
        '<script setup lang="ts">',
        'type A = B;',
        'type B = A;',
        'const loop = loop2;',
        'const loop2 = loop;',
        'const a1 = { ...a2 };',
        'const a2 = { ...a1 };',
        'defineProps<A>();',
        'defineProps(loop);',
        'defineProps(a1);',
        'defineEmits(loop);',
        '</script>',
      ].join('\n'),
    });
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
    expect(result.exposes[0]?.signature).toMatchObject({ acceptsMoreProps: true });
  });

  it('reads a component wrapped by an installer call', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'index.js': "export * from './button';",
      'button.js':
        "import Button from './Button.vue';\nexport const ElButton = withInstall(Button);\nexport const Plain = other(1);\n",
      'Button.vue': '<script setup>\ndefineProps(["label"]);\n</script>',
    });
    expect(result.exposes.map((e) => [e.name, e.kind])).toEqual([['ElButton', 'component']]);
  });

  it('reads an option object imported under another name, and ignores imports that are not code', async () => {
    const result = await lib({
      'Thing.vue': [
        '<script setup>',
        "import { thingProps as shared } from './thing';",
        "import table from './table.json';",
        "import './thing.css';",
        'defineProps(shared);',
        '</script>',
      ].join('\n'),
      'thing.js': 'export const thingProps = { size: String };',
      'table.json': '{}',
      'thing.css': 'p { color: red }',
    });
    expect(result.exposes[0]?.signature).toEqual({
      props: [{ name: 'size', required: false, type: 'String' }],
    });
    expect(result.problems).toEqual([]);
  });

  it('does not read data and style imports as scripts', async () => {
    const result = await scan(
      {
        'package.json': pkg('3.5.0'),
        'index.js': "export { default as Thing } from './Thing.vue';",
        'Thing.vue':
          "<script setup>\nimport table from './table.json';\nimport './thing.css';\ndefineProps(table);\n</script>",
        'table.json': '{}',
        'thing.css': 'p { color: red }',
      },
      ['vue', 'js-modules'],
    );
    expect(result.problems).toEqual([]);
  });

  it('says the props are incomplete for a generic, an intersection with an unknown type', async () => {
    for (const type of ['Props<string>', 'Props & Missing']) {
      const result = await lib({
        'Thing.vue': `<script setup lang="ts">\ninterface Props { a: string }\ndefineProps<${type}>();\n</script>`,
      });
      expect(result.exposes[0]?.signature).toMatchObject({ acceptsMoreProps: true });
    }
    const wrapped = await lib({
      'Thing.vue':
        '<script setup lang="ts">\ninterface Props { a: string }\ndefineProps<(Props)>();\n</script>',
    });
    expect(wrapped.exposes[0]?.signature).toEqual({
      props: [{ name: 'a', required: true, type: 'string' }],
    });
  });

  it('reads event payloads from a type in another file', async () => {
    const result = await lib({
      'Thing.vue':
        '<script setup lang="ts">\nimport type { Events as Wire } from \'./events\';\ndefineEmits<Wire>();\n</script>',
      'events.ts':
        'export type Events = {\n  // comment that shifts offsets\n  change: [value: string];\n};\n',
    });
    expect(result.exposes[0]?.signature).toMatchObject({
      emits: [{ name: 'change', payload: 'value: string' }],
    });
  });

  it('follows wrapped components from other directories, and only components', async () => {
    const result = await scan(
      {
        'package.json': pkg('3.5.0'),
        'index.js': "export * from './parts/index.js';",
        'parts/index.js': [
          "import Button from './ui/Button.vue';",
          "import * as Ns from './ui/Button.vue';",
          "import helper from './helper.js';",
          'export const ElButton = withInstall(Button);',
          'export const FromNamespace = withInstall(Ns);',
          'export const FromHelper = withInstall(helper);',
        ].join('\n'),
        'parts/helper.js': 'export default function helper() {}',
        'parts/ui/Button.vue':
          "<script setup>\nimport { buttonProps } from './props';\ndefineProps(buttonProps);\n</script>",
        'parts/ui/props.js': 'export const buttonProps = { size: String };',
      },
      ['vue', 'js-modules'],
    );
    expect(result.exposes.filter((e) => e.producedBy.startsWith('vue')).map((e) => e.name)).toEqual(
      ['ElButton'],
    );
    expect(result.exposes.find((e) => e.name === 'ElButton')?.signature).toEqual({
      props: [{ name: 'size', required: false, type: 'String' }],
    });
    expect(result.problems.filter((p) => /Not a Vue component/.test(p.message))).toEqual([]);
  });

  it('does not read build-tool aliases as packages', async () => {
    const result = await scan({
      'package.json': pkg('3.5.0'),
      'App.vue': [
        '<script setup>',
        "import Logo from '~/components/Logo.vue';",
        "import Nav from '@/components/Nav.vue';",
        "import { UForm } from '#components';",
        "import Real from 'lib/Real.vue';",
        '</script>',
        '<template><Logo /><Nav /><UForm /><Real /></template>',
      ].join('\n'),
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['lib/Real.vue']);
  });
});
