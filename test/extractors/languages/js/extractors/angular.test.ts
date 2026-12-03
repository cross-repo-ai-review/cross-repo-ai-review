import { describe, expect, it } from 'vitest';
import { diffSignature } from '../../../../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../../../../src/brain/documents.js';
import { assessImpact } from '../../../../../src/brain/impact.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['angular']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

function pkg(version: string): string {
  return `{ "name": "ui", "main": "index.ts", "dependencies": { "@angular/core": "${version}", "lib": "1.0.0" } }`;
}

/** The component class `Thing`, exported from the package entry. */
async function exposed(body: string, version = '^19.0.0', extra: Record<string, string> = {}) {
  const result = await scan({
    'package.json': pkg(version),
    'index.ts': "export { Thing } from './thing';",
    'thing.ts': `import { Component, Input, Output, EventEmitter, input, output, model } from '@angular/core';\n${body}`,
    ...extra,
  });
  const found = result.exposes.find((e) => e.name === 'Thing');
  if (found === undefined) throw new Error(`not exposed: ${JSON.stringify(result.problems)}`);
  return {
    ...found,
    signature: found.signature as Record<string, unknown>,
    problems: result.problems,
  };
}

const comp = (members: string, extra = "template: ''") =>
  `@Component({ selector: 'x-thing', ${extra} })\nexport class Thing {\n${members}\n}\n`;

/** The usage of the tag `acme-card` in a standalone page. */
async function used(template: string, version = '^19.0.0') {
  const result = await scan({
    'package.json': pkg(version),
    'page.ts': `import { Component } from '@angular/core';\nimport { CardComponent } from 'lib';\n@Component({ selector: 'app-page', standalone: true, imports: [CardComponent], template: \`\n${template}\n\` })\nexport class Page {}\n`,
  });
  const found = result.consumes.find((c) => c.reference.specifier === 'selector:acme-card');
  if (found === undefined) throw new Error(`not consumed: ${JSON.stringify(result.problems)}`);
  expect(found.usages).toHaveLength(1);
  return found.usages[0]?.details as Record<string, unknown>;
}

describe('angular dialects', () => {
  it.each([
    ['~12.2.0', 'decorators', 'high'],
    ['^16.2.0', 'standalone', 'high'],
    ['^17.0.0', 'standalone', 'high'],
    ['^17.1.0', 'signals', 'high'],
    ['^22.2.0', 'signals', 'high'],
    ['^23.0.0', 'signals', 'possible'],
  ])('reads Angular %s with the %s dialect', async (version, dialect, confidence) => {
    const found = await exposed(comp('@Input() a = 1;'), version);
    expect([found.dialect, found.confidence]).toEqual([dialect, confidence]);
  });

  it('lets syntax win: signal APIs and standalone: true over the declared version', async () => {
    expect((await exposed(comp('a = input(1);'), '~12.2.0')).dialect).toBe('signals');
    expect((await exposed(comp('@Input() a = 1;', 'standalone: true'), '~12.2.0')).dialect).toBe(
      'standalone',
    );
  });

  it('reports an untested major', async () => {
    const found = await exposed(comp(''), '^23.0.0');
    expect(found.problems).toContainEqual({ path: '.', message: 'angular 23: untested version' });
  });
});

