import { describe, expect, it } from 'vitest';
import { parseResetMs, rateFrom, waitMs } from './pacing.js';

describe('pacing for a tokens-per-minute limit', () => {
  it.each([
    ['885ms', 885],
    ['11.917s', 11_917],
    ['1m2.5s', 62_500],
    ['2m', 120_000],
    ['1m30s250ms', 90_250],
  ])('reads %s', (text, ms) => {
    expect(parseResetMs(text)).toBe(ms);
  });

  it.each(['', 'soon', '5', '-3s', null, undefined])('does not read %s', (text) => {
    expect(parseResetMs(text)).toBeUndefined();
  });

  it('takes the limit from the headers of an answer, and nothing from one without them', () => {
    const headers = new Headers({
      'x-ratelimit-remaining-tokens': '5881',
      'x-ratelimit-reset-tokens': '8.5s',
    });
    expect(rateFrom(headers, 1000)).toEqual({ remaining: 5881, resetMs: 8500, at: 1000 });
    expect(rateFrom(new Headers(), 1000)).toBeUndefined();
    expect(rateFrom(new Headers({ 'x-ratelimit-remaining-tokens': '10' }), 1000)).toBeUndefined();
  });

  it('waits for nothing while enough tokens are left', () => {
    expect(waitMs({ remaining: 7000, resetMs: 30_000, at: 0 }, 0, 6000)).toBe(0);
    expect(waitMs(undefined, 0, 6000)).toBe(0);
  });

  it('waits for the reset, less the time that has passed, and a second more', () => {
    const state = { remaining: 2000, resetMs: 30_000, at: 1000 };
    expect(waitMs(state, 1000, 6000)).toBe(31_000);
    expect(waitMs(state, 11_000, 6000)).toBe(21_000);
    // Already past the reset: only the extra second.
    expect(waitMs(state, 90_000, 6000)).toBe(1000);
  });
});
