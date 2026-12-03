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
    availableExtractors: new Set(['module-federation']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

const viteConfig = (options: string) =>
  `import { federation } from '@module-federation/vite';\nexport default { plugins: [federation(${options})] };\n`;
const pkg = (federation: string) =>
  JSON.stringify({
    name: 'app',
    private: true,
    devDependencies: { '@module-federation/vite': federation },
  });

describe('module-federation', () => {
  it('reports an exposed module that does not resolve, and keeps it as possible', async () => {
    const result = await scan({
      'package.json': pkg('1.23.3'),
      'vite.config.js': viteConfig("{ name: 'app', exposes: { './Gone': './src/gone.js' } }"),
    });
    expect(result.exposes.map((e) => [e.name, e.confidence, e.signature])).toEqual([
      [
        './Gone',
        'possible',
        { container: 'app', exports: [], modes: ['development', 'production'] },
      ],
    ]);
    expect(result.problems.map((p) => p.message)).toEqual([
      'Exposed module ./Gone (./src/gone.js) could not be resolved',
    ]);
  });

  it('reads an untested future major as possible and reports it', async () => {
    const result = await scan({
      'package.json': pkg('2.0.0'),
      'vite.config.js': viteConfig("{ name: 'app', exposes: { './A': './a.js' } }"),
      'a.js': 'export const a = 1;',
    });
    expect(result.exposes[0]).toMatchObject({ dialect: 'vite-mf', confidence: 'possible' });
    expect(result.problems).toEqual([
      { path: '.', message: '@module-federation/vite 2: untested version' },
    ]);
  });

  it('reads a plugin it does not know with the webpack dialect, as possible, and says so', async () => {
    const result = await scan({
      'package.json': JSON.stringify({
        name: 'web',
        dependencies: { '@module-federation/enhanced': '0.9.0' },
      }),
      'webpack.config.js':
        "const mf = require('some-other-federation');\nmodule.exports = { plugins: [mf.federation({ name: 'web', remotes: { shop: 'shop@http://localhost:3001/remoteEntry.js' } })] };\n",
    });
    expect(result.consumes.map((c) => [c.reference.specifier, c.dialect, c.confidence])).toEqual([
      ['shop', 'webpack', 'possible'],
    ]);
    expect(result.problems[0]?.message).toMatch(
      /mf\.federation is not a known federation plugin; read with the webpack dialect/,
    );
  });

  it('treats only configured remote aliases as remote imports', async () => {
    const result = await scan({
      'package.json': pkg('1.23.3'),
      'vite.config.js': viteConfig(
        "{ name: 'app', remotes: { shop: { name: 'shop', entry: 'http://x/remoteEntry.js' } } }",
      ),
      'src/a.js':
        "import { Thing } from 'shop/Thing';\nimport { other } from 'lodash/fp';\nexport const all = [Thing, other];",
    });
    expect(result.consumes.map((c) => `${c.reference.specifier}::${c.reference.name}`)).toEqual([
      'shop::*',
      'shop::./Thing',
    ]);
  });
});

describe('module-federation: Rsbuild, Next.js and the runtime', () => {
  const rsbuild = (options: string) =>
    `import { defineConfig } from '@rsbuild/core';\nimport { pluginModuleFederation } from '@module-federation/rsbuild-plugin';\nexport default defineConfig({ plugins: [pluginModuleFederation(${options})] });\n`;
  const withDep = (name: string, version: string) =>
    JSON.stringify({ name: 'app', private: true, devDependencies: { [name]: version } });

  it('reads the Rsbuild plugin with its own dialect', async () => {
    const result = await scan({
      'package.json': withDep('@module-federation/rsbuild-plugin', '0.8.0'),
      'rsbuild.config.ts': rsbuild("{ name: 'rs', exposes: { './A': './a.js' } }"),
      'a.js': 'export const a = 1;',
    });
    expect(result.exposes.map((e) => [e.name, e.dialect, e.confidence])).toEqual([
      ['./A', 'rsbuild', 'high'],
    ]);
    expect(result.problems).toEqual([]);
  });

  it('reports an untested major of the Rsbuild plugin', async () => {
    const result = await scan({
      'package.json': withDep('@module-federation/rsbuild-plugin', '3.0.0'),
      'rsbuild.config.ts': rsbuild("{ name: 'rs', exposes: { './A': './a.js' } }"),
      'a.js': 'export const a = 1;',
    });
    expect(result.exposes[0]).toMatchObject({ dialect: 'rsbuild', confidence: 'possible' });
    expect(result.problems.map((p) => p.message)).toContain(
      '@module-federation/rsbuild-plugin 3: untested version',
    );
  });

  it('reads Module Federation 2 versions of enhanced without a coverage note', async () => {
    const result = await scan({
      'package.json': withDep('@module-federation/enhanced', '2.9.2'),
      'webpack.config.js':
        "const { ModuleFederationPlugin } = require('@module-federation/enhanced/webpack');\nmodule.exports = { plugins: [new ModuleFederationPlugin({ name: 'e', exposes: { './A': './a.js' } })] };\n",
      'a.js': 'export const a = 1;',
    });
    expect(result.exposes[0]).toMatchObject({ dialect: 'webpack', confidence: 'high' });
    expect(result.problems).toEqual([]);
  });

  it('reads NextFederationPlugin added in the webpack hook of next.config.js', async () => {
    const result = await scan({
      'package.json': withDep('@module-federation/nextjs-mf', '8.8.0'),
      'next.config.js': [
        "const NextFederationPlugin = require('@module-federation/nextjs-mf');",
        'module.exports = {',
        '  webpack(config, options) {',
        "    const remotes = { shop: 'shop@http://localhost:3001/remoteEntry.js', api: `api@${options.isServer ? 'a' : 'b'}/x.js` };",
        "    config.plugins.push(new NextFederationPlugin({ name: 'shell', exposes: { './Nav': './nav.js' }, remotes }));",
        '    return config;',
        '  },',
        '};',
      ].join('\n'),
      'nav.js': 'export default function Nav() {}',
      'pages/index.js': "const Cart = dynamic(() => import('shop/cart'));",
    });
    expect(result.exposes.map((e) => [e.name, e.dialect, e.exposedVia])).toEqual([
      ['./Nav', 'nextjs-mf', 'module-federation:shell'],
    ]);
    expect(
      result.consumes.map((c) => [c.reference.specifier, c.reference.name, c.confidence]),
    ).toEqual([
      ['api', '*', 'possible'],
      ['shop', '*', 'high'],
      ['shop', './cart', 'high'],
    ]);
    const api = result.consumes.find((c) => c.reference.specifier === 'api');
    expect(JSON.stringify(api?.usages[0]?.details)).not.toContain('entry not set');
  });

  it('skips a federation plugin call without a name, and reads NextFederationPlugin by its name from anywhere', async () => {
    const nameless = await scan({
      'package.json': pkg('1.23.3'),
      'vite.config.js': viteConfig("{ exposes: { './A': './a.js' } }"),
      'a.js': 'export const a = 1;',
    });
    expect(nameless.exposes).toEqual([]);
    const local = await scan({
      'package.json': withDep('@module-federation/nextjs-mf', '8.8.0'),
      'next.config.js':
        "const NextFederationPlugin = require('./my-plugin');\nmodule.exports = { webpack(c) { c.plugins.push(new NextFederationPlugin({ name: 'n', exposes: { './A': './a.js' } })); return c; } };\n",
      'a.js': 'export const a = 1;',
    });
    expect(local.exposes.map((e) => e.dialect)).toEqual(['nextjs-mf']);
  });

  it('does not take a nameless Rsbuild or Vite plugin call for a runtime call', async () => {
    const result = await scan({
      'package.json': withDep('@module-federation/rsbuild-plugin', '0.8.0'),
      'rsbuild.config.ts': rsbuild("{ exposes: { './A': './a.js' } }"),
      'a.js': 'export const a = 1;',
    });
    expect(result.exposes).toEqual([]);
    expect(result.consumes).toEqual([]);
  });

  it('reads a plugin pushed inside a webpack config function, in any block', async () => {
    const result = await scan({
      'package.json': withDep('@module-federation/enhanced', '0.9.0'),
      'webpack.config.js': [
        "const { ModuleFederationPlugin } = require('@module-federation/enhanced');",
        'module.exports = (env) => {',
        "  const exposes = { './A': './a.js' };",
        '  const plugins = [];',
        "  if (!env.skip) { plugins.push(new ModuleFederationPlugin({ name: 'fn', exposes })); }",
        '  return { plugins };',
        '};',
      ].join('\n'),
      'a.js': 'export const a = 1;',
    });
    expect(result.exposes.map((e) => [e.name, e.exposedVia])).toEqual([
      ['./A', 'module-federation:fn'],
    ]);
  });

  describe('the runtime', () => {
    const runtimePkg = withDep('@module-federation/runtime', '0.8.0');

    it('reads init remotes, registerRemotes with an alias, and loadRemote calls', async () => {
      const result = await scan({
        'package.json': runtimePkg,
        'src/boot.js': [
          "import { init, loadRemote, registerRemotes } from '@module-federation/runtime';",
          "init({ name: 'host', remotes: [{ name: 'shop', entry: 'http://s/mf-manifest.json' }] });",
          "registerRemotes([{ name: 'cart', alias: 'basket', entry: 'http://c/mf-manifest.json' }]);",
          "export const a = () => loadRemote('shop/Cart');",
          "export const b = () => loadRemote('basket/Panel');",
          'export const c = (name) => loadRemote(name);',
        ].join('\n'),
      });
      expect(
        result.consumes.map((c) => [
          c.reference.specifier,
          c.reference.name,
          c.evidence,
          c.dialect,
        ]),
      ).toEqual([
        ['cart', '*', 'config', 'mf-runtime'],
        ['cart', './Panel', 'runtime-load', 'mf-runtime'],
        ['shop', '*', 'config', 'mf-runtime'],
        ['shop', './Cart', 'runtime-load', 'mf-runtime'],
      ]);
      const declared = result.consumes.find(
        (c) => c.reference.specifier === 'shop' && c.reference.name === '*',
      );
      expect(declared?.usages[0]).toMatchObject({
        location: { path: 'src/boot.js', line: 2 },
        details: { alias: 'shop', entries: { production: 'http://s/mf-manifest.json' } },
      });
    });

    it('reads loadRemote on an instance, and the enhanced/runtime entry', async () => {
      const result = await scan({
        'package.json': runtimePkg,
        'src/boot.js': [
          "import { createInstance } from '@module-federation/enhanced/runtime';",
          "const mf = createInstance({ name: 'host', remotes: [{ name: 'shop', entry: 'http://s/e.js' }] });",
          "export const a = () => mf.loadRemote('shop/Cart');",
        ].join('\n'),
      });
      expect(result.consumes.map((c) => [c.reference.specifier, c.reference.name])).toEqual([
        ['shop', '*'],
        ['shop', './Cart'],
      ]);
    });

    it('ignores init and loadRemote that are not the runtime', async () => {
      const result = await scan({
        'package.json': runtimePkg,
        'src/other.js': [
          "import { init } from './my-init.js';",
          "init({ name: 'x', remotes: [{ name: 'nope', entry: 'e' }] });",
          "loadRemote('nope/Thing');",
        ].join('\n'),
        'src/my-init.js': 'export function init() {}',
      });
      expect(result.consumes).toEqual([]);
    });

    it('reads only init calls imported from the runtime, in a file that also uses another init', async () => {
      const result = await scan({
        'package.json': runtimePkg,
        'src/a.js': [
          "import { loadRemote } from '@module-federation/runtime';",
          "import { init } from './my-init.js';",
          "init({ name: 'x', remotes: [{ name: 'nope', entry: 'e' }] });",
          "export const a = () => loadRemote('nope/Thing');",
        ].join('\n'),
        'src/my-init.js': 'export function init() {}',
      });
      expect(result.consumes).toEqual([]);
    });

    it('reads the runtime with its own dialect and full confidence next to a bundler plugin', async () => {
      const result = await scan({
        'package.json': JSON.stringify({
          name: 'app',
          devDependencies: {
            '@module-federation/vite': '1.23.3',
            '@module-federation/runtime': '0.8.0',
          },
        }),
        'src/a.js':
          "import { init } from '@module-federation/runtime';\ninit({ name: 'h', remotes: [{ name: 's', entry: 'http://x/e.js' }] });",
      });
      expect(result.consumes.map((c) => [c.dialect, c.confidence])).toEqual([
        ['mf-runtime', 'high'],
      ]);
    });

    it('does not read files that only mention the runtime package in text', async () => {
      const result = await scan({
        'package.json': runtimePkg,
        'src/doc.js':
          "// uses @module-federation/runtime\nfunction init(o) {}\ninit({ name: 'x', remotes: [] });",
      });
      expect(result.consumes).toEqual([]);
      expect(result.exposes).toEqual([]);
    });
  });
});

describe('module-federation: Native Federation', () => {
  const dep = (name: string, version: string) =>
    JSON.stringify({ name: 'app', private: true, dependencies: { [name]: version } });
  const config = (pkgName: string) =>
    `const { withNativeFederation } = require('${pkgName}/config');\nmodule.exports = withNativeFederation({ name: 'shell', exposes: { './Header': './header.ts' }, shared: { ...shareAll({}) } });\n`;

  it('reads federation.config.js with both package names, with the native-federation dialect', async () => {
    for (const [name, version] of [
      ['@angular-architects/native-federation', '19.0.0'],
      ['@softarc/native-federation', '3.0.0'],
    ] as const) {
      const result = await scan({
        'package.json': dep(name, version),
        'federation.config.js': config(name),
        'header.ts': 'export class Header {}',
      });
      expect(result.exposes.map((e) => [e.name, e.dialect, e.confidence, e.exposedVia])).toEqual([
        ['./Header', 'native-federation', 'high', 'module-federation:shell'],
      ]);
      expect(result.problems).toEqual([]);
    }
  });

  it('reports an untested major', async () => {
    const result = await scan({
      'package.json': dep('@angular-architects/native-federation', '23.0.0'),
      'federation.config.js': config('@angular-architects/native-federation'),
      'header.ts': 'export class Header {}',
    });
    expect(result.exposes[0]).toMatchObject({
      dialect: 'native-federation',
      confidence: 'possible',
    });
    expect(result.problems.map((p) => p.message)).toContain(
      '@angular-architects/native-federation 23: untested version',
    );
  });

  it('reads the remotes of federation.manifest.json, also a named variant, and skips what is not a manifest', async () => {
    const result = await scan({
      'package.json': dep('@angular-architects/native-federation', '19.0.0'),
      'public/federation.manifest.json': '{ "mfe1": "http://a/remoteEntry.json", "bad": 3 }',
      'public/federation.manifest.prod.json': '{ "mfe2": "https://b/remoteEntry.json" }',
      'broken/federation.manifest.json': '{ nope',
      'list/federation.manifest.json': '["x"]',
      'other/manifest.json': '{ "mfe3": "http://c/e.json" }',
      'src/main.ts': 'export {};',
    });
    expect(
      result.consumes.map((c) => [
        c.reference.specifier,
        c.reference.name,
        c.usages[0]?.location.path,
      ]),
    ).toEqual([
      ['mfe1', '*', 'public/federation.manifest.json'],
      ['mfe2', '*', 'public/federation.manifest.prod.json'],
    ]);
    expect(result.consumes[0]?.usages[0]?.details).toMatchObject({
      alias: 'mfe1',
      entries: { production: 'http://a/remoteEntry.json' },
    });
  });

  it('resolves exposes written relative to the workspace, as Angular CLI projects do', async () => {
    const result = await scan({
      'package.json': dep('@angular-architects/native-federation', '19.0.0'),
      'projects/mfe1/federation.config.js':
        "const { withNativeFederation } = require('@angular-architects/native-federation/config');\nmodule.exports = withNativeFederation({ name: 'mfe1', exposes: { './Component': './projects/mfe1/src/app/app.component.ts', './Own': './own.ts', './Gone': './nope.ts' } });\n",
      'projects/mfe1/src/app/app.component.ts': 'export class AppComponent {}',
      'projects/mfe1/own.ts': 'export class Own {}',
      'own.ts': 'export class RootOwn {}',
    });
    expect(
      result.exposes.map((e) => [e.name, (e.signature as { file?: string }).file, e.confidence]),
    ).toEqual([
      ['./Component', 'projects/mfe1/src/app/app.component.ts', 'high'],
      ['./Gone', undefined, 'possible'],
      ['./Own', 'projects/mfe1/own.ts', 'high'],
    ]);
    expect(result.problems.map((p) => p.message)).toEqual([
      'Exposed module ./Gone (./nope.ts) could not be resolved',
    ]);
  });

  it('reads remotes passed to initFederation as an object', async () => {
    const result = await scan({
      'package.json': dep('@softarc/native-federation', '3.0.0'),
      'src/main.ts':
        "import { initFederation } from '@softarc/native-federation';\ninitFederation({ mfe1: 'http://a/e.json' }, { hostRemoteEntry: 'x' });\ninitFederation('federation.manifest.json');\n",
    });
    expect(
      result.consumes.map((c) => [c.reference.specifier, c.reference.name, c.dialect]),
    ).toEqual([['mfe1', '*', 'native-federation']]);
  });

  it('reads loadRemoteModule in both forms, with the members the then callback reads', async () => {
    const result = await scan({
      'package.json': dep('@angular-architects/native-federation', '19.0.0'),
      'public/federation.manifest.json': '{ "mfe1": "http://a/e.json", "mfe2": "http://b/e.json" }',
      'src/routes.ts': [
        "import { loadRemoteModule } from '@angular-architects/native-federation';",
        "export const a = () => loadRemoteModule('mfe1', './Component').then((m) => m.AppComponent);",
        "export const b = () => loadRemoteModule({ remoteName: 'mfe2', exposedModule: './routes' });",
        "export const c = () => loadRemoteModule('mfe1', './deep/Thing').then(({ X, Y }) => X);",
        "export const d = (n) => loadRemoteModule(n, './Component');",
        "export const e = () => loadRemoteModule({ remoteEntry: 'http://x/e.json', exposedModule: './Z' });",
        "export const f = () => loadRemoteModule('unknown', './Component');",
        "export const g = () => loadRemoteModuleLater('mfe1', './Other');",
      ].join('\n'),
    });
    const loads = result.consumes.filter((c) => c.evidence === 'runtime-load');
    expect(
      loads.map((c) => [
        c.reference.specifier,
        c.reference.name,
        c.usages.map((u) => (u.details as { members: string[] }).members),
      ]),
    ).toEqual([
      ['mfe1', './Component', [['AppComponent']]],
      ['mfe1', './deep/Thing', [['X', 'Y']]],
      ['mfe2', './routes', [['*']]],
    ]);
  });

  it('does not read a file that only mentions the package in a comment, or another loadRemoteModule', async () => {
    const result = await scan({
      'package.json': dep('@angular-architects/native-federation', '19.0.0'),
      'public/federation.manifest.json': '{ "mfe1": "http://a/e.json" }',
      'src/a.ts': "// @angular-architects/native-federation\nloadRemoteModule('zzz', './X');",
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual(['mfe1']);
  });
});
