import { describe, expect, it } from 'vitest';
import { linkRepos, resolveReference, type LinkInput } from '../../src/brain/linker.js';
import type { ContractKind } from '../../src/extractors/contracts/contract.js';
import { contractId } from '../../src/extractors/contracts/ids.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../../src/extractors/core/pipeline-types.js';
import { mfeHost, mfeRemote, scanFiles } from '../helpers/scan.js';

function exposed(
  repoId: string,
  kind: ContractKind,
  name: string,
  exposedVia: string,
  signature?: StoredExposedContract['signature'],
  packagePath = '.',
): StoredExposedContract {
  return {
    contractId: contractId({ repoId, packagePath, kind, name }),
    kind,
    name,
    location: { path: 'src/index.js', line: 1 },
    ...(signature === undefined ? {} : { signature }),
    exposedVia,
    confidence: 'high',
    signatureHash: 'sha256:test',
    packagePath,
    producedBy: 'test@1.0.0',
  };
}

function consumed(
  kind: ContractKind,
  specifier: string,
  name: string,
  details?: StoredConsumedContract['usages'][number]['details'],
  packagePath = '.',
): StoredConsumedContract {
  return {
    kind,
    reference: { specifier, name },
    usages: [
      { location: { path: 'src/app.js', line: 3 }, ...(details === undefined ? {} : { details }) },
    ],
    confidence: 'high',
    evidence: 'static-import',
    packagePath,
    producedBy: 'test@1.0.0',
  };
}

/** A host whose federation `name` is `shell` (not its repo name), exposing `./ui`. */
const HOST: LinkInput = {
  repoId: 'host-repo',
  exposes: [
    exposed('host-repo', 'federation-module', './ui', 'module-federation:shell', {
      container: 'shell',
      exports: ['Button', 'formatPrice'],
    }),
    exposed('host-repo', 'component', './ui#Button', 'module-federation:shell'),
    exposed('host-repo', 'function', './ui#Button', 'module-federation:shell'),
  ],
  consumes: [],
};

const remoteOf = (...consumes: StoredConsumedContract[]): LinkInput => ({
  repoId: 'cart',
  exposes: [],
  consumes: [consumed('federation-module', 'shell', '*', { alias: 'host' }), ...consumes],
});

function linksOf(scans: LinkInput[], repoId: string) {
  return linkRepos(scans).repos.find((r) => r.repoId === repoId)?.consumes ?? [];
}

describe('linkRepos: Module Federation', () => {
  it('follows the remote alias to the container name read from the config, not the repo name', () => {
    const [remote, component, value] = linksOf(
      [
        HOST,
        remoteOf(
          consumed('component', 'host/ui', 'Button'),
          consumed('value', 'host/ui', 'Button'),
        ),
      ],
      'cart',
    );
    expect(remote).toMatchObject({ link: 'linked', providerRepo: 'host-repo' });
    expect(remote?.target).toBeUndefined();
    expect(component).toMatchObject({ link: 'linked', target: 'host-repo:component:./ui#Button' });
    // No `value` contract: the kinds' order decides, and a component comes first.
    expect(value?.target).toBe('host-repo:component:./ui#Button');
  });

  it('links an export with no contract of its own to its module, and flags a name that is gone', () => {
    const [, helper, gone, module, renamed] = linksOf(
      [
        HOST,
        remoteOf(
          consumed('function', 'host/ui', 'formatPrice'),
          consumed('function', 'host/ui', 'toast'),
          consumed('federation-module', 'shell', './ui', { alias: 'host', members: ['Button'] }),
          consumed('federation-module', 'shell', './widgets', { alias: 'host', members: ['X'] }),
        ),
      ],
      'cart',
    );
    expect(helper).toMatchObject({ link: 'linked', target: 'host-repo:federation-module:./ui' });
    expect(gone).toMatchObject({ link: 'missing', providerRepo: 'host-repo' });
    expect(gone?.target).toBeUndefined();
    expect(module).toMatchObject({ link: 'linked', target: 'host-repo:federation-module:./ui' });
    expect(renamed).toMatchObject({ link: 'missing', providerRepo: 'host-repo' });
  });

  it('keeps a remote that no tracked repo provides as external', () => {
    const [remote, use] = linksOf(
      [
        HOST,
        {
          repoId: 'cart',
          exposes: [],
          consumes: [
            consumed('federation-module', 'payments', '*', { alias: 'pay' }),
            consumed('component', 'pay/Checkout', 'Checkout'),
          ],
        },
      ],
      'cart',
    );
    expect(remote?.link).toBe('external');
    expect(use?.link).toBe('external');
  });
});

