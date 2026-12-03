import type { Files } from './engine.js';

const manifest = (name: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    name,
    private: true,
    dependencies: { react: '19.1.0' },
    devDependencies: { '@module-federation/vite': '1.23.3', vite: '7.1.0' },
    ...extra,
  });

const viteConfig = (federation: string) => `import { defineConfig } from 'vite';
import { federation } from '@module-federation/vite';
export default defineConfig({ plugins: [federation(${federation})] });
`;

/**
 * A Module Federation host whose container is `shell`, exposing `./ui` from the given source. It
 * declares the given `remotes` (the containers it loads) and loads each one's `./App` in `src/Shell.jsx`.
 */
export const federationHost = (
  ui: string,
  options: { remotes?: Record<string, string>; extra?: Files } = {},
): Files => {
  const remotes = Object.entries(options.remotes ?? {});
  const declared = remotes
    .map(
      ([alias, container]) =>
        `${alias}: { type: 'module', name: '${container}', entry: 'http://localhost/${container}.js' }`,
    )
    .join(', ');
  return {
    'package.json': manifest('host'),
    'vite.config.js': viteConfig(
      `{ name: 'shell', exposes: { './ui': './src/ui.jsx' }${declared === '' ? '' : `, remotes: { ${declared} }`} }`,
    ),
    'src/ui.jsx': ui,
    ...(remotes.length > 0 && {
      'src/Shell.jsx': `import { lazy } from 'react';
${remotes.map(([alias]) => `const ${alias[0]?.toUpperCase() ?? ''}${alias.slice(1)}Page = lazy(() => import('${alias}/App'));`).join('\n')}
export function Shell() { return <>${remotes.map(([alias]) => `<${alias[0]?.toUpperCase() ?? ''}${alias.slice(1)}Page />`).join('')}</>; }
`,
    }),
    ...options.extra,
  };
};

/** An npm package that other repos depend on, with the given `src/index.js`. */
export const npmLib = (name: string, version: string, source: string): Files => ({
  'package.json': JSON.stringify({ name, version, main: 'src/index.js', type: 'module' }),
  'src/index.js': source,
});

/** An app that depends on `lib` at `range` and uses it in `src/index.js`. */
export const npmApp = (name: string, lib: string, range: string, source: string): Files => ({
  'package.json': JSON.stringify({
    name,
    version: '1.0.0',
    private: true,
    type: 'module',
    dependencies: { [lib]: range },
  }),
  'src/index.js': source,
});

/** A remote that loads `shell` as `host`, with the given `src/App.jsx`, and exposes `./App` by `expose` if given. */
export const federationRemote = (
  name: string,
  app: string,
  options: { expose?: string; extra?: Files } = {},
): Files => ({
  'package.json': manifest(name),
  'vite.config.js': viteConfig(
    `{ name: '${name}', ${
      options.expose === undefined ? '' : `exposes: { '${options.expose}': './src/App.jsx' }, `
    }remotes: { host: { type: 'module', name: 'shell', entry: 'http://localhost:5173/remoteEntry.js' } } }`,
  ),
  'src/App.jsx': app,
  ...options.extra,
});

/** What the host exposes before any PR. */
export const UI = {
  button: `export function Button({ label, loading = false }) { return <button disabled={loading}>{label}</button>; }\n`,
  card: `export function Card({ title, children }) { return <section><h2>{title}</h2>{children}</section>; }\n`,
  badge: `export function Badge({ text }) { return <span>{text}</span>; }\n`,
  price: `export function formatPrice(cents) { return '$' + (cents / 100).toFixed(2); }\n`,
  cart: `export function useCart() { return { items: [], total: 0 }; }\n`,
};
export const ui = (...parts: string[]): string =>
  parts.map((p) => (p in UI ? UI[p as keyof typeof UI] : p)).join('');

export const BASE_UI = ui('button', 'card', 'badge', 'price', 'cart');

