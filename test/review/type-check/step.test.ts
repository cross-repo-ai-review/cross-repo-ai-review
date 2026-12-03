import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChangeImpact, ImpactReport } from '../../../src/brain/impact.js';
import { readPackageFiles } from '../../../src/review/type-check/files.js';
import { verifyWithTypes, type TypeCheckSettings } from '../../../src/review/type-check/step.js';
import { checkTypes } from '../../../src/review/type-check/typescript.js';
import { renderSummary } from '../../../src/review/comments.js';

const ui = (sizes: string) => `export function Button(p: { size: ${sizes} }) { return null; }\n`;
let root: string;
const dirs: Record<string, string> = {};

async function tree(name: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(root, name);
  for (const [p, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await writeFile(path.join(dir, p), text);
  }
  return dir;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'type-check-step-'));
  const manifest = '{ "name": "@acme/ui", "main": "dist/index.js" }';
  dirs.base = await tree('base', {
    'ui/package.json': manifest,
    'ui/src/index.ts': ui(`'s' | 'lg'`),
  });
  dirs.head = await tree('head', { 'ui/package.json': manifest, 'ui/src/index.ts': ui(`'s'`) });
  const page = `import { Button } from '@acme/ui';\nexport const A = () => <Button size="lg" />;\nexport const B = () => <Button size="s" />;\n`;
  dirs.shop = await tree('shop', { 'web/src/page.tsx': page, 'web/package.json': '{}' });
  dirs.blog = await tree('blog', { 'src/page.tsx': page });
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const usage = (p: string, line: number) => ({
  path: p,
  line,
  verdict: 'at-risk' as const,
  reasons: ['passes prop size, whose type changed'],
});
const change = (
  consumers: ChangeImpact['consumers'],
  kind: ChangeImpact['kind'] = 'component',
): ChangeImpact => ({
  contractId: 'ui-lib:ui:component:Button',
  kind,
  name: 'Button',
  change: 'changed',
  severity: 'risky',
  changes: [],
  consumers,
});
const report = (...changes: ChangeImpact[]): ImpactReport => ({
  verdict: 'at-risk',
  counts: { 'breaks-now': 0, 'breaks-on-upgrade': 0, 'at-risk': 2, 'breaks-tests': 0 },
  changes,
});
const shop = (inRange?: boolean) => ({
  repo: 'shop',
  packagePath: 'web',
  version: 1,
  verdict: 'at-risk' as const,
  usages: [usage('web/src/page.tsx', 2), usage('web/src/page.tsx', 3)],
  ...(inRange === undefined ? {} : { inRange }),
});
const blog = {
  repo: 'blog',
  packagePath: '.',
  version: 1,
  verdict: 'at-risk' as const,
  usages: [usage('src/page.tsx', 2)],
};
const settings = (over: Partial<TypeCheckSettings> = {}): TypeCheckSettings => ({
  enabled: true,
  excludeRepos: [],
  maxConsumers: 10,
  totalMs: 300_000,
  limits: { timeoutMs: 60_000, memoryMb: 512 },
  ...over,
});

async function run(r: ImpactReport, s: TypeCheckSettings, missing: string[] = []) {
  const disposed: string[] = [];
  const out = await verifyWithTypes(
    r,
    {
      providerRepo: 'ui-lib',
      headDir: dirs.head ?? '',
      baseDir: () => Promise.resolve(dirs.base),
      providerContracts: [
        {
          contractId: 'ui-lib:ui:component:Button',
          kind: 'component',
          name: 'Button',
          packagePath: 'ui',
        },
        {
          contractId: 'ui-lib:ui:package:@acme/ui',
          kind: 'package',
          name: '@acme/ui',
          packagePath: 'ui',
          exposedVia: 'npm:@acme/ui',
        },
      ],
    },
    {
      settings: () => s,
      consumerCheckout: (repo) =>
        Promise.resolve(
          missing.includes(repo) || dirs[repo] === undefined
            ? undefined
            : {
                dir: dirs[repo] ?? '',
                sha: 'x',
                url: `https://git.example/${repo}`,
                dispose: () => {
                  disposed.push(repo);
                  return Promise.resolve();
                },
              },
        ),
      check: (input) => Promise.resolve(checkTypes(input)),
    },
  );
  return { ...out, disposed };
}
const verdicts = (r: ImpactReport) =>
  r.changes.flatMap((c) =>
    c.consumers.flatMap((k) =>
      k.usages.map(
        (u) => `${k.repo} ${u.path}:${String(u.line)} ${u.verdict}${u.verified ? ' verified' : ''}`,
      ),
    ),
  );

