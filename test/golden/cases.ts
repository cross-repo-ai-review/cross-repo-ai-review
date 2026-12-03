import type { FindingCategory } from '../../src/review/findings.js';
import type { Expectation, GoldenCase } from './engine.js';
import {
  ACCOUNT_APP,
  BASE_UI,
  CART_APP,
  CATALOG_APP,
  REPOS,
  federationHost,
  federationRemote,
  NG_INPUTS,
  NG_SHOP,
  VUE_FIELD,
  VUE_SHOP,
  ngLib,
  npmApp,
  npmLib,
  ui,
  vueLib,
} from './trees.js';

/**
 * Synthetic PRs with a known answer. Each is a change someone really makes, written so that what it
 * does to the other repos is not in doubt: the expectation is the truth about the change, not what
 * the reviewer happens to say. A change the reviewer gets wrong is a failing case, not an edited one.
 */
const host = (src: string) => federationHost(src);
const breaks = (
  verdict: 'breaks-now' | 'breaks-on-upgrade' | 'at-risk',
  sites: string[],
  findings: FindingCategory[] = ['cross_repo_breaking'],
): Expectation => ({ kind: 'breaks', verdict, sites, findings });
const safe: Expectation = { kind: 'safe', verdict: 'safe' };

// A host that loads the remotes' `./App`, for the PRs that change what a remote exposes.
const SHELL_HOST = federationHost(BASE_UI, { remotes: { cart: 'cart', account: 'account' } });
const ACCOUNT = (expose: string) =>
  federationRemote('account', `export default function Page() { return <p>account</p>; }\n`, {
    expose,
  });

const SPACER = `export function Spacer() { return <hr />; }\n`;
const CATALOG_WITH_BADGE = CATALOG_APP.replace(
  '{ Button, Card }',
  '{ Button, Card, Badge }',
).replace('<Button label="Add" />', '<Button label="Add" /><Badge text="new" />');
const CATALOG_WITH_SPACER = CATALOG_APP.replace(
  '{ Button, Card }',
  '{ Button, Card, Spacer }',
).replace('<Button label="Add" />', '<Button label="Add" /><Spacer />');

const lib = (...fns: string[]) =>
  fns.map((f) => `export function ${f}(s) { return String(s); }\n`).join('');
const WEB = npmApp(
  'web',
  '@acme/lib',
  '^1.0.0',
  `import { slugify, trim } from '@acme/lib';\nexport const run = (s) => trim(slugify(s));\n`,
);

