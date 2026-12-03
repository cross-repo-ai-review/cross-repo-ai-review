import { describe, expect, it } from 'vitest';
import {
  checkCaCertificates,
  MAX_CA_CERTIFICATES,
  pemBlocks,
} from '../../src/mail/certificates.js';
import { makeTestCa } from '../helpers/test-ca.js';

const { caPem } = makeTestCa('mail.corp.test');

describe("checking a company's certificate authority file", () => {
  it('accepts one certificate and returns it normalised', () => {
    expect(checkCaCertificates(`  \n${caPem}\n  `)).toEqual({ ok: true, pem: caPem.trim() });
  });

  it('accepts a chain of certificates', () => {
    const result = checkCaCertificates(`${caPem}\n${caPem}`);
    expect(result.ok && pemBlocks(result.pem)).toHaveLength(2);
  });

  it('refuses a certificate that has expired', () => {
    const later = new Date(Date.now() + 10 * 24 * 3600 * 1000);
    const result = checkCaCertificates(caPem, later);
    expect(!result.ok && result.problem).toMatch(/expired/);
  });

  it('refuses more certificates than a company chain has', () => {
    const many = Array.from({ length: MAX_CA_CERTIFICATES + 1 }, () => caPem).join('\n');
    expect(checkCaCertificates(many)).toMatchObject({ ok: false });
  });

  it('refuses a file that is too long', () => {
    expect(checkCaCertificates(`${caPem}${' '.repeat(70_000)}`)).toMatchObject({ ok: false });
  });

  it('refuses an empty text', () => {
    expect(checkCaCertificates('   ')).toMatchObject({ ok: false });
  });
});
