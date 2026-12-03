import { describe, expect, it } from 'vitest';
import type { ReverseIndexConsumer } from '../../src/brain/documents.js';
import { judgedAt } from '../../src/services/impact.js';

const entry = (evidence: string, specifier: string, range: string): ReverseIndexConsumer => ({
  kind: evidence === 'manifest' ? 'package' : 'function',
  reference: { specifier, name: 'parse' },
  usages: [{ location: { path: 'a.py', line: 1 } }],
  confidence: 'high',
  evidence,
  packagePath: '.',
  producedBy: 'test@1.0.0',
  repo: 'web',
  version: 1,
  range,
  inRange: true,
});

describe('a range judged again at the version a PR gives the provider', () => {
  it('reads a Python range as PEP 440, for an import and for a dependency', () => {
    expect(judgedAt(entry('python-import', 'acme_utils', '~=1.4'), '2.0.0').inRange).toBe(false);
    expect(judgedAt(entry('python-import', 'acme_utils', '>=1.4,<3'), '2.0.0').inRange).toBe(true);
    expect(judgedAt(entry('manifest', 'pypi:acme-utils', '~=1.4'), '1.9.0').inRange).toBe(true);
  });

  it('reads an npm range as semver', () => {
    expect(judgedAt(entry('static-import', 'acme-ui', '^1.4.0'), '2.0.0').inRange).toBe(false);
    expect(judgedAt(entry('static-import', 'acme-ui', '^1.4.0'), '1.9.0').inRange).toBe(true);
  });
});
