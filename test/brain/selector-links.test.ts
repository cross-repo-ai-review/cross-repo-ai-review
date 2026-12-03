import { describe, expect, it } from 'vitest';
import { diffSignature } from '../../src/brain/diff.js';
import { assessImpact } from '../../src/brain/impact.js';
import { linkRepos, type LinkInput } from '../../src/brain/linker.js';
import type { ContractKind } from '../../src/extractors/contracts/contract.js';
import { contractId } from '../../src/extractors/contracts/ids.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../../src/extractors/core/pipeline-types.js';
import { scanFiles } from '../helpers/scan.js';

function exposed(
  repoId: string,
  kind: ContractKind,
  name: string,
  exposedVia: string,
  signature: StoredExposedContract['signature'],
  packagePath = '.',
): StoredExposedContract {
  return {
    contractId: contractId({ repoId, packagePath, kind, name }),
    kind,
    name,
    location: { path: 'src/index.ts', line: 1 },
    signature,
    exposedVia,
    confidence: 'high',
    signatureHash: 'sha256:test',
    packagePath,
    producedBy: 'test@1.0.0',
  };
}

const component = (
  repoId: string,
  name: string,
  selector: unknown,
  via = 'package:@acme/ui',
  path = '.',
) => exposed(repoId, 'component', name, via, { props: [], selector } as never, path);

const npmPackage = (repoId: string, name: string, version = '2.0.0', path = '.') =>
  exposed(repoId, 'package', name, `npm:${name}`, { version }, path);

function tagUse(tag: string, packagePath = '.'): StoredConsumedContract {
  return {
    kind: 'component',
    reference: { specifier: `selector:${tag}`, name: '*' },
    usages: [{ location: { path: 'src/app.html', line: 4 }, details: { props: [] } }],
    confidence: 'high',
    evidence: 'template-usage',
    packagePath,
    producedBy: 'angular@1.1.0',
  };
}

function dependency(name: string, range: string, packagePath = '.'): StoredConsumedContract {
  return {
    kind: 'package',
    reference: { specifier: name, name: '*' },
    usages: [
      { location: { path: 'package.json', line: 5 }, details: { range, group: 'dependencies' } },
    ],
    confidence: 'high',
    evidence: 'manifest',
    packagePath,
    producedBy: 'npm-package@1.1.0',
  };
}

const UI: LinkInput = {
  repoId: 'ui-lib',
  exposes: [npmPackage('ui-lib', '@acme/ui'), component('ui-lib', 'CardComponent', 'acme-card')],
  consumes: [],
};
const app = (...consumes: StoredConsumedContract[]): LinkInput => ({
  repoId: 'app',
  exposes: [],
  consumes,
});

function linkOf(scans: LinkInput[], repoId = 'app') {
  const result = linkRepos(scans);
  const repo = result.repos.find((r) => r.repoId === repoId);
  return { result, links: repo?.consumes ?? [] };
}

