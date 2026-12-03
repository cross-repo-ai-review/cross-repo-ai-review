import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['micro-frontend-runtime']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

const pkg = (name = 'navbar', version = '6.0.1') =>
  JSON.stringify({ name, private: true, dependencies: { 'single-spa': version } });

describe('micro-frontend-runtime: applications a package provides', () => {
  it('reads hand-written lifecycles, named like the package', async () => {
    const result = await scan({
      'package.json': pkg('@acme/navbar'),
      'src/main.js':
        'export function bootstrap() {}\nexport function mount() {}\nexport function unmount() {}\nexport function update() {}\n',
    });
    expect(result.exposes).toHaveLength(1);
    expect(result.exposes[0]).toMatchObject({
      kind: 'micro-frontend-app',
      name: '@acme/navbar',
      exposedVia: 'single-spa:@acme/navbar',
      confidence: 'possible',
      dialect: 'single-spa',
      signature: {
        lifecycles: ['bootstrap', 'mount', 'unmount', 'update'],
        framework: 'vanilla',
        entry: 'src/main.js',
      },
    });
  });

  it('reads the wrapper library, and singleSpaDefaults as the exact name', async () => {
    const result = await scan({
      'package.json': pkg('navbar'),
      'webpack.config.js':
        "const singleSpaDefaults = require('webpack-config-single-spa');\nmodule.exports = () => singleSpaDefaults({ orgName: 'acme', projectName: 'nav' });\n",
      'src/main.js':
        "import singleSpaVue from 'single-spa-vue';\nconst l = singleSpaVue({});\nexport const { bootstrap, mount, unmount } = l;\n",
    });
    expect(result.exposes[0]).toMatchObject({
      name: '@acme/nav',
      confidence: 'high',
      signature: { framework: 'vue', lifecycles: ['bootstrap', 'mount', 'unmount'] },
    });
  });

  it('uses the project name alone when there is no org, and ignores a config in another package', async () => {
    const alone = await scan({
      'package.json': pkg('navbar'),
      'webpack.config.js': "module.exports = () => singleSpaDefaults({ projectName: 'solo' });\n",
      'src/main.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
    });
    expect(alone.exposes[0]).toMatchObject({ name: 'solo', confidence: 'high' });
    const other = await scan({
      'package.json': pkg('navbar'),
      'apps/x/package.json': pkg('x'),
      'apps/x/webpack.config.js':
        "module.exports = () => singleSpaDefaults({ projectName: 'other' });\n",
      'src/main.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
    });
    expect(other.exposes.find((e) => e.packagePath === '.')).toMatchObject({ name: 'navbar' });
  });

  it('is not an application without both mount and unmount, or without a name', async () => {
    const half = await scan({
      'package.json': pkg(),
      'src/a.js': 'export const mount = () => {};\n',
      'src/b.js': 'export const bootstrap = () => {};\nexport const unmount = () => {};\n',
    });
    expect(half.exposes).toEqual([]);
    const unnamed = await scan({
      'package.json': JSON.stringify({ private: true, dependencies: { 'single-spa': '6.0.0' } }),
      'src/a.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
    });
    expect(unnamed.exposes).toEqual([]);
  });

  it('is one application per package, led by the first file', async () => {
    const result = await scan({
      'package.json': pkg('navbar'),
      'src/a.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
      'src/b.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
    });
    expect(result.exposes.map((e) => (e.signature as { entry: string }).entry)).toEqual([
      'src/a.js',
    ]);
  });

  it('reports an untested single-spa major and reads with lower confidence', async () => {
    const result = await scan({
      'package.json': pkg('@acme/n', '7.0.0'),
      'webpack.config.js':
        "module.exports = () => singleSpaDefaults({ orgName: 'a', projectName: 'n' });\n",
      'src/a.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
    });
    expect(result.exposes[0]).toMatchObject({ confidence: 'possible' });
    expect(result.problems).toContainEqual({
      path: '.',
      message: 'single-spa 7: untested version',
    });
  });
});

