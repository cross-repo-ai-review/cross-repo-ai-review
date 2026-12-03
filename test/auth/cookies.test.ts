import { describe, expect, it } from 'vitest';
import {
  clearedCookie,
  cookieName,
  parseCookies,
  serializeCookie,
} from '../../src/auth/cookies.js';

describe('reading cookies', () => {
  it('reads each cookie by name', () => {
    expect([...parseCookies('a=1; b=two; c=x_y-z').entries()]).toEqual([
      ['a', '1'],
      ['b', 'two'],
      ['c', 'x_y-z'],
    ]);
  });

  it('reads no cookies from no header, an empty one, or noise', () => {
    for (const header of [undefined, '', ';', ' ; ; ', '=', '=value', 'novalue', ';;a']) {
      expect(parseCookies(header).size, String(header)).toBe(header === ';;a' ? 0 : 0);
    }
  });

  it('ignores names and values with characters a cookie may not hold', () => {
    const cookies = parseCookies('ok=1; bad name=2; also"bad=3; q="quoted"; sp=a b; semi=1');
    expect([...cookies.keys()].sort()).toEqual(['ok', 'semi']);
  });

  it('drops a name that appears twice, since which one is meant cannot be known', () => {
    const cookies = parseCookies('crr_session=aaa; other=1; crr_session=bbb');
    expect(cookies.has('crr_session')).toBe(false);
    expect(cookies.get('other')).toBe('1');
    expect(parseCookies('a=1; a=1').has('a')).toBe(false);
  });

  it('keeps an equals sign inside a value', () => {
    expect(parseCookies('t=abc==').get('t')).toBe('abc==');
  });

  it('is case sensitive about names', () => {
    expect(parseCookies('Crr_Session=1').has('crr_session')).toBe(false);
  });
});

describe('writing cookies', () => {
  it('makes a cookie scripts cannot read, that cross-site posts do not carry, for the whole site', () => {
    expect(serializeCookie('crr_session', 'abc', { maxAgeSeconds: 600, secure: false })).toBe(
      'crr_session=abc; Max-Age=600; Path=/; HttpOnly; SameSite=Lax',
    );
  });

  it('adds Secure over https', () => {
    expect(serializeCookie('s', 'v', { maxAgeSeconds: 1, secure: true })).toBe(
      's=v; Max-Age=1; Path=/; HttpOnly; SameSite=Lax; Secure',
    );
  });

  it('rounds the lifetime down and never goes below zero', () => {
    expect(serializeCookie('s', 'v', { maxAgeSeconds: 59.9, secure: false })).toContain(
      'Max-Age=59;',
    );
    expect(serializeCookie('s', 'v', { maxAgeSeconds: -5, secure: false })).toContain('Max-Age=0;');
  });

  it('refuses a name or value that could add attributes or break the header', () => {
    for (const [name, value] of [
      ['bad name', 'v'],
      ['n', 'a;b'],
      ['n', 'a b'],
      ['n', 'a\r\nSet-Cookie: x=y'],
      ['n;x', 'v'],
      ['', 'v'],
      ['n', '"q"'],
    ] as const)
      expect(() => serializeCookie(name, value, { maxAgeSeconds: 1, secure: false })).toThrow(
        TypeError,
      );
  });

  it('clears a cookie by giving it no value and no lifetime', () => {
    expect(clearedCookie('crr_session', true)).toBe(
      'crr_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure',
    );
  });

  it('prefixes names with __Host- only when the cookie is Secure', () => {
    expect(cookieName('crr_session', true)).toBe('__Host-crr_session');
    expect(cookieName('crr_session', false)).toBe('crr_session');
  });

  it('writes what it reads back', () => {
    const header = serializeCookie('sid', 'A-b_9', { maxAgeSeconds: 5, secure: false }).split(
      ';',
    )[0];
    expect(parseCookies(header).get('sid')).toBe('A-b_9');
  });
});
