import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TestCa {
  /** The authority certificate, PEM. */
  caPem: string;
  /** A server certificate for `host`, signed by the authority, and its key. */
  leaf: { key: string; cert: string };
}

/**
 * A throwaway certificate authority and a server certificate it signed, made with the `openssl`
 * command so a test can run a real TLS handshake against a private authority. Nothing is kept.
 */
export function makeTestCa(host: string): TestCa {
  const dir = mkdtempSync(join(tmpdir(), 'test-ca-'));
  const run = (...args: string[]) => {
    execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  };
  try {
    writeFileSync(
      join(dir, 'ca.cnf'),
      '[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Test Company CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n',
    );
    run(
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
      '-days',
      '2',
      '-config',
      'ca.cnf',
    );
    run(
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'leaf.key',
      '-out',
      'leaf.csr',
      '-subj',
      `/CN=${host}`,
    );
    writeFileSync(join(dir, 'ext.cnf'), `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\n`);
    run(
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      'leaf.pem',
      '-days',
      '2',
      '-extfile',
      'ext.cnf',
    );
    return {
      caPem: readFileSync(join(dir, 'ca.pem'), 'utf8'),
      leaf: {
        key: readFileSync(join(dir, 'leaf.key'), 'utf8'),
        cert: readFileSync(join(dir, 'leaf.pem'), 'utf8'),
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