describe('micro-frontend-runtime: applications a root config loads', () => {
  const root = (code: string, extra: Record<string, string> = {}) =>
    scan({ 'package.json': pkg('root-config'), 'src/root.js': code, ...extra });
  const names = (r: Awaited<ReturnType<typeof scan>>) =>
    r.consumes.map((c) => [c.reference.specifier, c.reference.name, c.evidence]);

  it('reads the object and positional forms of registerApplication, also on the namespace', async () => {
    const result = await root(
      [
        "import * as singleSpa from 'single-spa';",
        "singleSpa.registerApplication({ name: '@a/one', app: () => System.import('@a/one'), activeWhen: '/one' });",
        "registerApplication('@a/two', () => import('@a/two'), (l) => l.pathname === '/two');",
        "registerApplication('@a/three', loadIt);",
        'registerApplication({ name: computed(), app: x });',
        'registerApplication(configObject);',
        'registerApplication();',
      ].join('\n'),
    );
    expect(names(result)).toEqual([
      ['@a/one', '*', 'register-application'],
      ['@a/three', '*', 'register-application'],
      ['@a/two', '*', 'register-application'],
    ]);
    const details = Object.fromEntries(
      result.consumes.map((c) => [c.reference.specifier, c.usages[0]?.details]),
    );
    expect(details['@a/one']).toEqual({ loader: 'system-import', activeWhen: "'/one'" });
    expect(details['@a/two']).toEqual({
      loader: 'dynamic-import',
      activeWhen: "(l) => l.pathname === '/two'",
    });
    expect(details['@a/three']).toEqual({ loader: 'function' });
  });

  it('reads an object registration without a loader or activeWhen', async () => {
    const result = await root("registerApplication({ name: '@a/x' });");
    expect(result.consumes[0]?.usages[0]?.details).toEqual({ loader: 'none' });
  });

  it('gives each registration its line and snippet, and merges repeated names', async () => {
    const result = await root(
      "registerApplication('@a/x', f);\n\nregisterApplication('@a/x', g);\n",
    );
    expect(result.consumes).toHaveLength(1);
    expect(result.consumes[0]?.usages.map((u) => [u.location.line, u.snippet])).toEqual([
      [1, "registerApplication('@a/x', f);"],
      [3, "registerApplication('@a/x', g);"],
    ]);
  });

  it('attaches the URL from an import map in a page, a JSON file or a templated page', async () => {
    const result = await root(
      "registerApplication('@a/p', f);\nregisterApplication('@a/q', f);\nregisterApplication('@a/r', f);\nregisterApplication('@a/s', f);",
      {
        'src/index.html':
          '<script type="systemjs-importmap">{ "imports": { "@a/p": "https://c/p.js" } }</script>',
        'src/importmap.json': '{ "imports": { "@a/q": "https://c/q.js", "bad": 3 } }',
        'src/other.ejs':
          '<script type="importmap">{ "imports": { "@a/s": "https://c/s.js" } }</script><script type="systemjs-importmap"><%= map %></script>',
        'src/notes.json': '{ "imports": { "@a/r": "https://c/r.js" } }',
      },
    );
    const urls = Object.fromEntries(
      result.consumes.map((c) => [
        c.reference.specifier,
        (c.usages[0]?.details as { url?: string }).url,
      ]),
    );
    expect(urls).toEqual({
      '@a/p': 'https://c/p.js',
      '@a/q': 'https://c/q.js',
      '@a/r': undefined,
      '@a/s': 'https://c/s.js',
    });
  });

  it('reads applications named in a single-spa-layout page with their lines', async () => {
    const result = await scan({
      'package.json': pkg('root-config'),
      'src/layout.html':
        '<single-spa-router>\n  <application name="@a/nav"></application>\n  <route path="x">\n    <application name=\'@a/x\' loader="l"></application>\n  </route>\n</single-spa-router>\n',
    });
    expect(
      result.consumes.map((c) => [c.reference.specifier, c.evidence, c.usages[0]?.location.line]),
    ).toEqual([
      ['@a/nav', 'layout', 2],
      ['@a/x', 'layout', 4],
    ]);
  });

  it('does not read the pages or import maps of another package of the repo', async () => {
    const result = await scan({
      'package.json': pkg('root-config'),
      'apps/inner/package.json': pkg('inner'),
      'apps/inner/layout.html': '<application name="@a/inner"></application>',
      'apps/inner/importmap.json': '{ "imports": { "@a/y": "https://c/y.js" } }',
      'src/root.js': "registerApplication('@a/y', f);",
    });
    const own = result.consumes.filter((c) => c.packagePath === '.');
    expect(
      own.map((c) => [c.reference.specifier, (c.usages[0]?.details as { url?: string }).url]),
    ).toEqual([['@a/y', undefined]]);
  });

  it('keeps at most 500 usages of one application', async () => {
    const result = await root("registerApplication('@a/x', f);\n".repeat(520));
    expect(result.consumes[0]?.usages).toHaveLength(500);
  });
});

