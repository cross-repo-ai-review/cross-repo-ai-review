import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, InvalidCursorError } from '../../src/lib/cursor.js';

describe('cursors', () => {
  it('give back the parts they were made from', () => {
    expect(decodeCursor(encodeCursor(['a']), 1)).toEqual(['a']);
    expect(decodeCursor(encodeCursor(['1700000000000', 'abc']), 2)).toEqual([
      '1700000000000',
      'abc',
    ]);
    expect(decodeCursor(encodeCursor(['with "quotes", \u0000 and ünïcode ✓']), 1)).toEqual([
      'with "quotes", \u0000 and ünïcode ✓',
    ]);
  });

  it('are URL-safe', () => {
    expect(encodeCursor(['??>>~~ ✓✓'])).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ['not base64 json', '!!!'],
    ['empty', ''],
    ['json but not an array', Buffer.from('{"a":1}').toString('base64url')],
    ['a number instead of a string', Buffer.from('[1]').toString('base64url')],
    ['null instead of a string', Buffer.from('[null]').toString('base64url')],
    ['an object instead of a string', Buffer.from('[{"a":1}]').toString('base64url')],
    ['an array with the wrong length', encodeCursor(['a', 'b', 'c'])],
    ['padded base64', `${encodeCursor(['a'])}=`],
    ['json with extra spaces, which we never write', Buffer.from('[ "a" ]').toString('base64url')],
    ['standard base64 instead of url-safe', Buffer.from('["??>>"]').toString('base64')],
  ])('refuse %s', (_name, cursor) => {
    expect(() => decodeCursor(cursor, 1)).toThrow(InvalidCursorError);
  });

  it('refuse a part of the wrong type when there are several', () => {
    expect(() => decodeCursor(Buffer.from('["a",2]').toString('base64url'), 2)).toThrow(
      InvalidCursorError,
    );
    expect(() => decodeCursor(Buffer.from('[1,"b"]').toString('base64url'), 2)).toThrow(
      InvalidCursorError,
    );
    expect(decodeCursor(Buffer.from('["a","b"]').toString('base64url'), 2)).toEqual(['a', 'b']);
  });

  it('refuse a cursor of another shape', () => {
    expect(() => decodeCursor(encodeCursor(['a', 'b']), 1)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encodeCursor(['a']), 2)).toThrow(InvalidCursorError);
  });

  it('carry the public error code', () => {
    expect(new InvalidCursorError()).toMatchObject({ code: 'INVALID_CURSOR', status: 400 });
  });
});