describe('selector links', () => {
  it('links a tag to the component some tracked repo registers under it', () => {
    const { links, result } = linkOf([UI, app(tagUse('acme-card'))]);
    expect(links[0]).toMatchObject({
      link: 'linked',
      providerRepo: 'ui-lib',
      target: contractId({
        repoId: 'ui-lib',
        packagePath: '.',
        kind: 'component',
        name: 'CardComponent',
      }),
    });
    expect(result.problems).toEqual([]);
  });

  it('leaves a tag nobody tracked registers as external', () => {
    const { links } = linkOf([UI, app(tagUse('mat-button'))]);
    expect(links[0]).toMatchObject({ link: 'external' });
    expect(links[0]?.target).toBeUndefined();
  });

  it('ignores selectors on anything but components, and selectors that are not text', () => {
    const scans = [
      {
        repoId: 'x',
        exposes: [
          exposed('x', 'function', 'f', 'package:x', { selector: 'acme-card' }),
          component('x', 'B', 42),
          component('x', 'C', ''),
          component('x', 'D', undefined),
        ],
        consumes: [],
      },
      app(tagUse('acme-card')),
    ];
    expect(linkOf(scans).links[0]?.link).toBe('external');
  });

  it('does not link a package to its own component, but links another package of the same repo', () => {
    const mono: LinkInput = {
      repoId: 'mono',
      exposes: [
        component('mono', 'CardComponent', 'acme-card', 'package:@acme/ui', 'libs/ui'),
        npmPackage('mono', '@acme/ui', '2.0.0', 'libs/ui'),
      ],
      consumes: [tagUse('acme-card', 'libs/ui'), tagUse('acme-card', 'apps/web')],
    };
    const [own, other] = linkOf([mono], 'mono').links;
    expect(own?.link).toBe('external');
    expect(other).toMatchObject({ link: 'linked', providerRepo: 'mono' });
  });

  it('takes the version range from the consumer dependency on the provider package', () => {
    const inRange = linkOf([UI, app(dependency('@acme/ui', '^2.0.0'), tagUse('acme-card'))]).links;
    expect(inRange.find((c) => c.reference.specifier === 'selector:acme-card')?.inRange).toBe(true);
    const pinned = linkOf([UI, app(dependency('@acme/ui', '^1.0.0'), tagUse('acme-card'))]).links;
    expect(pinned.find((c) => c.reference.specifier === 'selector:acme-card')?.inRange).toBe(false);
    const undeclared = linkOf([UI, app(tagUse('acme-card'))]).links;
    expect(undeclared[0]?.inRange).toBeUndefined();
  });

  describe('when several repos register one tag', () => {
    const other: LinkInput = {
      repoId: 'a-other',
      exposes: [
        npmPackage('a-other', '@other/ui'),
        component('a-other', 'OtherCard', 'acme-card', 'package:@other/ui'),
      ],
      consumes: [],
    };

    it('narrows to the providers whose package the consumer declares, without a problem', () => {
      const { links, result } = linkOf([
        UI,
        other,
        app(dependency('@acme/ui', '^2.0.0'), tagUse('acme-card')),
      ]);
      const link = links.find((c) => c.reference.specifier === 'selector:acme-card');
      expect(link).toMatchObject({ link: 'linked', providerRepo: 'ui-lib' });
      expect(result.problems).toEqual([]);
    });

    it('links the first by repo id and reports it when the dependencies cannot decide', () => {
      const { links, result } = linkOf([UI, other, app(tagUse('acme-card'))]);
      expect(links[0]).toMatchObject({ link: 'linked', providerRepo: 'a-other' });
      expect(result.problems).toEqual([
        {
          repoId: 'app',
          specifier: 'selector:acme-card',
          message:
            '<acme-card> is registered by several tracked repos (a-other, ui-lib); linked to a-other',
        },
      ]);
    });

    it('reports it once per tag, however many uses and packages', () => {
      const scan: LinkInput = {
        repoId: 'app',
        exposes: [],
        consumes: [tagUse('acme-card'), tagUse('acme-card', 'apps/b')],
      };
      expect(linkOf([UI, other, scan]).result.problems).toHaveLength(1);
    });

    it('declares both providers a dependency: still unclear, still reported', () => {
      const { result } = linkOf([
        UI,
        other,
        app(
          dependency('@acme/ui', '^2.0.0'),
          dependency('@other/ui', '^2.0.0'),
          tagUse('acme-card'),
        ),
      ]);
      expect(result.problems).toHaveLength(1);
    });
  });

  it('counts a component reachable through two public modules once', () => {
    const twice: LinkInput = {
      repoId: 'ui-lib',
      exposes: [
        component('ui-lib', 'CardComponent', 'acme-card', 'package:@acme/ui'),
        component('ui-lib', './cards#CardComponent', 'acme-card', 'package:@acme/ui/cards'),
      ],
      consumes: [],
    };
    const { result } = linkOf([twice, app(tagUse('acme-card'))]);
    expect(result.problems).toEqual([]);
  });

  it('targets the first contract id when one component is reachable twice, whatever the order', () => {
    const first = component(
      'ui-lib',
      './cards#CardComponent',
      'acme-card',
      'package:@acme/ui/cards',
    );
    const second = component('ui-lib', 'CardComponent', 'acme-card', 'package:@acme/ui');
    const expected = [first, second].map((c) => c.contractId).sort()[0];
    for (const exposes of [
      [first, second],
      [second, first],
    ]) {
      const { links } = linkOf([
        { repoId: 'ui-lib', exposes, consumes: [] },
        app(tagUse('acme-card')),
      ]);
      expect(links[0]?.target).toBe(expected);
    }
  });

  it('reads the range from the package of the provider repo, not another repo with that name', () => {
    const impostor: LinkInput = {
      repoId: 'a-first',
      exposes: [npmPackage('a-first', '@acme/ui', '1.0.0')],
      consumes: [],
    };
    const { links } = linkOf([
      impostor,
      UI,
      app(dependency('@acme/ui', '^2.0.0'), tagUse('acme-card')),
    ]);
    expect(links.find((c) => c.reference.specifier === 'selector:acme-card')?.inRange).toBe(true);
  });

  it('does not link an empty tag', () => {
    const scans = [
      { repoId: 'x', exposes: [component('x', 'A', '')], consumes: [] },
      app(tagUse('')),
    ];
    expect(linkOf(scans).links[0]?.link).toBe('external');
  });

  it('gives the same links in any input order', () => {
    const a = { ...UI };
    const b: LinkInput = {
      repoId: 'z-other',
      exposes: [component('z-other', 'Z', 'acme-card', 'package:z')],
      consumes: [],
    };
    const c = app(tagUse('acme-card'));
    expect(linkRepos([a, b, c])).toEqual(linkRepos([c, b, a]));
  });
});