describe('the type-check step of a review', () => {
  it('turns a use the compiler confirms into a verified break, leaves the rest at risk, and counts again', async () => {
    const out = await run(report(change([shop()])), settings());
    expect(verdicts(out.report)).toEqual([
      'shop web/src/page.tsx:2 breaks-now verified',
      'shop web/src/page.tsx:3 at-risk',
    ]);
    expect(out.report.verdict).toBe('breaks-now');
    expect(out.report.counts).toMatchObject({ 'breaks-now': 1, 'at-risk': 1 });
    expect(out.report.changes[0]?.consumers[0]?.verdict).toBe('breaks-now');
    expect(out.report.changes[0]?.consumers[0]?.usages[0]?.reasons.at(-1)).toMatch(
      /^the TypeScript compiler confirms it: TS2322/,
    );
    expect(out.summary).toEqual({ checked: 2, confirmed: 1, notChecked: 0 });
    expect(out.disposed).toEqual(['shop']);
  });

  it('makes a confirmed break of a consumer out of range a break on upgrade', async () => {
    const out = await run(report(change([shop(false)])), settings());
    expect(verdicts(out.report)[0]).toBe('shop web/src/page.tsx:2 breaks-on-upgrade verified');
  });

  it('does nothing when off or for a repo left out, and says so', async () => {
    const off = await run(report(change([shop()])), settings({ enabled: false }));
    expect(off.summary).toEqual({ checked: 0, confirmed: 0, notChecked: 2, off: 'disabled' });
    expect(verdicts(off.report)).toEqual([
      'shop web/src/page.tsx:2 at-risk',
      'shop web/src/page.tsx:3 at-risk',
    ]);
    const provider = await run(report(change([shop()])), settings({ excludeRepos: ['ui-lib'] }));
    expect(provider.summary.off).toBe('excluded');
    const consumer = await run(
      report(change([shop(), blog])),
      settings({ excludeRepos: ['shop'] }),
    );
    expect(consumer.summary).toEqual({ checked: 1, confirmed: 1, notChecked: 2 });
  });

  it('keeps to the consumer budget and counts what it could not clone', async () => {
    const budget = await run(report(change([shop(), blog])), settings({ maxConsumers: 1 }));
    expect(budget.summary).toEqual({ checked: 1, confirmed: 1, notChecked: 2 });
    expect(budget.disposed).toEqual(['blog']);
    const missing = await run(report(change([shop()])), settings(), ['shop']);
    expect(missing.summary).toEqual({ checked: 0, confirmed: 0, notChecked: 2 });
  });

  it('leaves alone the uses of kinds a compiler cannot judge', async () => {
    const out = await run(report(change([shop()], 'http-endpoint')), settings());
    expect(out.summary).toEqual({ checked: 0, confirmed: 0, notChecked: 0 });
    expect(out.disposed).toEqual([]);
  });

  it('says in the summary what the type-checks did', () => {
    const base = {
      repo: 'ui-lib',
      pr: 1,
      headSha: 'a'.repeat(40),
      verdict: 'breaks-now' as const,
      mode: 'advisory' as const,
      changes: [],
      findings: [],
      brainVersions: [],
      repoReview: 'skipped' as const,
    };
    expect(
      renderSummary({ ...base, typeChecks: { checked: 3, confirmed: 1, notChecked: 2 } }),
    ).toContain(
      '**Type-checks:** 3 uses at risk were type-checked (TypeScript, mypy) and 1 confirmed as a break. 2 uses could not be checked',
    );
    expect(
      renderSummary({
        ...base,
        typeChecks: { checked: 0, confirmed: 0, notChecked: 4, off: 'disabled' },
      }),
    ).toContain('**Type-checks:** off for this hub, so 4 uses at risk stay at risk.');
    expect(renderSummary(base)).not.toContain('Type-checks');
  });
});