describe('linkRepos: npm packages', () => {
  const ui: LinkInput = {
    repoId: 'design-system',
    exposes: [
      exposed('design-system', 'package', '@acme/ui', 'npm:@acme/ui', { version: '2.3.0' }),
      exposed('design-system', 'component', 'Button', 'package:@acme/ui'),
      exposed('design-system', 'function', './icons#Star', 'package:@acme/ui/icons'),
    ],
    consumes: [],
  };
  const app = (range: string, ...consumes: StoredConsumedContract[]): LinkInput => ({
    repoId: 'app',
    exposes: [],
    consumes: [consumed('package', '@acme/ui', '*', { group: 'dependencies', range }), ...consumes],
  });

  it('links a dependency to the package and checks its range against the current version', () => {
    expect(linksOf([ui, app('^2.1.0')], 'app')[0]).toMatchObject({
      link: 'linked',
      target: 'design-system:package:@acme/ui',
      inRange: true,
    });
    expect(linksOf([ui, app('^1.4.0')], 'app')[0]?.inRange).toBe(false);
    // The declared range is kept with the verdict, so a PR that changes the version can be judged again.
    expect(linksOf([ui, app('^1.4.0')], 'app')[0]?.range).toBe('^1.4.0');
    expect(linksOf([ui, app('latest')], 'app')[0]).not.toHaveProperty('range');
    expect(linksOf([ui, app('workspace:*')], 'app')[0]?.inRange).toBe(true);
    expect(linksOf([ui, app('latest')], 'app')[0]).not.toHaveProperty('inRange');
  });

  it('links imports from the root and from subpaths, and carries the range to them', () => {
    const [, button, star, gone, other] = linksOf(
      [
        ui,
        app(
          '^1.0.0',
          consumed('component', '@acme/ui', 'Button'),
          consumed('function', '@acme/ui/icons', 'Star'),
          consumed('function', '@acme/ui', 'Removed'),
          consumed('function', '@acme/ui/forms', 'Field'),
        ),
      ],
      'app',
    );
    expect(button).toMatchObject({ target: 'design-system:component:Button', inRange: false });
    expect(star?.target).toBe('design-system:function:./icons#Star');
    expect(gone).toMatchObject({ link: 'missing', providerRepo: 'design-system' });
    // Nothing was read from `./forms`, so there is nothing to check the name against.
    expect(other).toMatchObject({ link: 'linked', target: 'design-system:package:@acme/ui' });
  });

  it('keeps third-party packages external', () => {
    const [dep, use] = linksOf(
      [
        ui,
        {
          repoId: 'app',
          exposes: [],
          consumes: [
            consumed('package', 'react', '*', { range: '^19.0.0' }),
            consumed('function', 'react', 'useState'),
          ],
        },
      ],
      'app',
    );
    expect(dep?.link).toBe('external');
    expect(use?.link).toBe('external');
  });

  it('never links a package to itself, but links packages of the same monorepo', () => {
    const mono: LinkInput = {
      repoId: 'mono',
      exposes: [
        exposed('mono', 'package', 'core', 'npm:core', { version: '1.0.0' }, 'packages/core'),
      ],
      consumes: [
        consumed('package', 'core', '*', { range: 'workspace:*' }, 'packages/core'),
        consumed('package', 'core', '*', { range: 'workspace:*' }, 'apps/web'),
      ],
    };
    const [self, sibling] = linksOf([mono], 'mono');
    expect(self?.link).toBe('external');
    expect(sibling).toMatchObject({ link: 'linked', target: 'mono:packages/core:package:core' });
  });

  it('reports a name claimed by several repos once, and links the first by repo id', () => {
    const fork: LinkInput = {
      repoId: 'a-fork',
      exposes: [exposed('a-fork', 'package', '@acme/ui', 'npm:@acme/ui', { version: '9.0.0' })],
      consumes: [],
    };
    const result = linkRepos([
      ui,
      fork,
      app('^2.0.0', consumed('component', '@acme/ui', 'Button')),
    ]);
    const consumes = result.repos.find((r) => r.repoId === 'app')?.consumes ?? [];
    expect(consumes.map((c) => c.providerRepo)).toEqual(['a-fork', 'a-fork']);
    expect(result.problems).toEqual([
      {
        repoId: 'app',
        specifier: '@acme/ui',
        message:
          '@acme/ui is provided by several tracked repos (a-fork, design-system); linked to a-fork',
      },
    ]);
  });
});