describe('angular inputs and outputs', () => {
  it('reads @Input in all its forms', async () => {
    const found = await exposed(
      comp(
        [
          '@Input() plain: string;',
          '@Input() withDefault = 5;',
          '@Input({ required: true }) must!: number;',
          "@Input('alias') aliased = 1;",
          "@Input({ alias: 'other', required: true }) renamed!: boolean;",
          '@Input() set setter(v: string[]) {}',
        ].join('\n'),
      ),
    );
    expect(found.signature.props).toEqual([
      { name: 'alias', required: false, default: '1' },
      { name: 'must', required: true, type: 'number' },
      { name: 'other', required: true, type: 'boolean' },
      { name: 'plain', required: false, type: 'string' },
      { name: 'setter', required: false, type: 'string[]' },
      { name: 'withDefault', required: false, default: '5' },
    ]);
  });

  it('reads signal inputs, models and outputs', async () => {
    const found = await exposed(
      comp(
        [
          'a = input<string>();',
          'b = input.required<number>();',
          "c = input('x', { alias: 'cc' });",
          'd = model<boolean>(false);',
          'e = model.required<string>();',
          'f = output<number>();',
          "g = output({ alias: 'gg' });",
        ].join('\n'),
      ),
    );
    expect(found.signature.props).toEqual([
      { name: 'a', required: false, type: 'string' },
      { name: 'b', required: true, type: 'number' },
      { name: 'cc', required: false, default: "'x'" },
      { name: 'd', required: false, type: 'boolean', default: 'false' },
      { name: 'e', required: true, type: 'string' },
    ]);
    expect(found.signature.emits).toEqual([
      { name: 'dChange', payload: 'boolean' },
      { name: 'eChange', payload: 'string' },
      { name: 'f', payload: 'number' },
      { name: 'gg' },
    ]);
  });

  it('reads @Output, including aliases and void payloads', async () => {
    const found = await exposed(
      comp(
        [
          '@Output() a = new EventEmitter<string>();',
          "@Output('b2') b = new EventEmitter<void>();",
          '@Output() c = new EventEmitter();',
        ].join('\n'),
      ),
    );
    expect(found.signature.emits).toEqual([
      { name: 'a', payload: 'string' },
      { name: 'b2' },
      { name: 'c' },
    ]);
  });

  it('reads the options argument of input.required, and output() alone as the signals dialect', async () => {
    const found = await exposed(comp("a = input.required<string>({ alias: 'aa' });"), '^16.2.0');
    expect(found.signature.props).toEqual([{ name: 'aa', required: true, type: 'string' }]);
    expect((await exposed(comp('done = output<string>();'), '^16.2.0')).dialect).toBe('signals');
  });

  it('reads the decorator inputs and outputs lists with their aliases', async () => {
    const found = await exposed(comp('', "inputs: ['a', 'b: bb'], outputs: ['x', 'y: yy']"));
    expect(found.signature.props).toEqual([
      { name: 'a', required: false },
      { name: 'bb', required: false },
    ]);
    expect(found.signature.emits).toEqual([{ name: 'x' }, { name: 'yy' }]);
  });

  it('records the selector, and says inherited members are unknown', async () => {
    const found = await exposed(
      "class Base {}\n@Component({ selector: 'x-thing', template: '' })\nexport class Thing extends Base {}\n",
    );
    expect(found.signature).toMatchObject({ selector: 'x-thing', acceptsMoreProps: true });
  });

  it('exposes only components', async () => {
    const result = await scan({
      'package.json': pkg('^19.0.0'),
      'index.ts': "export { Plain, Service, Tip } from './x';",
      'x.ts':
        "export class Plain {}\n@Injectable({ providedIn: 'root' })\nexport class Service {}\n@Directive({ selector: '[tip]' })\nexport class Tip {}\n",
    });
    expect(result.exposes).toEqual([]);
  });
});

describe('angular content projection', () => {
  it('reads ng-content selectors as slots', async () => {
    const found = await exposed(
      comp(
        '',
        'template: `<ng-content select="[header]"></ng-content><ng-content select=".foot, my-tag"></ng-content><ng-content select="*"></ng-content><ng-content />`',
      ),
    );
    expect(found.signature.slots).toEqual([
      { name: '.foot' },
      { name: 'default' },
      { name: 'header' },
      { name: 'my-tag' },
    ]);
  });

  it('reads the template from templateUrl, and inside control flow', async () => {
    const found = await exposed(comp('', "templateUrl: './t.html'"), '^19.0.0', {
      't.html': '@if (a) { <ng-content select="[x]" /> } @else { <ng-content /> }',
    });
    expect(found.signature.slots).toEqual([{ name: 'default' }, { name: 'x' }]);
  });

  it('reports a missing template file and a template syntax error', async () => {
    const missing = await exposed(comp('', "templateUrl: './nope.html'"));
    expect(missing.problems).toContainEqual({
      path: 'thing.ts',
      message: 'Template ./nope.html could not be read',
    });
    const broken = await exposed(comp('', "templateUrl: './t.html'"), '^19.0.0', {
      't.html': '<div [x=',
    });
    expect(
      broken.problems.some((p) => p.path === 't.html' && /Syntax error at 1:/.test(p.message)),
    ).toBe(true);
  });

  it('reports template error lines as lines of the component file for inline templates', async () => {
    const found = await exposed(comp('', 'template: `\n<div [x=`'));
    expect(
      found.problems.some((p) => p.path === 'thing.ts' && /Syntax error at 3:/.test(p.message)),
    ).toBe(true);
  });
});

