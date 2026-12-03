import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { keySchema } from '../../scripts/lib/mfe-set.js';

// The answer keys are checked by the evaluations against real repositories (they need network
// access and are not part of this suite). What can be checked offline is that each key is
// well formed, so a typo is found here and not in the nightly run.
const ROOT = path.resolve('test/eval');
// A folder without a key (`prompts`, the evaluation of the recommended prompts) is not a repo set.
const keys = (await readdir(ROOT, { withFileTypes: true }))
  .filter((e) => e.isDirectory() && existsSync(path.join(ROOT, e.name, 'answer-key.json')))
  .map((e) => path.join(ROOT, e.name));

describe.each(keys.map((dir) => [path.basename(dir), dir] as const))(
  'answer key %s',
  (_name, dir) => {
    const load = async () =>
      keySchema.parse(JSON.parse(await readFile(path.join(dir, 'answer-key.json'), 'utf8')));

    it('is well formed and pins every repo to a full commit', async () => {
      const key = await load();
      for (const [id, repo] of Object.entries(key.repos)) {
        // A repo kept with the set is a directory that exists, not a commit.
        if ('dir' in repo) {
          expect(existsSync(path.join(dir, repo.dir)), `${id}: ${repo.dir}`).toBe(true);
          continue;
        }
        expect(repo.url, id).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/);
        expect(repo.main, id).toMatch(/^[0-9a-f]{40}$/);
      }
    });

    it('names only repos it pins, and lists each usage once', async () => {
      const key = await load();
      const ids = new Set(Object.keys(key.repos));
      const seen = new Set<string>();
      for (const u of key.usages) {
        expect(ids.has(u.consumer), `${u.consumer} is not a repo of the key`).toBe(true);
        expect(ids.has(u.provider), `${u.provider} is not a repo of the key`).toBe(true);
        const id = `${u.consumer}:${u.file}:${u.line}|${u.provider}`;
        expect(seen.has(id), `${id} is listed twice`).toBe(false);
        seen.add(id);
      }
      for (const s of key.scenarios) {
        expect(ids.has(s.repo), `${s.name}: ${s.repo}`).toBe(true);
        for (const site of s.sites)
          expect(ids.has(site.consumer), `${s.name}: ${site.consumer}`).toBe(true);
      }
    });

    it('never lists an import line as a usage', async () => {
      const key = await load();
      for (const u of key.usages) {
        const ranges = key.importLines[u.consumer]?.[u.file] ?? [];
        const inside = ranges.some(([a, b]) => u.line >= a && u.line <= b);
        expect(inside, `${u.consumer}:${u.file}:${u.line} is an import line`).toBe(false);
      }
    });

    it('has a scenario patch for every patch it names, and names each scenario once', async () => {
      const key = await load();
      const names = key.scenarios.map((s) => s.name);
      expect(new Set(names).size).toBe(names.length);
      for (const s of key.scenarios.filter((s) => s.patch !== undefined)) {
        const text = await readFile(path.join(dir, s.patch ?? ''), 'utf8');
        expect(text.startsWith('diff --git '), `${s.patch} is not a git patch`).toBe(true);
      }
      // A known failure must be a scenario the key has, or the entry would hide nothing.
      for (const known of key.thresholds?.knownFailingScenarios ?? [])
        expect(names, `known failing scenario ${known}`).toContain(known);
    });

    it('marks a safe scenario with no sites and a breaking one with some', async () => {
      const key = await load();
      for (const s of key.scenarios) expect(s.sites.length === 0, s.name).toBe(s.expect === 'safe');
    });
  },
);