/** cart uses a button, a card, the price helper and the cart hook. */
export const CART_APP = `import { Button, Card, formatPrice, useCart } from 'host/ui';
export function App() {
  const { items } = useCart();
  return (
    <Card title="Cart">
      <span>{formatPrice(items.length)}</span>
      <Button label="Pay" loading />
    </Card>
  );
}
`;

/** catalog uses a card and a button. */
export const CATALOG_APP = `import { Button, Card } from 'host/ui';
export function App() {
  return (
    <Card title="Catalog">
      <Button label="Add" />
    </Card>
  );
}
`;

/** account passes its props straight on to a button: it can use any prop, and nobody can tell which. */
export const ACCOUNT_APP = `import { Button } from 'host/ui';
export function App(props) {
  return <Button {...props} />;
}
`;

export const REPOS = {
  host: federationHost(BASE_UI),
  cart: federationRemote('cart', CART_APP, { expose: './App' }),
  catalog: federationRemote('catalog', CATALOG_APP, { expose: './App' }),
};

/** A Vue 3 component library, `@acme/ui-vue`, whose `Field` has the given script. */
export const vueLib = (fieldScript: string, version = '1.2.0'): Files => ({
  'package.json': JSON.stringify({
    name: '@acme/ui-vue',
    version,
    exports: { '.': './src/index.ts' },
    dependencies: { vue: '^3.5.0' },
  }),
  'src/index.ts': `export { default as Field } from './Field.vue';\n`,
  'src/Field.vue': `${fieldScript}\n<template><label :for="name"><input :value="value" @input="update" /></label></template>\n`,
});

export const VUE_FIELD = `<script lang="ts">
import { defineComponent } from 'vue';
export default defineComponent({
  props: { name: { type: String, required: true }, value: { type: String, default: '' }, hint: String },
  emits: ['change'],
  methods: { update(v: string) { this.$emit('change', v); } },
});
</script>`;

/** A Vue 3 app that depends on the library and uses `Field` with a hint and a change handler. */
export const VUE_SHOP: Files = {
  'package.json': JSON.stringify({
    name: 'shop',
    version: '1.0.0',
    private: true,
    dependencies: { vue: '^3.5.0', '@acme/ui-vue': '^1.0.0' },
  }),
  'src/App.vue': `<script setup lang="ts">
import { Field } from '@acme/ui-vue';
function onChange(v: string) { console.log(v); }
</script>
<template><Field name="email" hint="We never share it" @change="onChange" /></template>
`,
};

/** An Angular component library, `@acme/ng-ui`, whose `acme-button` has the given inputs. */
export const ngLib = (inputs: string, version = '1.2.0'): Files => ({
  'package.json': JSON.stringify({
    name: '@acme/ng-ui',
    version,
    main: 'src/index.ts',
    dependencies: { '@angular/core': '^16.2.0' },
  }),
  'src/index.ts': `export * from './button.component';\n`,
  'src/button.component.ts': `import { Component, Input } from '@angular/core';

@Component({ selector: 'acme-button', standalone: true, template: '<button>{{ label }}</button>' })
export class ButtonComponent {
${inputs}
}
`,
});

export const NG_INPUTS = `  @Input() label = '';\n  @Input() loading = false;`;

/** An Angular app that depends on the library and uses `acme-button` with a label and a loading flag. */
export const NG_SHOP: Files = {
  'package.json': JSON.stringify({
    name: 'shop-ng',
    version: '1.0.0',
    private: true,
    dependencies: { '@angular/core': '^16.2.0', '@acme/ng-ui': '^1.0.0' },
  }),
  'src/page.component.ts': `import { Component } from '@angular/core';
import { ButtonComponent } from '@acme/ng-ui';

@Component({
  selector: 'app-page',
  standalone: true,
  imports: [ButtonComponent],
  template: \`<acme-button label="Pay" [loading]="busy" />\`,
})
export class PageComponent { busy = false; }
`,
};