describe('selector links over real scans', () => {
  const library = (outputs: string, slots: string) => ({
    'package.json':
      '{ "name": "@acme/cards", "version": "3.1.0", "main": "src/index.ts", "dependencies": { "@angular/core": "^19.0.0" } }',
    'src/index.ts': "export { CardComponent } from './card.component';",
    'src/card.component.ts': `import { Component, Output, EventEmitter, input } from '@angular/core';
@Component({ selector: 'acme-card', standalone: true, template: '${slots}' })
export class CardComponent {
  title = input.required<string>();
  ${outputs}
}
`,
  });
  // An NgModule application: it imports a module, never the component class, and uses the tag.
  const application = {
    'package.json':
      '{ "name": "shop", "private": true, "dependencies": { "@angular/core": "^17.0.0", "@acme/cards": "^3.0.0" } }',
    'src/app.module.ts':
      "import { NgModule } from '@angular/core';\nimport { CardsModule } from '@acme/cards';\n@NgModule({ imports: [CardsModule] })\nexport class AppModule {}\n",
    'src/app.component.ts':
      'import { Component } from \'@angular/core\';\n@Component({ selector: \'app-root\', template: `\n<acme-card title="a" (picked)="go($event)"><b footer>f</b></acme-card>\n<acme-card title="b"></acme-card>\n` })\nexport class AppComponent {}\n',
  };

  it('links a use through an NgModule import and breaks it when the provider drops an output', async () => {
    const before = await scanFiles(
      'cards',
      library(
        '@Output() picked = new EventEmitter<string>();',
        '<ng-content></ng-content><ng-content select="[footer]"></ng-content>',
      ),
    );
    const after = await scanFiles('cards', library('', '<ng-content></ng-content>'));
    const consumer = await scanFiles('shop', application);
    const scans: LinkInput[] = [
      { repoId: 'cards', exposes: before.result.exposes, consumes: before.result.consumes },
      { repoId: 'shop', exposes: consumer.result.exposes, consumes: consumer.result.consumes },
    ];
    const linked = linkRepos(scans);
    const use = linked.repos
      .find((r) => r.repoId === 'shop')
      ?.consumes.find((c) => c.reference.specifier === 'selector:acme-card');
    expect(use).toMatchObject({ link: 'linked', providerRepo: 'cards', inRange: true });
    expect(use?.usages).toHaveLength(2);

    const component = (r: typeof before) =>
      r.result.exposes.find((e) => e.name === 'CardComponent' && e.kind === 'component');
    const changes = diffSignature(component(before)?.signature, component(after)?.signature);
    const entry = { ...use, repo: 'shop', version: 1 } as never;
    const report = assessImpact(
      [
        {
          contractId: use?.target ?? '',
          kind: 'component',
          name: 'CardComponent',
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
      '3 breaks-now fills slot footer, which was removed | listens to picked, which is no longer emitted',
    ]);
  });
});
