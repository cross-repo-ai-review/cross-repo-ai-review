import { describe, expect, it } from 'vitest';
import { globToRegExp } from '../../../src/extractors/contracts/paths.js';

describe('workspace globs', () => {
  it('matches one level with * and any depth with **', () => {
    expect(globToRegExp('packages/*').test('packages/ui')).toBe(true);
    expect(globToRegExp('packages/*').test('packages/ui/nested')).toBe(false);
    expect(globToRegExp('./apps/**').test('apps/web/admin')).toBe(true);
    expect(globToRegExp('libs/a.b').test('libs/aXb')).toBe(false);
  });
});
