import { describe, expect, it } from 'vitest';
import {
  dialectForFile,
  dialectForVersion,
  frameworkVersion,
} from '../../../src/extractors/contracts/dialects.js';
import type { PackageProfile } from '../../../src/extractors/contracts/profile.js';

const SUPPORTS = [
  { framework: 'react', range: '>=15.0.0 <16.8.0', dialect: 'classic' },
  { framework: 'react', range: '>=16.8.0 <19.0.0', dialect: 'hooks' },
  { framework: 'react', range: '>=19.0.0 <20.0.0', dialect: 'react19' },
];
const pkg = (frameworks: string[]): PackageProfile => ({
  path: '.',
  languages: [],
  runtimes: [],
  frameworks,
  extractors: [],
});

describe('frameworkVersion', () => {
  it('reads exact versions and the lowest version a range allows', () => {
    expect(frameworkVersion(pkg(['react@18.3.1']), 'react')).toBe('18.3.1');
    expect(frameworkVersion(pkg(['react@^18.2.0']), 'react')).toBe('18.2.0');
    expect(frameworkVersion(pkg(['react@~16.8']), 'react')).toBe('16.8.0');
    expect(frameworkVersion(pkg(['react-dom@18.3.1']), 'react')).toBeUndefined();
  });

  it('treats tags and workspace or git references as unknown', () => {
    expect(frameworkVersion(pkg(['react@latest']), 'react')).toBeUndefined();
    expect(frameworkVersion(pkg(['react@workspace:*']), 'react')).toBeUndefined();
  });
});

describe('dialectForVersion', () => {
  it('picks the dialect whose range contains the version', () => {
    expect(dialectForVersion(SUPPORTS, 'react', '15.7.0')).toEqual({
      dialect: 'classic',
      confidence: 'high',
    });
    expect(dialectForVersion(SUPPORTS, 'react', '16.8.0')).toEqual({
      dialect: 'hooks',
      confidence: 'high',
    });
    expect(dialectForVersion(SUPPORTS, 'react', '19.0.0-rc.1')).toEqual({
      dialect: 'react19',
      confidence: 'high',
    });
  });

  it('reads a newer major with the newest dialect, and an older one with the oldest, as possible', () => {
    expect(
      dialectForVersion(
        [{ framework: 'react', range: '>=16.8.0 <20.0.0', dialect: 'hooks' }],
        'react',
        '20.1.0',
      ),
    ).toEqual({
      dialect: 'hooks',
      confidence: 'possible',
      note: 'react 20: untested version',
    });
    expect(dialectForVersion(SUPPORTS, 'react', '14.0.0')).toEqual({
      dialect: 'classic',
      confidence: 'possible',
      note: 'react 14: older than supported',
    });
  });

  it('leaves the choice to the syntax when the version is unknown', () => {
    expect(dialectForVersion(SUPPORTS, 'react', undefined)).toBeUndefined();
  });
});

describe('dialectForFile', () => {
  const hooks = { dialect: 'hooks', confidence: 'high' as const };
  it('lets the syntax in a file override the version hint', () => {
    expect(dialectForFile('react19', hooks, 'hooks')).toEqual({
      dialect: 'react19',
      confidence: 'high',
    });
    expect(dialectForFile(undefined, hooks, 'classic')).toBe(hooks);
    expect(dialectForFile(undefined, undefined, 'hooks')).toEqual({
      dialect: 'hooks',
      confidence: 'possible',
      note: 'framework version unknown',
    });
  });
});
