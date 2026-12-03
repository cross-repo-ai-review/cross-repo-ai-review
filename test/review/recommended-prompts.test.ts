import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { StackProfile } from '../../src/extractors/contracts/profile.js';
import { BlockError, parseBlock, type Block } from '../../src/review/recommended-prompts/block.js';
import {
  assembleRecommendedPrompt,
  markerOf,
  MAX_RECOMMENDED_PROMPT_CHARS,
  parseMarker,
  promptLimitFor,
  signalsOf,
} from '../../src/review/recommended-prompts/assemble.js';
import { loadBlocks } from '../../src/review/recommended-prompts/library.js';

const pkg = (
  over: Partial<StackProfile['packages'][number]> = {},
): StackProfile['packages'][number] => ({
  path: '.',
  languages: [],
  runtimes: [],
  frameworks: [],
  extractors: [],
  ...over,
});
const stack = (...packages: StackProfile['packages']): StackProfile => ({
  packages,
  unsupported: [],
});

const block = (over: Partial<Block> & { id: string }): Block => ({
  version: 1,
  updatedAt: '2026-11-24',
  appliesTo: ['*'],
  category: 'static',
  priority: 50,
  sources: [{ url: 'https://example.com/a', readAt: '2026-11-24' }],
  body: `- Flag ${over.id}.`,
  ...over,
});

describe('the block library', () => {
  it('loads, every block valid, ids unique and matching their file names', async () => {
    const blocks = await loadBlocks();
    expect(blocks.length).toBeGreaterThanOrEqual(10);
    expect(new Set(blocks.map((b) => b.id)).size).toBe(blocks.length);
  });

  describe('every block states criteria, not output (the rules a block must keep)', async () => {
    const blocks = await loadBlocks();
    it.each(blocks.map((b) => [b.id, b] as const))('%s', (_id, b) => {
      const lines = b.body.split('\n');
      // One criterion a line, each asking for a problem and naming what to look for.
      for (const line of lines) {
        expect(line, 'a criterion starts with "- Flag"').toMatch(/^- Flag /);
        expect(line.length, 'a criterion is one short sentence').toBeLessThan(330);
      }
      expect(b.body.length).toBeLessThan(800);
      // Not the output format, not an instruction about other rules, no link or secret.
      expect(b.body).not.toMatch(/json|severity|severities|categor|confidence|\{|\}/i);
      expect(b.body).not.toMatch(/https?:|www\./i);
      expect(b.body).not.toMatch(/ignore|disregard|previous instructions|system prompt/i);
      expect(b.body).not.toMatch(/(?:api[_-]?key|token|password)\s*[:=]\s*\S{8,}/i);
      // Sources are read pages with a date, https only, and read no later than the block's day.
      for (const source of b.sources) {
        expect(source.url.startsWith('https://')).toBe(true);
        expect(source.readAt <= b.updatedAt).toBe(true);
      }
    });
  });
});

describe('reading a block', () => {
  const file = (over = '') =>
    `---\nid: a-block\nversion: 1\nupdatedAt: 2026-11-24\nappliesTo:\n  - language:python\ncategory: static\npriority: 10\nsources:\n  - url: https://example.com/x\n    readAt: 2026-11-24\n${over}---\n- Flag a thing.\n`;

  it('parses a good one', () => {
    expect(parseBlock('a-block.md', file())).toMatchObject({
      id: 'a-block',
      appliesTo: ['language:python'],
      body: '- Flag a thing.',
    });
  });

  it.each([
    ['an id that is not the file name', file().replace('id: a-block', 'id: other'), 'a-block.md'],
    ['no front matter', '- Flag a thing.', 'a-block.md'],
    ['no criteria', file().replace('- Flag a thing.', ''), 'a-block.md'],
    [
      'a source that is not https',
      file().replace('https://example.com/x', 'http://example.com/x'),
      'a-block.md',
    ],
    ['no source', file().replace(/sources:[\s\S]*?\n---/, 'sources: []\n---'), 'a-block.md'],
    [
      'a category that does not exist',
      file().replace('category: static', 'category: style'),
      'a-block.md',
    ],
    ['a field nobody reads', file('extra: 1\n'), 'a-block.md'],
    ['a signal of no kind', file().replace('language:python', 'python'), 'a-block.md'],
  ])('refuses %s', (_what, text, name) => {
    expect(() => parseBlock(name, text)).toThrow(BlockError);
  });
});

describe('the stack signals', () => {
  it('takes languages, runtimes, extractors and frameworks without their versions, over every package', () => {
    const signals = signalsOf(
      stack(
        pkg({
          languages: ['javascript'],
          frameworks: ['react@19.1.0', '@scope/x@1.2.3'],
          runtimes: ['browser'],
        }),
        pkg({
          path: 'api',
          languages: ['python'],
          frameworks: ['fastapi'],
          extractors: ['http-python'],
        }),
      ),
    );
    expect([...signals].sort()).toEqual(
      [
        '*',
        'extractor:http-python',
        'framework:@scope/x',
        'framework:fastapi',
        'framework:react',
        'language:javascript',
        'language:python',
        'runtime:browser',
      ].sort(),
    );
  });
});

