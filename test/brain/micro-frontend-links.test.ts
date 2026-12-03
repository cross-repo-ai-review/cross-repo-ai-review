import { describe, expect, it } from 'vitest';
import { assessImpact } from '../../src/brain/impact.js';
import { linkRepos, type LinkInput } from '../../src/brain/linker.js';
import type { ContractKind } from '../../src/extractors/contracts/contract.js';
import { contractId } from '../../src/extractors/contracts/ids.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../../src/extractors/core/pipeline-types.js';
import { scanFiles } from '../helpers/scan.js';

function app(repoId: string, name: string, packagePath = '.'): StoredExposedContract {
  return {
    contractId: contractId({ repoId, packagePath, kind: 'micro-frontend-app', name }),
    kind: 'micro-frontend-app',
    name,
    location: { path: 'src/main.js', line: 3 },
    signature: { lifecycles: ['mount', 'unmount'], framework: 'react', entry: 'src/main.js' },
    exposedVia: `single-spa:${name}`,
    confidence: 'high',
    signatureHash: 'sha256:test',
    packagePath,
    producedBy: 'micro-frontend-runtime@1.0.0',
  };
}

function registration(name: string, packagePath = '.', kind: ContractKind = 'micro-frontend-app') {
  return {
    kind,
    reference: { specifier: name, name: '*' },
    usages: [{ location: { path: 'src/root.js', line: 5 }, details: { loader: 'system-import' } }],
    confidence: 'high',
    evidence: 'register-application',
    packagePath,
    producedBy: 'micro-frontend-runtime@1.0.0',
  } as StoredConsumedContract;
}

const root = (...consumes: StoredConsumedContract[]): LinkInput => ({
  repoId: 'root-config',
  exposes: [],
  consumes,
});
const linksOf = (scans: LinkInput[]) => {
  const result = linkRepos(scans);
  return { result, links: result.repos.find((r) => r.repoId === 'root-config')?.consumes ?? [] };
};

describe('micro-frontend application links', () => {
  const navbar: LinkInput = {
    repoId: 'navbar',
    exposes: [app('navbar', '@acme/navbar')],
    consumes: [],
  };

  it('links a registration to the application a tracked repo provides under that name', () => {
    const { links, result } = linksOf([navbar, root(registration('@acme/navbar'))]);
    expect(links[0]).toMatchObject({
      link: 'linked',
      providerRepo: 'navbar',
      target: contractId({
        repoId: 'navbar',
        packagePath: '.',
        kind: 'micro-frontend-app',
        name: '@acme/navbar',
      }),
    });
    expect(result.problems).toEqual([]);
  });

  it('leaves an application nobody tracked provides as external', () => {
    const { links } = linksOf([navbar, root(registration('@acme/unknown'))]);
    expect(links[0]).toMatchObject({ link: 'external' });
    expect(links[0]?.target).toBeUndefined();
  });

  it('does not link an application to its own package, but to another package of the same repo', () => {
    const mono: LinkInput = {
      repoId: 'mono',
      exposes: [app('mono', '@acme/navbar', 'apps/navbar')],
      consumes: [
        registration('@acme/navbar', 'apps/navbar'),
        registration('@acme/navbar', 'apps/root'),
      ],
    };
    const [own, other] = linksOf([mono]).result.repos[0]?.consumes ?? [];
    expect(own?.link).toBe('external');
    expect(other).toMatchObject({ link: 'linked', providerRepo: 'mono' });
  });

  it('links the first repo by id and reports it when several provide one name', () => {
    const other: LinkInput = {
      repoId: 'a-navbar',
      exposes: [app('a-navbar', '@acme/navbar')],
      consumes: [],
    };
    const { links, result } = linksOf([navbar, other, root(registration('@acme/navbar'))]);
    expect(links[0]).toMatchObject({ link: 'linked', providerRepo: 'a-navbar' });
    expect(result.problems).toEqual([
      {
        repoId: 'root-config',
        specifier: '@acme/navbar',
        message:
          '@acme/navbar is provided by several tracked repos (a-navbar, navbar); linked to a-navbar',
      },
    ]);
  });

  it('ignores applications exposed another way, and other kinds under the same name', () => {
    const odd: LinkInput = {
      repoId: 'odd',
      exposes: [{ ...app('odd', '@acme/navbar'), exposedVia: 'other-tool:@acme/navbar' }],
      consumes: [],
    };
    expect(linksOf([odd, root(registration('@acme/navbar'))]).links[0]?.link).toBe('external');
    const pkg: LinkInput = {
      repoId: 'pkg',
      exposes: [
        { ...app('pkg', '@acme/navbar'), kind: 'component', exposedVia: 'single-spa:@acme/navbar' },
      ],
      consumes: [],
    };
    expect(linksOf([pkg, root(registration('@acme/navbar'))]).links[0]?.link).toBe('external');
  });

  it('picks the first package of a repo when several provide the name, whatever the order', () => {
    const b = app('mono', '@acme/navbar', 'apps/b');
    const a = app('mono', '@acme/navbar', 'apps/a');
    for (const exposes of [
      [b, a],
      [a, b],
    ]) {
      const { links } = linksOf([
        { repoId: 'mono', exposes, consumes: [] },
        root(registration('@acme/navbar')),
      ]);
      expect(links[0]?.target).toBe(a.contractId);
    }
  });

  it('gives the same links in any input order', () => {
    const z: LinkInput = {
      repoId: 'z-navbar',
      exposes: [app('z-navbar', '@acme/navbar')],
      consumes: [],
    };
    const r = root(registration('@acme/navbar'));
    expect(linkRepos([navbar, z, r])).toEqual(linkRepos([r, z, navbar]));
  });
});