describe('angular component uses', () => {
  it('reads inputs, outputs and static attributes of a use', async () => {
    const details = await used(
      '<acme-card [title]="t" kind="primary" class="c" id="i" (selected)="f($event)" [(open)]="o" *ngIf="ok" />',
    );
    expect(details).toEqual({
      props: ['kind', 'open', 'title'],
      events: ['openChange', 'selected'],
      slots: [],
    });
  });

  it('reads what a use projects: default content, tags, attributes and classes', async () => {
    expect(await used('<acme-card>text</acme-card>')).toMatchObject({ slots: ['default'] });
    expect(
      await used(
        '<acme-card><h1 header class="a b">x</h1><footer-bar [actions]="x" /></acme-card>',
      ),
    ).toMatchObject({
      slots: ['.a', '.b', 'actions', 'default', 'footer-bar', 'h1', 'header'],
    });
  });

  it('finds a use inside control flow and nested elements', async () => {
    const result = await scan({
      'package.json': pkg('^19.0.0'),
      'page.ts':
        "import { CardComponent } from 'lib';\n@Component({ selector: 'p-x', standalone: true, imports: [CardComponent], template: `<div>@for (a of xs; track a) { <acme-card [a]=\"a\" /> }</div>` })\nexport class Page {}\n",
    });
    expect(result.consumes[0]?.usages).toHaveLength(1);
  });

  it('reports each custom tag once per package, with every use under it', async () => {
    const result = await scan({
      'package.json': pkg('^19.0.0'),
      'page.ts':
        "@Component({ selector: 'p-x', standalone: true, template: `<acme-card></acme-card><a-card /><acme-card /><x-list></x-list><div></div><ng-container></ng-container>` })\nexport class Page {}\n",
    });
    expect(
      result.consumes.map((c) => [
        c.reference.specifier,
        c.reference.name,
        c.usages.length,
        c.confidence,
        c.evidence,
      ]),
    ).toEqual([
      ['selector:a-card', '*', 1, 'high', 'template-usage'],
      ['selector:acme-card', '*', 2, 'high', 'template-usage'],
      ['selector:x-list', '*', 1, 'high', 'template-usage'],
    ]);
  });

  it('does not report tags the package declares, ng- tags, standard hyphenated tags or plain html', async () => {
    const result = await scan({
      'package.json': pkg('^19.0.0'),
      'local.ts':
        "@Component({ selector: 'app-local', template: '' })\nexport class Local {}\n@Directive({ selector: 'app-x[kind], [appTip], .cls, app-multi, app-two' })\nexport class Tip {}\n",
      'page.ts':
        "@Component({ selector: 'p-x', standalone: true, template: `<app-local></app-local><app-x></app-x><app-multi></app-multi><app-two></app-two><ng-container></ng-container><annotation-xml></annotation-xml><app-tip></app-tip><lib-thing></lib-thing>` })\nexport class Page {}\n",
    });
    expect(result.consumes.map((c) => c.reference.specifier)).toEqual([
      'selector:app-tip',
      'selector:lib-thing',
    ]);
  });

  it('maps lines of an external template file to that file', async () => {
    const result = await scan({
      'package.json': pkg('^19.0.0'),
      'page.ts':
        "import { CardComponent } from 'lib';\n@Component({ selector: 'p-x', standalone: true, imports: [CardComponent], templateUrl: './p.html' })\nexport class Page {}\n",
      'p.html': '<div></div>\n<acme-card a="1" />',
    });
    expect(
      result.consumes[0]?.usages.map((u) => [u.location.path, u.location.line, u.snippet]),
    ).toEqual([['p.html', 2, '<acme-card a="1" />']]);
  });

  it('keeps at most 500 uses of one component', async () => {
    const result = await scan({
      'package.json': pkg('^19.0.0'),
      'page.ts': `import { CardComponent } from 'lib';\n@Component({ selector: 'p-x', standalone: true, imports: [CardComponent], template: \`${'<acme-card />\n'.repeat(520)}\` })\nexport class Page {}\n`,
    });
    expect(result.consumes[0]?.usages).toHaveLength(500);
  });
});

describe('angular contracts through diff and impact', () => {
  const base = comp(
    '@Input() label!: string;\n@Output() save = new EventEmitter<number>();',
    'template: \'<ng-content></ng-content><ng-content select="[footer]"></ng-content>\'',
  );
  const head = comp(
    '@Input() label!: string;\n@Input({ required: true }) tone!: string;',
    "template: '<ng-content></ng-content>'",
  );

  it('breaks the call sites that use what the provider removed', async () => {
    const before = await exposed(base);
    const after = await exposed(head);
    const changes = diffSignature(before.signature, after.signature);
    const consumer = await scan({
      'package.json': pkg('^19.0.0'),
      'page.ts':
        'import { CardComponent } from \'lib\';\n@Component({ selector: \'p-x\', standalone: true, imports: [CardComponent], template: `\n<acme-card label="a" tone="x" (save)="f()"><b footer>f</b></acme-card>\n<acme-card label="b" tone="y">text</acme-card>\n<acme-card label="c" />\n` })\nexport class Page {}\n',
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
      '5 breaks-now does not pass prop tone, which is now required',
    ]);
  });
});
