import { describe, expect, it } from 'vitest';
import { compareVersions, parseVersion, satisfiesPython } from '../../src/brain/pep440.js';

const order = (a: string, b: string) => {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x === undefined || y === undefined) throw new Error('unparsed');
  return Math.sign(compareVersions(x, y));
};

describe('PEP 440 versions', () => {
  it('orders releases numerically, with pre-releases before and post-releases after', () => {
    expect(order('1.10', '1.9')).toBe(1);
    expect(order('1.0', '1.0.0')).toBe(0);
    expect(order('1.0rc1', '1.0')).toBe(-1);
    expect(order('1.0a1', '1.0b1')).toBe(-1);
    expect(order('1.0.dev3', '1.0a1')).toBe(-1);
    expect(order('1.0.post1', '1.0')).toBe(1);
    expect(order('2.0', '1.99.99')).toBe(1);
  });

  it('refuses text that is not a version', () => {
    expect(parseVersion('latest')).toBeUndefined();
    expect(parseVersion('')).toBeUndefined();
  });
});

describe('Python version ranges', () => {
  it.each([
    ['2.32.3', '~=2.32', true],
    ['3.0', '~=2.32', false],
    ['2.31', '~=2.32', false],
    ['1.4.5', '~=1.4.2', true],
    ['1.5.0', '~=1.4.2', false],
    ['0.115.6', '>=0.115,<1', true],
    ['1.0', '>=0.115,<1', false],
    ['1.2.9', '==1.2.*', true],
    ['1.3.0', '==1.2.*', false],
    ['1.3.0', '!=1.2.*', true],
    ['3.2.3', '==3.2.3', true],
    ['3.2.4', '3.2.3', false],
    ['5.0', '*', true],
    ['2.0', '>1.0, <=2.0', true],
    ['1.2.5', '^1.2', true],
    ['2.0.0', '^1.2', false],
    ['0.2.9', '^0.2.3', true],
    ['0.3.0', '^0.2.3', false],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['1.9', '~1', true],
    ['2.0', '~1', false],
  ])('%s in %s is %s', (version, spec, expected) => {
    expect(satisfiesPython(version, spec)).toBe(expected);
  });

  it('gives no answer when it cannot read the version or the range', () => {
    expect(satisfiesPython(undefined, '>=1')).toBeUndefined();
    expect(satisfiesPython('1.0', '>=banana')).toBeUndefined();
    expect(satisfiesPython('main', '>=1')).toBeUndefined();
  });
});
