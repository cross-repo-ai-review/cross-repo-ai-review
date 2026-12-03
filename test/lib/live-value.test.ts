import { describe, expect, it } from 'vitest';
import { read, type Live } from '../../src/lib/live-value.js';

describe('a live value', () => {
  it('is the value itself when it is fixed', () => {
    expect(read(5)).toBe(5);
    expect(read('text')).toBe('text');
  });

  it('is read again at each use when it is a function, so a change applies to the next use', () => {
    let n = 1;
    const value: Live<number> = () => n;
    expect(read(value)).toBe(1);
    n = 2;
    expect(read(value)).toBe(2);
  });
});
