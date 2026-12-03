import { describe, expect, it } from 'vitest';
import { MAX_SNIPPET_CHARS, snippetAround } from '../../src/review/agent/snippets.js';

const file = Array.from({ length: 40 }, (_, i) => `line ${String(i + 1)}`).join('\n');

describe('the code around a use', () => {
  it('shows ten lines on each side with numbers, and marks the line', () => {
    const out = snippetAround(file, 20) ?? '';
    const rows = out.split('\n');
    expect(rows).toHaveLength(21);
    expect(rows[0]).toBe('  10 | line 10');
    expect(rows[10]).toBe('> 20 | line 20');
    expect(rows[20]).toBe('  30 | line 30');
  });

  it('stops at the start and the end of the file, and pads numbers to one width', () => {
    expect((snippetAround(file, 2) ?? '').split('\n')[0]).toBe('   1 | line 1');
    const tail = (snippetAround(file, 40) ?? '').split('\n');
    expect(tail.at(-1)).toBe('> 40 | line 40');
    expect(tail[0]).toBe('  30 | line 30');
  });

  it('gives nothing for a line that is not in the file', () => {
    expect(snippetAround(file, 41)).toBeUndefined();
    expect(snippetAround(file, 0)).toBeUndefined();
    expect(snippetAround(file, 1.5)).toBeUndefined();
    expect(snippetAround('', 1)).toBe('> 1 | ');
  });

  it('reads any kind of line ending', () => {
    expect(snippetAround('a\r\nb\rc\nd', 3, 0)).toBe('> 3 | c');
  });

  it('cuts a very long line, and the whole snippet at its limit', () => {
    expect(snippetAround(`${'x'.repeat(1_000)}\nshort`, 2, 1)?.split('\n')[0]).toBe(
      `  1 | ${'x'.repeat(240)}…`,
    );
    const wide = Array.from({ length: 40 }, () => 'y'.repeat(200)).join('\n');
    const out = snippetAround(wide, 20) ?? '';
    expect(out.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS + 20);
    expect(out.endsWith('… (cut)')).toBe(true);
  });
});