export const CASES: readonly GoldenCase[] = [
  // --- changes that break a consumer
  {
    id: 'remove-function',
    title: 'host removes formatPrice, which cart uses',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(ui('button', 'card', 'badge', 'cart')),
        expect: breaks('breaks-now', ['cart:src/App.jsx']),
      },
    ],
  },
  {
    id: 'remove-component',
    title: 'host removes Card, which cart and catalog use',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(ui('button', 'badge', 'price', 'cart')),
        expect: breaks('breaks-now', ['cart:src/App.jsx', 'catalog:src/App.jsx']),
      },
    ],
  },
  {
    id: 'rename-hook-field',
    title: 'useCart returns lines instead of items, which cart reads',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            'button',
            'card',
            'badge',
            'price',
            `export function useCart() { return { lines: [], total: 0 }; }\n`,
          ),
        ),
        expect: breaks('breaks-now', ['cart:src/App.jsx']),
      },
    ],
  },
  {
    id: 'remove-prop',
    title: 'Button drops the loading prop, which cart passes',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            `export function Button({ label }) { return <button>{label}</button>; }\n`,
            'card',
            'badge',
            'price',
            'cart',
          ),
        ),
        expect: breaks('breaks-now', ['cart:src/App.jsx']),
      },
    ],
  },
  {
    id: 'rename-prop',
    title: 'Card renames title to heading, which cart and catalog pass',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            'button',
            `export function Card({ heading, children }) { return <section><h2>{heading}</h2>{children}</section>; }\n`,
            'badge',
            'price',
            'cart',
          ),
        ),
        expect: breaks('breaks-now', ['cart:src/App.jsx', 'catalog:src/App.jsx']),
      },
    ],
  },
  {
    id: 'spread-props',
    title: 'Button renames loading to busy, and account passes all its props on',
    repos: {
      host: REPOS.host,
      account: federationRemote('account', ACCOUNT_APP, { expose: './App' }),
    },
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            `export function Button({ label, busy = false }) { return <button disabled={busy}>{label}</button>; }\n`,
            'card',
            'badge',
            'price',
            'cart',
          ),
        ),
        expect: breaks('at-risk', ['account:src/App.jsx']),
      },
    ],
  },
  {
    id: 'remove-expose',
    title: 'cart stops exposing ./App, which the host loads',
    repos: { host: SHELL_HOST, cart: REPOS.cart },
    prs: [
      {
        repo: 'cart',
        pr: 1,
        head: federationRemote('cart', CART_APP),
        expect: breaks('breaks-now', ['host:src/Shell.jsx']),
      },
    ],
  },
  {
    id: 'rename-expose',
    title: 'account renames its exposed module, which the host loads',
    repos: { host: SHELL_HOST, account: ACCOUNT('./App') },
    prs: [
      {
        repo: 'account',
        pr: 1,
        head: ACCOUNT('./Page'),
        expect: breaks('breaks-now', ['host:src/Shell.jsx']),
      },
    ],
  },
  {
    id: 'lib-remove-export',
    title: 'lib removes slugify, which web uses',
    repos: { lib: npmLib('@acme/lib', '1.2.0', lib('slugify', 'trim')), web: WEB },
    prs: [
      {
        repo: 'lib',
        pr: 1,
        head: npmLib('@acme/lib', '1.3.0', lib('trim')),
        expect: breaks('breaks-now', ['web:src/index.js']),
      },
    ],
  },
  {
    id: 'lib-major',
    title: 'lib 2.0.0 removes slugify; web is still on ^1.0.0',
    repos: { lib: npmLib('@acme/lib', '1.2.0', lib('slugify', 'trim')), web: WEB },
    prs: [
      {
        repo: 'lib',
        pr: 1,
        head: npmLib('@acme/lib', '2.0.0', lib('trim')),
        expect: breaks('breaks-on-upgrade', ['web:src/index.js']),
      },
    ],
  },

  {
    id: 'lib-minor-bump',
    title: 'lib 1.3.0 removes slugify; web is on ^1.0.0, so it gets it on its next install',
    repos: { lib: npmLib('@acme/lib', '1.2.0', lib('slugify', 'trim')), web: WEB },
    prs: [
      {
        repo: 'lib',
        pr: 1,
        head: npmLib('@acme/lib', '1.3.0', lib('trim')),
        expect: breaks('breaks-now', ['web:src/index.js']),
      },
    ],
  },

  // --- changes that break nothing
  {
    id: 'add-component',
    title: 'host adds a component',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(BASE_UI + `export function Spacer() { return <hr />; }\n`),
        expect: safe,
      },
    ],
  },
  {
    id: 'add-function',
    title: 'host adds a function',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          BASE_UI + `export function clamp(n, a, b) { return Math.min(b, Math.max(a, n)); }\n`,
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'add-optional-prop',
    title: 'Button gains an optional size prop',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            `export function Button({ label, loading = false, size = 'md' }) { return <button disabled={loading} data-size={size}>{label}</button>; }\n`,
            'card',
            'badge',
            'price',
            'cart',
          ),
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'add-hook-field',
    title: 'useCart also returns a count',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            'button',
            'card',
            'badge',
            'price',
            `export function useCart() { return { items: [], total: 0, count: 0 }; }\n`,
          ),
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'remove-unused',
    title: 'host removes Badge, which nobody uses',
    repos: REPOS,
    prs: [{ repo: 'host', pr: 1, head: host(ui('button', 'card', 'price', 'cart')), expect: safe }],
  },
  {
    id: 'refactor-body',
    title: 'formatPrice is rewritten, same signature',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(
          ui(
            'button',
            'card',
            'badge',
            `export function formatPrice(cents) { const dollars = cents / 100; return \`$\${dollars.toFixed(2)}\`; }\n`,
            'cart',
          ),
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'tests-only',
    title: 'host adds a test file',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: {
          ...host(BASE_UI),
          'src/ui.test.jsx': `import { formatPrice } from './ui';\nexport const t = formatPrice(100) === '$1.00';\n`,
        },
        expect: safe,
      },
    ],
  },
  {
    id: 'comment-only',
    title: 'host changes only comments',
    repos: REPOS,
    prs: [
      { repo: 'host', pr: 1, head: host(`// The shared components.\n${BASE_UI}`), expect: safe },
    ],
  },
  {
    id: 'consumer-adds-valid-use',
    title: 'cart starts using Badge, which host exposes',
    repos: REPOS,
    prs: [
      {
        repo: 'cart',
        pr: 1,
        head: federationRemote(
          'cart',
          CART_APP.replace('formatPrice, useCart }', 'formatPrice, useCart, Badge }').replace(
            '<Button label="Pay" loading />',
            '<Button label="Pay" loading /><Badge text="new" />',
          ),
          { expose: './App' },
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'lib-add-export',
    title: 'lib adds an export',
    repos: { lib: npmLib('@acme/lib', '1.2.0', lib('slugify', 'trim')), web: WEB },
    prs: [
      {
        repo: 'lib',
        pr: 1,
        head: npmLib('@acme/lib', '1.3.0', lib('slugify', 'trim', 'upper')),
        expect: safe,
      },
    ],
  },
  {
    id: 'lib-internal',
    title: 'lib changes how slugify works inside',
    repos: { lib: npmLib('@acme/lib', '1.2.0', lib('slugify', 'trim')), web: WEB },
    prs: [
      {
        repo: 'lib',
        pr: 1,
        head: npmLib(
          '@acme/lib',
          '1.2.1',
          lib('trim') + `export function slugify(s) { return String(s).toLowerCase(); }\n`,
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'catalog-unrelated',
    title: 'catalog changes its own page',
    repos: REPOS,
    prs: [
      {
        repo: 'catalog',
        pr: 1,
        head: federationRemote('catalog', CATALOG_APP.replace('Add', 'Add to cart'), {
          expose: './App',
        }),
        expect: safe,
      },
    ],
  },

  // --- several PRs at once
  {
    id: 'conflict',
    title: 'host removes Badge while catalog starts using it',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(ui('button', 'card', 'price', 'cart')),
        expect: breaks('at-risk', ['host:src/ui.jsx'], ['pr_conflict']),
      },
      {
        repo: 'catalog',
        pr: 2,
        head: federationRemote('catalog', CATALOG_WITH_BADGE, { expose: './App' }),
        expect: breaks('at-risk', ['catalog:src/App.jsx'], ['pr_conflict']),
      },
    ],
  },
  {
    id: 'conflict-after-merge',
    title: 'the same, and host#1 merges: catalog uses what is gone',
    repos: REPOS,
    steps: [{ review: 1 }, { review: 2 }, { merge: 1 }],
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(ui('button', 'card', 'price', 'cart')),
        expect: breaks('at-risk', ['host:src/ui.jsx'], ['pr_conflict']),
      },
      {
        repo: 'catalog',
        pr: 2,
        head: federationRemote('catalog', CATALOG_WITH_BADGE, { expose: './App' }),
        expect: breaks('at-risk', ['catalog:src/App.jsx'], ['missing_use']),
      },
    ],
  },
  {
    id: 'dependency',
    title: 'catalog uses Spacer, which an open host PR adds',
    repos: REPOS,
    prs: [
      { repo: 'host', pr: 1, head: host(BASE_UI + SPACER), expect: safe },
      {
        repo: 'catalog',
        pr: 2,
        head: federationRemote('catalog', CATALOG_WITH_SPACER, { expose: './App' }),
        expect: breaks('at-risk', ['catalog:src/App.jsx'], ['missing_use']),
      },
    ],
  },
  {
    id: 'dependency-merges',
    title: 'the same, and host#1 merges: catalog is fine',
    repos: REPOS,
    steps: [{ review: 1 }, { review: 2 }, { merge: 1 }],
    prs: [
      { repo: 'host', pr: 1, head: host(BASE_UI + SPACER), expect: safe },
      {
        repo: 'catalog',
        pr: 2,
        head: federationRemote('catalog', CATALOG_WITH_SPACER, { expose: './App' }),
        expect: safe,
      },
    ],
  },
  {
    id: 'stacked',
    title: 'host#2 is stacked on host#1, which removes formatPrice; #2 only adds a component',
    repos: REPOS,
    prs: [
      {
        repo: 'host',
        pr: 1,
        head: host(ui('button', 'card', 'badge', 'cart')),
        expect: breaks('breaks-now', ['cart:src/App.jsx']),
      },
      {
        repo: 'host',
        pr: 2,
        stackedOn: 1,
        base: host(ui('button', 'card', 'badge', 'cart')),
        head: host(ui('button', 'card', 'badge', 'cart') + SPACER),
        expect: safe,
      },
    ],
  },

  // --- other frameworks
  {
    id: 'vue-remove-prop',
    title: 'Vue: Field drops the hint prop, which shop passes',
    repos: { 'ui-vue': vueLib(VUE_FIELD), shop: VUE_SHOP },
    prs: [
      {
        repo: 'ui-vue',
        pr: 1,
        head: vueLib(VUE_FIELD.replace(', hint: String', ''), '1.3.0'),
        expect: breaks('breaks-now', ['shop:src/App.vue']),
      },
    ],
  },
  {
    id: 'vue-rename-event',
    title: 'Vue: Field emits update instead of change, which shop listens to',
    repos: { 'ui-vue': vueLib(VUE_FIELD), shop: VUE_SHOP },
    prs: [
      {
        repo: 'ui-vue',
        pr: 1,
        head: vueLib(VUE_FIELD.replaceAll("'change'", "'update'"), '1.3.0'),
        expect: breaks('breaks-now', ['shop:src/App.vue']),
      },
    ],
  },
  {
    id: 'vue-add-prop',
    title: 'Vue: Field gains an optional placeholder prop',
    repos: { 'ui-vue': vueLib(VUE_FIELD), shop: VUE_SHOP },
    prs: [
      {
        repo: 'ui-vue',
        pr: 1,
        head: vueLib(
          VUE_FIELD.replace(', hint: String', ', hint: String, placeholder: String'),
          '1.3.0',
        ),
        expect: safe,
      },
    ],
  },
  {
    id: 'angular-remove-input',
    title: 'Angular: acme-button drops the loading input, which shop binds',
    repos: { 'ng-ui': ngLib(NG_INPUTS), 'shop-ng': NG_SHOP },
    prs: [
      {
        repo: 'ng-ui',
        pr: 1,
        head: ngLib("  @Input() label = '';", '1.3.0'),
        expect: breaks('breaks-now', ['shop-ng:src/page.component.ts']),
      },
    ],
  },
  {
    id: 'angular-add-input',
    title: 'Angular: acme-button gains an optional size input',
    repos: { 'ng-ui': ngLib(NG_INPUTS), 'shop-ng': NG_SHOP },
    prs: [
      {
        repo: 'ng-ui',
        pr: 1,
        head: ngLib(`${NG_INPUTS}\n  @Input() size = 'md';`, '1.3.0'),
        expect: safe,
      },
    ],
  },
];
