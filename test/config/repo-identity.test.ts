import { describe, expect, it } from 'vitest';
import { identityFromConfig } from '../../src/config/repo-identity.js';

describe('identityFromConfig', () => {
  it('sorts and de-duplicates, and removes credentials, queries and trailing slashes from URLs', () => {
    const identity = identityFromConfig(`version: 1
identity:
  federationName: payroll
  urls:
    - https://user:secret@payroll.internal.example.com/?token=abc
    - http://payroll-ms:4002/
    - http://payroll-ms:4002
  envVars: [PAYROLL_BASE_URL, A_URL, PAYROLL_BASE_URL]
  databases: [payroll]
`);
    expect(identity).toEqual({
      federationName: 'payroll',
      urls: ['http://payroll-ms:4002', 'https://payroll.internal.example.com'],
      envVars: ['A_URL', 'PAYROLL_BASE_URL'],
      databases: ['payroll'],
    });
    expect(JSON.stringify(identity)).not.toContain('secret');
  });

  it('gives nothing for a file without identity, an empty one, or an invalid one', () => {
    expect(identityFromConfig('version: 1\n')).toBeUndefined();
    expect(identityFromConfig('version: 1\nidentity: {}\n')).toBeUndefined();
    expect(identityFromConfig('version: 1\nidentity:\n  urls: [not-a-url]\n')).toBeUndefined();
    expect(identityFromConfig('version: [unclosed')).toBeUndefined();
  });
});