describe('the type-check step for Python consumers', () => {
  const pyChange = (): ChangeImpact => ({
    contractId: 'utils:.:function:parse',
    kind: 'function',
    name: 'parse',
    change: 'changed',
    severity: 'risky',
    changes: [],
    consumers: [
      {
        repo: 'billing',
        packagePath: '.',
        version: 1,
        verdict: 'at-risk',
        usages: [usage('app/main.py', 3), usage('app/other.ts', 1)],
      },
    ],
  });
  const runPy = async (s: TypeCheckSettings) => {
    const seen: { python: string; mypyPath: string; files: string[] }[] = [];
    const out = await verifyWithTypes(
      report(pyChange()),
      {
        providerRepo: 'utils',
        headDir: dirs.pyHead ?? '',
        baseDir: () => Promise.resolve(dirs.pyBase),
        providerContracts: [
          {
            contractId: 'utils:.:function:parse',
            kind: 'function',
            name: 'parse',
            packagePath: '.',
            exposedVia: 'python:acme_utils',
          },
        ],
      },
      {
        settings: () => s,
        consumerCheckout: () =>
          Promise.resolve({
            dir: dirs.billing ?? '',
            sha: 'x',
            url: 'https://git.example/billing',
            dispose: () => Promise.resolve(),
          }),
        checkPython: (input, runner) => {
          seen.push({
            python: runner.python,
            mypyPath: runner.mypyPath,
            files: Object.keys(input.provider.head).concat(Object.keys(input.consumer.files)),
          });
          return Promise.resolve(
            input.uses.map((u) => ({
              ...u,
              outcome: 'breaks' as const,
              message: 'mypy [call-arg]: Unexpected keyword argument "strict" for "parse"',
            })),
          );
        },
      },
    );
    return { ...out, seen };
  };

  beforeAll(async () => {
    dirs.pyBase = await tree('py-base', {
      'src/acme_utils/__init__.py': 'def parse(t, strict=False): ...\n',
    });
    dirs.pyHead = await tree('py-head', {
      'src/acme_utils/__init__.py': 'def parse(t): ...\n',
      'README.md': 'x',
    });
    dirs.billing = await tree('billing', {
      'app/main.py': 'from acme_utils import parse\n\nparse("x", strict=True)\n',
      'app/web.ts': 'x',
    });
  });

  it('checks Python uses with mypy, reading only Python files, and marks a confirmed one verified by mypy', async () => {
    const out = await runPy(
      settings({ mypy: { python: '/usr/local/bin/python3', mypyPath: '/opt/mypy' } }),
    );
    expect(out.seen).toEqual([
      {
        python: '/usr/local/bin/python3',
        mypyPath: '/opt/mypy',
        files: ['src/acme_utils/__init__.py', 'app/main.py'],
      },
    ]);
    const use = out.report.changes[0]?.consumers[0]?.usages[0];
    expect(use).toMatchObject({ verdict: 'breaks-now', verified: { by: 'mypy' } });
    expect(use?.reasons.at(-1)).toMatch(/^mypy confirms it: mypy \[call-arg\]/);
    // The TypeScript use of a Python provider cannot be checked: it has no npm name.
    expect(out.summary).toEqual({ checked: 1, confirmed: 1, notChecked: 1 });
  });

  it('leaves Python uses at risk when no mypy is set up', async () => {
    const out = await runPy(settings());
    expect(out.seen).toEqual([]);
    expect(out.summary).toEqual({ checked: 0, confirmed: 0, notChecked: 2 });
  });
});

describe('the files of a package read for a type-check', () => {
  it('reads sources, the manifest and tsconfig, never dependencies, build output or a symbolic link', async () => {
    const dir = await tree('read', {
      'pkg/src/a.ts': 'a',
      'pkg/src/b.css': 'b',
      'pkg/package.json': '{}',
      'pkg/tsconfig.json': '{}',
      'pkg/node_modules/x/index.d.ts': 'x',
      'pkg/dist/index.js': 'd',
      'other/c.ts': 'c',
    });
    await symlink('/etc', path.join(dir, 'pkg/src/link'));
    const { files, truncated } = await readPackageFiles(dir, 'pkg');
    expect(Object.keys(files).sort()).toEqual([
      'pkg/package.json',
      'pkg/src/a.ts',
      'pkg/tsconfig.json',
    ]);
    expect(truncated).toBe(false);
    const limited = await readPackageFiles(dir, 'pkg', { maxFiles: 1, maxBytes: 1_000 });
    expect(Object.keys(limited.files)).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });
});
