import { describe, expect, it } from 'vitest';
import { hasControlCharacters, hasWhitespaceOrControl } from '../../src/lib/text.js';

describe('hasControlCharacters', () => {
  it.each(['\u0000', '\t', '\n', '\r', '\u001f', '\u007f', 'a\nb'])('finds %j', (value) => {
    expect(hasControlCharacters(value)).toBe(true);
  });

  it.each(['', 'plain', 'a b', 'é', '日本語', '\u0080', ' '])('lets %j through', (value) => {
    expect(hasControlCharacters(value)).toBe(false);
  });
});

describe('hasWhitespaceOrControl', () => {
  it.each([' ', 'a b', '\t', ' ', ' ', '\u0000', '\u007f'])('finds %j', (value) => {
    expect(hasWhitespaceOrControl(value)).toBe(true);
  });

  it.each(['', 'plain', 'a-b_c.d', 'é', 'https://example.com/a?b=c'])(
    'lets %j through',
    (value) => {
      expect(hasWhitespaceOrControl(value)).toBe(false);
    },
  );
});
