import { describe, expect, it } from 'vitest';
import {
  parseRequirement,
  pipfileDependencies,
  pyprojectDependencies,
  requirementsDependencies,
} from '../../../../../src/extractors/languages/python/detection/manifests.js';

describe('Python requirements', () => {
  it('normalises names and keeps only exact pins', () => {
    expect(parseRequirement('Django_REST.framework==3.15.2 ; python_version > "3.8"')).toEqual([
      'django-rest-framework',
      '3.15.2',
    ]);
    expect(parseRequirement('fastapi[standard]>=0.110')).toEqual(['fastapi', undefined]);
    expect(parseRequirement('--index-url https://example.com')).toBeUndefined();
  });

  it('skips comments, options and includes in requirements files', () => {
    const deps = requirementsDependencies(
      '# tools\n-r base.txt\n-e .\nhttpx==0.27.0  # client\n\nrequests\n',
    );
    expect([...deps]).toEqual([
      ['httpx', '0.27.0'],
      ['requests', undefined],
    ]);
  });

  it('reads Poetry dependencies and groups, without the python entry', () => {
    const deps = pyprojectDependencies({
      tool: {
        poetry: {
          dependencies: { python: '^3.12', Flask: '3.0.3', celery: { version: '^5.4' } },
          group: { dev: { dependencies: { pytest: '^8.0' } } },
        },
      },
    });
    expect([...deps]).toEqual([
      ['flask', '3.0.3'],
      ['celery', undefined],
      ['pytest', undefined],
    ]);
  });

  it('reads Pipfile packages', () => {
    const deps = pipfileDependencies({
      packages: { requests: '*' },
      'dev-packages': { black: '==24.10.0' },
    });
    expect([...deps]).toEqual([
      ['requests', undefined],
      ['black', '24.10.0'],
    ]);
  });
});