describe('micro-frontend-runtime: edge cases', () => {
  it('reads the framework wrapper even when single-spa-layout is imported first', async () => {
    const result = await scan({
      'package.json': pkg('@acme/n'),
      'src/main.js':
        "import { constructRoutes } from 'single-spa-layout';\nimport singleSpaReact from 'single-spa-react';\nconst l = singleSpaReact({});\nexport const { bootstrap, mount, unmount } = l;\n",
    });
    expect(result.exposes[0]).toMatchObject({ signature: { framework: 'react' } });
  });

  it('runs cleanly on a package without a name that exports lifecycles', async () => {
    const result = await scan({
      'package.json': JSON.stringify({ private: true, dependencies: { 'single-spa': '6.0.0' } }),
      'src/a.js': 'export const mount = () => {};\nexport const unmount = () => {};\n',
    });
    expect(result.exposes).toEqual([]);
    expect(result.runs.every((r) => r.status === 'ok')).toBe(true);
  });

  it('reads only calls named registerApplication', async () => {
    const result = await scan({
      'package.json': pkg('root'),
      'src/root.js':
        "unregisterApplication('@a/gone');\nregisterApplicationLater('@a/later', f);\nregisterApplication('@a/yes', f);\n",
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['@a/yes']);
  });

  it('cuts a long activeWhen, and takes the first import map entry in path order', async () => {
    const long = `'${'/segment'.repeat(60)}'`;
    const result = await scan({
      'package.json': pkg('root'),
      'src/root.js': `registerApplication({ name: '@a/x', app: f, activeWhen: ${long} });\nregisterApplication('@a/n', f);\n`,
      'a/importmap.json': '{ "imports": { "@a/x": "https://first/x.js", "@a/n": 5 } }',
      'b/importmap.json': '{ "imports": { "@a/x": "https://second/x.js" } }',
    });
    const x = result.consumes.find((c) => c.reference.specifier === '@a/x');
    const details = x?.usages[0]?.details as { activeWhen: string; url: string };
    expect(details.activeWhen).toHaveLength(200);
    expect(details.url).toBe('https://first/x.js');
    const n = result.consumes.find((c) => c.reference.specifier === '@a/n');
    expect((n?.usages[0]?.details as { url?: string }).url).toBeUndefined();
  });

  it('reads layouts only from pages, not from other files that mention the tag', async () => {
    const result = await scan({
      'package.json': pkg('root'),
      'docs/notes.md': '<application name="@a/doc"></application>',
      'src/layout.js': 'const t = \'<application name="@a/js"></application>\';',
      'src/layout.html': '<application name="@a/page"></application>',
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['@a/page']);
  });
});
