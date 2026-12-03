import { describe, expect, it } from 'vitest';
import { encodeCursor } from '../../src/lib/cursor.js';
import {
  containing,
  decodeOffset,
  encodeOffset,
  MAX_OFFSET,
  nextCursorOf,
  sortBy,
} from '../../src/lib/list-query.js';

describe('list query helpers', () => {
  describe('offset cursors', () => {
    it('start at 0 when there is no cursor, and read back what they wrote', () => {
      expect(decodeOffset(undefined)).toBe(0);
      expect(decodeOffset(encodeOffset(0))).toBe(0);
      expect(decodeOffset(encodeOffset(150))).toBe(150);
      expect(decodeOffset(encodeOffset(MAX_OFFSET))).toBe(MAX_OFFSET);
    });

    it.each([
      ['text that was never a cursor', 'nonsense'],
      ['a username from the old cursors', 'alice@acme.com'],
      ['a negative position', encodeCursor(['-1'])],
      ['a fraction', encodeCursor(['1.5'])],
      ['an exponent', encodeCursor(['1e3'])],
      ['a position that is not a number', encodeCursor(['abc'])],
      ['a position past the limit', encodeCursor([String(MAX_OFFSET + 1)])],
      ['more than one part', encodeCursor(['1', '2'])],
    ])('refuse %s', (_label, cursor) => {
      expect(() => decodeOffset(cursor)).toThrow(
        expect.objectContaining({ code: 'INVALID_CURSOR' }),
      );
    });
  });

  describe('the cursor of the next page', () => {
    it('leads on while rows remain, and is null on the last page', () => {
      expect(decodeOffset(nextCursorOf(0, 20, 45) ?? '')).toBe(20);
      expect(decodeOffset(nextCursorOf(20, 20, 45) ?? '')).toBe(40);
      expect(nextCursorOf(40, 5, 45)).toBeNull();
      expect(nextCursorOf(0, 20, 20)).toBeNull();
    });

    it('is null for an empty page, even when the total says more (rows deleted meanwhile)', () => {
      expect(nextCursorOf(100, 0, 150)).toBeNull();
      expect(nextCursorOf(0, 0, 0)).toBeNull();
    });
  });

  describe('searching', () => {
    it('matches a part of the text, ignoring case', () => {
      expect(containing('LIC').test('alice@acme.com')).toBe(true);
      expect(containing('bob').test('alice@acme.com')).toBe(false);
    });

    it.each(['.*', '(', '[a-z]', 'a|b', '\\', '^alice', 'com$', 'a{2}'])(
      'takes %s as the letters it is, not as a pattern',
      (typed) => {
        expect(containing(typed).test('alice@acme.com')).toBe(false);
        expect(containing(typed).test(`x${typed}x`)).toBe(true);
      },
    );
  });

  describe('sorting', () => {
    it('sorts by the field in the direction asked, then by the tie-break ascending', () => {
      expect(sortBy('role', 'username', 'desc')).toEqual({ role: -1, username: 1 });
      expect(Object.keys(sortBy('role', 'username', 'asc'))).toEqual(['role', 'username']);
    });

    it('does not list the tie-break twice when it is the field', () => {
      expect(sortBy('username', 'username', 'desc')).toEqual({ username: -1 });
      expect(sortBy('username', 'username', undefined)).toEqual({ username: 1 });
    });
  });
});
