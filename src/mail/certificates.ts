import { X509Certificate } from 'node:crypto';

/** The most certificates one authority file may hold: a company chain is a few, never dozens. */
export const MAX_CA_CERTIFICATES = 10;
/** The longest file accepted, in characters. */
export const MAX_CA_PEM_LENGTH = 64 * 1024;

const BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;

export type CaCertificates = { ok: true; pem: string } | { ok: false; problem: string };

/** The certificates in a PEM text, each as one block. Anything else in the text is not returned. */
export function pemBlocks(pem: string): string[] {
  return pem.match(BLOCK) ?? [];
}

/**
 * Checks a company's certificate authority file before it is saved (email settings): only
 * certificates, at least one, each readable and not expired. A private key or any other text is
 * refused, so a mistaken paste is never stored. The result is the normalised file.
 */
export function checkCaCertificates(pem: string, now = new Date()): CaCertificates {
  if (pem.length > MAX_CA_PEM_LENGTH)
    return { ok: false, problem: 'caCertificate: the file is too long to be a certificate' };
  const blocks = pemBlocks(pem);
  if (blocks.length === 0)
    return {
      ok: false,
      problem: 'caCertificate: paste a certificate in PEM form (-----BEGIN CERTIFICATE-----)',
    };
  if (pem.replace(BLOCK, '').trim() !== '')
    return {
      ok: false,
      problem: 'caCertificate: only certificates may be pasted, nothing else (never a private key)',
    };
  if (blocks.length > MAX_CA_CERTIFICATES)
    return {
      ok: false,
      problem: `caCertificate: at most ${String(MAX_CA_CERTIFICATES)} certificates`,
    };
  const normalised: string[] = [];
  for (const block of blocks) {
    let certificate: X509Certificate;
    try {
      certificate = new X509Certificate(block);
    } catch {
      return { ok: false, problem: 'caCertificate: a certificate in the text cannot be read' };
    }
    if (new Date(certificate.validTo) < now)
      return { ok: false, problem: 'caCertificate: a certificate in the text has expired' };
    normalised.push(certificate.toString().trim());
  }
  return { ok: true, pem: normalised.join('\n') };
}