describe('linkRepos: output', () => {
  it('counts every status and gives the same result in any input order', () => {
    const scans = [
      HOST,
      remoteOf(consumed('function', 'host/ui', 'toast'), consumed('package', 'lodash', '*')),
    ];
    const result = linkRepos(scans);
    expect(result.counts).toEqual({ linked: 1, missing: 1, external: 1 });
    expect(linkRepos([...scans].reverse())).toEqual(result);
  });
});

describe('linkRepos: with the extractors', () => {
  async function scan(repoId: string, files: Record<string, string>): Promise<LinkInput> {
    const { result } = await scanFiles(repoId, files);
    return { repoId, exposes: result.exposes, consumes: result.consumes };
  }

  it('links a remote that imports a component from the host, and flags one it no longer exposes', async () => {
    const host = await scan('host', mfeHost(['Button']));
    const remote = await scan('cart', mfeRemote('cart', ['Button', 'Gone']));
    const consumes =
      linkRepos([host, remote]).repos.find((r) => r.repoId === 'cart')?.consumes ?? [];
    const link = (name: string, producedBy: string) =>
      consumes.find((c) => c.reference.name === name && c.producedBy.startsWith(producedBy));
    expect(link('Button', 'react')).toMatchObject({
      link: 'linked',
      target: 'host:component:./ui#Button',
      providerRepo: 'host',
    });
    expect(link('Gone', 'react')).toMatchObject({ link: 'missing', providerRepo: 'host' });
    expect(link('*', 'module-federation')).toMatchObject({ link: 'linked', providerRepo: 'host' });
  });
});

describe('resolveReference', () => {
  it('reaches every container by its own name, and prefers the asked kind', () => {
    expect(resolveReference([HOST], { specifier: 'shell/ui', name: 'Button' })).toEqual({
      link: 'linked',
      target: 'host-repo:component:./ui#Button',
      providerRepo: 'host-repo',
    });
    expect(
      resolveReference([HOST], { specifier: 'shell/ui', name: 'Button', kind: 'function' }).target,
    ).toBe('host-repo:function:./ui#Button');
    expect(resolveReference([HOST], { specifier: 'shell/ui' }).target).toBe(
      'host-repo:federation-module:./ui',
    );
  });

  it('says when the provider no longer exposes the name, and when nothing provides it', () => {
    expect(resolveReference([HOST], { specifier: 'shell/ui', name: 'Gone' })).toEqual({
      link: 'missing',
      providerRepo: 'host-repo',
    });
    expect(resolveReference([HOST], { specifier: 'host/ui', name: 'Button' }).link).toBe(
      'external',
    );
  });
});