describe('micro-frontend links over real scans', () => {
  const navbar = (exports: string) => ({
    'package.json': JSON.stringify({
      name: '@acme/navbar',
      version: '1.0.0',
      dependencies: { 'single-spa': '6.0.1', 'single-spa-react': '6.0.0' },
    }),
    'src/main.js': `import singleSpaReact from 'single-spa-react';\nconst lifecycles = singleSpaReact({});\n${exports}\n`,
  });
  const rootConfig = {
    'package.json': JSON.stringify({
      name: 'root-config',
      private: true,
      dependencies: { 'single-spa': '6.0.1' },
    }),
    'src/root.js':
      "import { registerApplication } from 'single-spa';\nregisterApplication({ name: '@acme/navbar', app: () => System.import('@acme/navbar'), activeWhen: '/' });\n",
    'src/index.ejs':
      '<script type="systemjs-importmap">{ "imports": { "@acme/navbar": "https://cdn/navbar.js" } }</script>',
  };

  it('links the root config to the application and breaks it when the application disappears', async () => {
    const before = await scanFiles(
      'navbar',
      navbar('export const { bootstrap, mount, unmount } = lifecycles;'),
    );
    const after = await scanFiles('navbar', navbar('export const helper = 1;'));
    const consumer = await scanFiles('root-config', rootConfig);
    const exposed = (r: typeof before) =>
      r.result.exposes.filter((e) => e.kind === 'micro-frontend-app');
    expect(exposed(before).map((e) => e.name)).toEqual(['@acme/navbar']);
    expect(exposed(after)).toEqual([]);

    const linked = linkRepos([
      { repoId: 'navbar', exposes: before.result.exposes, consumes: before.result.consumes },
      {
        repoId: 'root-config',
        exposes: consumer.result.exposes,
        consumes: consumer.result.consumes,
      },
    ]);
    const use = linked.repos
      .find((r) => r.repoId === 'root-config')
      ?.consumes.find((c) => c.kind === 'micro-frontend-app');
    expect(use).toMatchObject({ link: 'linked', providerRepo: 'navbar' });
    expect(use?.usages[0]?.details).toMatchObject({
      loader: 'system-import',
      url: 'https://cdn/navbar.js',
    });

    const gone = exposed(before)[0];
    const report = assessImpact(
      [
        {
          contractId: use?.target ?? '',
          kind: 'micro-frontend-app',
          name: '@acme/navbar',
          change: 'removed',
          severity: 'breaking',
          changes: [],
          ...(gone === undefined ? {} : { before: gone }),
        },
      ],
      () => [{ ...use, repo: 'root-config', version: 1 } as never],
    );
    expect(report.verdict).toBe('breaks-now');
    expect(
      report.changes.flatMap((c) =>
        c.consumers.flatMap((k) => k.usages.map((u) => `${u.line} ${u.reasons.join('|')}`)),
      ),
    ).toEqual(['2 @acme/navbar was removed']);
  });
});
