import { describe, expect, it } from 'vitest';
import { lockedVersions } from '../../../../../src/extractors/languages/js/detection/npm.js';

describe('package-lock versions', () => {
  it('prefers the workspace package’s own nested version over the hoisted one', () => {
    const versions = lockedVersions(
      {
        packages: {
          'node_modules/react': { version: '18.3.1' },
          'apps/web/node_modules/react': { version: '19.0.0' },
          'node_modules/a/node_modules/react': { version: '17.0.2' },
        },
      },
      'apps/web',
    );
    expect(versions.get('react')).toBe('19.0.0');
  });

  it('reads lockfile v1 dependencies', () => {
    expect(lockedVersions({ dependencies: { vue: { version: '2.7.16' } } }, '.').get('vue')).toBe(
      '2.7.16',
    );
  });
});
