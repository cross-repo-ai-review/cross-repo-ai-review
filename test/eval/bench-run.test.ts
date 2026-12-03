import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { benchVerdict, replay, totalFunnel, type Replay } from '../../scripts/bench-run.js';
import { mfeHost, mfeRemote } from '../helpers/scan.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** Writes `files` into `dir`, replacing the whole tree of tracked files. */
async function write(dir: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
}

describe('the benchmark replay (pnpm bench:run)', () => {
  let work: string;
  let run: Replay;
  const byId = (id: string) => {
    const found = run.results.find((r) => r.id === id);
    if (found === undefined) throw new Error(`no result for ${id}`);
    return found;
  };

  beforeAll(async () => {
    // The work directory `materialize` writes: each repo at its baseline, and per PR a request and a patch.
    work = await mkdtemp(path.join(os.tmpdir(), 'bench-run-test-'));
    const repos = {
      // `Spare` is exposed and used by nobody. host sets a header cart names in a file that also
      // names host's container (`shell`), with no link between the two: only the name search sees it.
      host: {
        ...mfeHost(['Button', 'Card', 'Spare']),
        'src/tenant.js': "export const header = () => 'x-tenant-id';\n",
      },
      cart: {
        ...mfeRemote('cart', ['Button', 'Card']),
        'src/api.js':
          "const remote = 'shell';\nexport const tenant = (h) => h.get('x-tenant-id');\n",
      },
    };
    for (const [name, files] of Object.entries(repos)) {
      const dir = path.join(work, 'repos', name);
      await mkdir(dir, { recursive: true });
      git(dir, 'init', '-q');
      await write(dir, files);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'baseline');
    }
    const pr = async (
      id: string,
      repo: string,
      subject: string,
      change: Record<string, string>,
    ) => {
      const dir = path.join(work, 'repos', repo);
      const baseSha = git(dir, 'rev-parse', 'HEAD');
      await write(dir, change);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', subject);
      const headSha = git(dir, 'rev-parse', 'HEAD');
      const patch = execFileSync('git', ['diff', baseSha, headSha], { cwd: dir, encoding: 'utf8' });
      git(dir, 'checkout', '-q', '--detach', baseSha);
      await mkdir(path.join(work, 'prs', id), { recursive: true });
      await writeFile(path.join(work, 'prs', id, 'diff.patch'), patch);
      await writeFile(
        path.join(work, 'prs', id, 'request.json'),
        JSON.stringify({ id, repo, baseSha, headSha, commitSubject: subject }),
      );
    };
    // P-1 removes what the other repo uses. P-2 adds a use of something the provider does not have.
    // P-3 only adds an export, and P-4 changes a file no one else reads. P-5 removes what nobody uses.
    await pr('P-1', 'host', 'remove Card', mfeHost(['Button', 'Spare']));
    await pr('P-2', 'cart', 'use Badge', mfeRemote('cart', ['Button', 'Card', 'Badge']));
    await pr('P-3', 'host', 'add Badge', mfeHost(['Button', 'Card', 'Spare', 'Badge']));
    const app = await readFile(path.join(work, 'repos', 'cart', 'src/App.jsx'), 'utf8');
    await pr('P-4', 'cart', 'a comment', { 'src/App.jsx': `// a note\n${app}` });
    await pr('P-5', 'host', 'remove Spare', mfeHost(['Button', 'Card']));
    // P-7 renames the header host sets; cart still reads the old one.
    await pr('P-7', 'host', 'rename the tenant header', {
      'src/tenant.js': "export const header = () => 'x-org-id';\n",
    });
    // P-6 makes cart pass Card a prop Card does not take: the break is at cart's own line.
    await pr('P-6', 'cart', 'tone on Card', {
      'src/App.jsx': app.replace('<Card label="x" />', '<Card label="x" tone="y" />'),
    });
    run = await replay(work);
  }, 120_000);

  afterAll(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it('gives one result per PR, in the order of their ids', () => {
    expect(run.results.map((r) => r.id)).toEqual(['P-1', 'P-2', 'P-3', 'P-4', 'P-5', 'P-6', 'P-7']);
    expect(run.warnings).toEqual([]);
  });

  it('breaks a PR that removes what another repo uses, and names those uses with their lines', () => {
    const r = byId('P-1');
    expect(r.verdict).toBe('break');
    expect(r.sites.length).toBeGreaterThan(0);
    for (const site of r.sites) {
      expect(site.consumer).toBe('cart');
      expect(site.file).toBe('src/App.jsx');
      expect(site.line).toBeGreaterThan(0);
      expect(site.snippet).toContain('Card');
    }
    expect(run.provenance['P-1']?.impact).toBe(r.sites.length);
    expect(run.provenance['P-1']?.missingUse).toBe(0);
  });

  it("finds a new use of something its provider does not expose, at the PR's own line, and makes it at-risk", () => {
    const r = byId('P-2');
    expect(r.verdict).toBe('at-risk');
    // The line that adds the use is new in the PR: the pinned baseline has no such line, so it
    // is counted (and makes the PR at risk) but not reported as a site of the pinned code.
    expect(r.sites).toEqual([]);
    expect(run.provenance['P-2']).toEqual({
      impact: 0,
      missingUse: 1,
      useMismatch: 0,
      nameSearch: 0,
    });
  });

  it("breaks a PR that makes its repo use another's contract in a way it does not support", () => {
    const r = byId('P-6');
    expect(r.verdict).toBe('break');
    // The changed line is new in the PR, so it has no place in the pinned baseline.
    expect(r.sites).toEqual([]);
    expect(run.provenance['P-6']).toEqual({
      impact: 0,
      missingUse: 0,
      useMismatch: 1,
      nameSearch: 0,
    });
    expect(run.funnels['P-6']?.uses).toEqual({ changed: 1, linked: 1, mismatched: 1 });
  });

  it('leaves the name search out by default, as information only, and reports it as sites when asked', async () => {
    const r = byId('P-7');
    expect(r.verdict).toBe('safe');
    expect(r.sites).toEqual([]);
    expect(run.provenance['P-7']).toMatchObject({ impact: 0, nameSearch: 0 });
    const asked = await replay(work, ['P-7'], undefined, { nameSearch: true });
    expect(asked.results[0]?.sites).toEqual([
      {
        consumer: 'cart',
        file: 'src/api.js',
        line: 2,
        snippet: "export const tenant = (h) => h.get('x-tenant-id');",
      },
    ]);
    // Even then, the verdict stays the scan's.
    expect(asked.results[0]?.verdict).toBe('safe');
    expect(asked.provenance['P-7']).toMatchObject({ nameSearch: 1 });
  });

  it('in ceiling mode, reports the windows a model would read, and leaves the default run as it is', async () => {
    const ceiling = await replay(work, ['P-1'], undefined, { candidates: true });
    const files = ceiling.candidates?.['P-1'] ?? [];
    // cart's App.jsx uses Card, which P-1 removes: the most telling candidate.
    expect(files[0]).toMatchObject({ repo: 'cart', path: 'src/App.jsx' });
    expect(files[0]?.reasons).toContain('changed-use');
    expect(ceiling.provenance['P-1']?.candidates).toBeGreaterThanOrEqual(0);
    expect(byId('P-1').sites.length).toBeLessThanOrEqual(ceiling.results[0]?.sites.length ?? 0);
    expect(run.candidates).toBeUndefined();
  });

  it('says nothing about a PR that only adds, or one nobody depends on', () => {
    for (const id of ['P-3', 'P-4', 'P-5']) {
      expect(byId(id).verdict).toBe('safe');
      expect(byId(id).sites).toEqual([]);
    }
  });

  it('counts where each contract change went, without any answer key', () => {
    const f = (id: string) => run.funnels[id];
    // P-1 removes Card, which cart uses: hit.
    expect(f('P-1')).toMatchObject({ noConsumers: 0, linkedNotHit: 0 });
    expect(f('P-1')?.hit).toBeGreaterThan(0);
    expect(f('P-1')?.changes.breaking).toBeGreaterThan(0);
    // P-5 removes Spare, which nobody uses: a breaking change with no linked consumer.
    expect(f('P-5')?.changes.breaking).toBeGreaterThan(0);
    // The Spare component has no consumer; the host/ui module has one (cart), which does not use Spare.
    expect(f('P-5')).toMatchObject({
      changes: { breaking: 2, risky: 0, safe: 0 },
      noConsumers: 1,
      linkedNotHit: 1,
      hit: 0,
      byKind: {
        component: { noConsumers: 1, linkedNotHit: 0 },
        'federation-module': { noConsumers: 0, linkedNotHit: 1 },
      },
    });
    // P-3 only adds: safe changes only. P-4 changes no contract.
    expect(f('P-3')).toMatchObject({ noConsumers: 0, linkedNotHit: 0, hit: 0 });
    expect(f('P-3')?.changes.safe).toBeGreaterThan(0);
    expect(f('P-4')?.changes).toEqual({ breaking: 0, risky: 0, safe: 0 });
    // The total adds them up.
    const total = totalFunnel(Object.values(run.funnels));
    expect(total.noConsumers).toBe(
      Object.values(run.funnels).reduce((n, x) => n + x.noConsumers, 0),
    );
    expect(total.hit).toBe(Object.values(run.funnels).reduce((n, x) => n + x.hit, 0));
  });

  it('reports no model cost and no coverage gaps, and the extractor versions it ran', () => {
    for (const r of run.results) {
      expect(r.cost.tokens).toBe(0);
      expect(r.coverageGaps).toEqual([]);
    }
    expect(Object.keys(run.extractorVersions).length).toBeGreaterThan(0);
  });
});

describe('the verdict of a result', () => {
  it.each([
    ['breaks-now', 0, 'break'],
    ['breaks-on-upgrade', 0, 'break'],
    ['at-risk', 0, 'at-risk'],
    [undefined, 0, 'safe'],
    // A use of something the provider does not expose lifts a quiet PR to at-risk, but never lowers a break.
    [undefined, 2, 'at-risk'],
    ['breaks-now', 2, 'break'],
  ] as const)('%s with %d missing uses is %s', (worst, missing, expected) => {
    expect(benchVerdict(worst, missing)).toBe(expected);
  });
});