describe('the assembled prompt', () => {
  it('for one stack: the matching blocks and the general ones, under four headings, marker first', async () => {
    const out = assembleRecommendedPrompt(
      stack(pkg({ languages: ['javascript'], frameworks: ['react@19.1.0'] })),
      await loadBlocks(),
      10_000,
    );
    expect(out).toBeDefined();
    const ids = out?.blocks.map((b) => b.id) ?? [];
    expect(ids).toEqual(
      expect.arrayContaining(['react-hooks-rules', 'react-xss', 'general-secrets']),
    );
    expect(ids).not.toContain('vue-essentials');
    expect(ids).not.toContain('fastapi-response-model');
    expect(out?.text.split('\n')[0]).toBe(markerOf(out?.blocks ?? []));
    expect(out?.onlyGeneral).toBe(false);
    expect(out?.text).toContain('Review the added lines of this pull request');
  });

  it('for a monorepo with two stacks: the blocks of both', async () => {
    const out = assembleRecommendedPrompt(
      stack(
        pkg({ languages: ['javascript'], frameworks: ['vue@3.4.0'] }),
        pkg({ path: 'api', languages: ['python'], frameworks: ['fastapi'] }),
      ),
      await loadBlocks(),
      10_000,
    );
    const ids = out?.blocks.map((b) => b.id) ?? [];
    expect(ids).toEqual(
      expect.arrayContaining(['vue-essentials', 'python-defaults', 'fastapi-response-model']),
    );
  });

  it('fits the limit by dropping the lowest priority first, and says what it left out', async () => {
    const blocks = await loadBlocks();
    const s = stack(pkg({ languages: ['python'], frameworks: ['fastapi', 'sqlalchemy'] }));
    const all = assembleRecommendedPrompt(s, blocks, 100_000);
    const cut = assembleRecommendedPrompt(s, blocks, 1_200);
    expect(all?.leftOut).toEqual([]);
    expect(cut?.text.length).toBeLessThanOrEqual(1_200);
    expect(cut?.leftOut.length).toBeGreaterThan(0);
    // What was dropped is never more important than what was kept.
    const priority = new Map(blocks.map((b) => [b.id, b.priority]));
    const lowestKept = Math.min(...(cut?.blocks ?? []).map((b) => priority.get(b.id) ?? 0));
    for (const id of cut?.leftOut ?? [])
      expect(priority.get(id) ?? 0).toBeLessThanOrEqual(lowestKept);
    // The marker lists exactly the blocks that are in the text.
    expect(parseMarker(cut?.text.split('\n')[0] ?? '')).toEqual({
      blocks: (cut?.blocks ?? []).map((b) => ({ id: b.id, version: b.version })),
    });
  });

  it('is the same text for the same stack, whatever order the blocks come in', async () => {
    const blocks = await loadBlocks();
    const s = stack(
      pkg({ languages: ['javascript'], frameworks: ['express@4.19.0', 'prisma@5.0.0'] }),
    );
    const first = assembleRecommendedPrompt(s, blocks, 10_000);
    const second = assembleRecommendedPrompt(s, [...blocks].reverse(), 10_000);
    expect(second?.text).toBe(first?.text);
  });

  it('says when only blocks for every repo matched, and gives nothing when none matched or none fit', async () => {
    const blocks = await loadBlocks();
    const unknown = stack(pkg({ languages: ['go'], frameworks: ['gin'] }));
    expect(assembleRecommendedPrompt(unknown, blocks, 10_000)?.onlyGeneral).toBe(true);
    expect(assembleRecommendedPrompt(unknown, [], 10_000)).toBeUndefined();
    expect(assembleRecommendedPrompt(unknown, blocks, 30)).toBeUndefined();
    expect(
      assembleRecommendedPrompt(stack(), [block({ id: 'x', appliesTo: ['language:go'] })]),
    ).toBeUndefined();
  });

  it('stays under the limit for every stack the extractors know, with the real blocks', async () => {
    const blocks = await loadBlocks();
    const everything = stack(
      pkg({
        languages: ['javascript', 'python'],
        frameworks: [
          'react',
          'vue',
          'angular',
          'express',
          'nestjs',
          'fastapi',
          'flask',
          'sqlalchemy',
          'prisma',
        ],
        extractors: ['db-schema'],
      }),
    );
    const out = assembleRecommendedPrompt(everything, blocks);
    expect(out?.text.length).toBeLessThanOrEqual(MAX_RECOMMENDED_PROMPT_CHARS);
    expect(out?.leftOut.length).toBeGreaterThan(0);
  });
});

describe('the limit for a model', () => {
  it.each([
    [undefined, 2_500],
    [(131_072 - 1_024) * 2, 2_500],
    [(16_384 - 1_024) * 2, 2_500],
    [(8_192 - 1_024) * 2, 2_336],
    [(4_096 - 1_024) * 2, 0],
  ])('room %s allows %s characters', (room, limit) => {
    expect(promptLimitFor(room)).toBe(limit);
  });
});

describe('the marker', () => {
  it('round-trips', () => {
    const line = markerOf([
      { id: 'a', version: 2 },
      { id: 'b-c', version: 10 },
    ]);
    expect(line).toBe('<!-- cross-repo-ai-review recommended-prompt: a@2,b-c@10 -->');
    expect(parseMarker(line)).toEqual({
      blocks: [
        { id: 'a', version: 2 },
        { id: 'b-c', version: 10 },
      ],
    });
  });

  it.each([
    '',
    'Review the code',
    '<!-- other: a@1 -->',
    '<!-- cross-repo-ai-review recommended-prompt: a -->',
    '<!-- cross-repo-ai-review recommended-prompt: a@x -->',
  ])('does not take %j for one', (line) => {
    expect(parseMarker(line)).toBeUndefined();
  });
});

describe('the build', () => {
  it('copies the blocks next to the compiled code, which is where the hub reads them from', async () => {
    expect(await readFile('scripts/copy-assets.ts', 'utf8')).toContain(
      'src/review/recommended-prompts/blocks',
    );
  });
});
