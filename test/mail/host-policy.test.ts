import { describe, expect, it } from 'vitest';
import {
  isBlockedMailAddress,
  isLoopbackHost,
  isPrivateMailAddress,
  isValidMailHost,
  resolveMailAddresses,
} from '../../src/mail/host-policy.js';
import { MailSendError } from '../../src/mail/types.js';

describe('which mail hosts are valid', () => {
  it.each([
    'smtp.example.com',
    'localhost',
    'mail',
    'a-b.c-d.example',
    '10.0.0.5',
    '::1',
    '2001:db8::1',
    'SMTP.Example.COM',
  ])('accepts %s', (host) => {
    expect(isValidMailHost(host)).toBe(true);
  });

  it.each([
    '',
    'smtp://mail.example.com',
    'mail.example.com:587',
    'mail.example.com/path',
    'user@mail.example.com',
    'mail example.com',
    '-bad.example.com',
    'bad-.example.com',
    'a..b',
    'mail.example.com.',
    `${'a'.repeat(64)}.example.com`,
    'x'.repeat(254),
    '[::1]',
  ])('refuses %j', (host) => {
    expect(isValidMailHost(host)).toBe(false);
  });
});

describe('the machine the hub runs on', () => {
  it.each(['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]'])('is %s', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([
    'example.com',
    '10.0.0.1',
    '128.0.0.1',
    '1270.0.0.1',
    'localhost.example.com',
    '192.168.1.5',
  ])('is not %s', (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe('addresses that can only be an attack on the host', () => {
  it.each([
    '169.254.169.254', // the metadata service of AWS, GCP and Azure
    '169.254.0.1',
    '0.0.0.0',
    '0.1.2.3',
    '100.100.100.200', // Alibaba's metadata service
    'fe80::1',
    'FE80::abcd',
    'febf::1',
    'fd00:ec2::254', // AWS's IPv6 metadata address
    '::',
    '::ffff:169.254.169.254', // the same, wrapped as IPv6
  ])('refuses %s', (address) => {
    expect(isBlockedMailAddress(address)).toBe(true);
  });

  it.each([
    '10.0.0.5', // an internal mail relay is normal
    '192.168.1.10',
    '172.16.0.4',
    '127.0.0.1',
    '203.0.113.7',
    '2001:db8::1',
    'fd00::1',
    '::ffff:10.0.0.5',
    '169.253.1.1',
    'fec0::1',
  ])('allows %s', (address) => {
    expect(isBlockedMailAddress(address)).toBe(false);
  });
});

describe('choosing the addresses to connect to', () => {
  const resolver = (answers: Record<string, string[]>) => (host: string) =>
    Promise.resolve(answers[host] ?? []);
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MailSendError);
    return (error as MailSendError).failure;
  };

  it('uses an address as it is, without asking DNS', async () => {
    const never = () => Promise.reject(new Error('asked DNS'));
    expect(await resolveMailAddresses('10.1.2.3', never)).toEqual(['10.1.2.3']);
  });

  it('resolves a name and returns its addresses in order', async () => {
    const r = resolver({ 'mail.example.com': ['203.0.113.7', '203.0.113.8'] });
    expect(await resolveMailAddresses('mail.example.com', r)).toEqual([
      '203.0.113.7',
      '203.0.113.8',
    ]);
  });

  it('puts IPv4 before IPv6, because localhost resolves to ::1 first on many systems', async () => {
    const r = resolver({
      localhost: ['::1', '127.0.0.1'],
      mixed: ['2001:db8::1', '203.0.113.7', '2001:db8::2', '203.0.113.8'],
    });
    expect(await resolveMailAddresses('localhost', r)).toEqual(['127.0.0.1', '::1']);
    expect(await resolveMailAddresses('mixed', r)).toEqual([
      '203.0.113.7',
      '203.0.113.8',
      '2001:db8::1',
      '2001:db8::2',
    ]);
  });

  it('tries at most four addresses', async () => {
    const many = Array.from({ length: 9 }, (_, i) => `203.0.113.${String(i + 1)}`);
    expect(
      await resolveMailAddresses('big.example.com', resolver({ 'big.example.com': many })),
    ).toHaveLength(4);
  });

  it('refuses a literal metadata address', async () => {
    expect((await failure(resolveMailAddresses('169.254.169.254'))).code).toBe(
      'MAIL_HOST_NOT_ALLOWED',
    );
  });

  it('refuses a name that resolves to a metadata address', async () => {
    const r = resolver({ 'evil.example.com': ['169.254.169.254'] });
    expect((await failure(resolveMailAddresses('evil.example.com', r))).code).toBe(
      'MAIL_HOST_NOT_ALLOWED',
    );
  });

  it('refuses a name when any one of its addresses is blocked, even if the first is fine', async () => {
    const r = resolver({ 'mixed.example.com': ['203.0.113.7', 'fe80::1'] });
    expect((await failure(resolveMailAddresses('mixed.example.com', r))).code).toBe(
      'MAIL_HOST_NOT_ALLOWED',
    );
  });

  it('says so, without detail, when the name does not resolve', async () => {
    const f = await failure(resolveMailAddresses('nowhere.example.com', resolver({})));
    expect(f.code).toBe('MAIL_CONNECTION_FAILED');
    expect(f.message).toContain('nowhere.example.com');
  });

  it('treats a lookup that throws like a name that does not resolve', async () => {
    const throwing = () => Promise.reject(new Error('ENOTFOUND internal detail'));
    const f = await failure(resolveMailAddresses('x.example.com', throwing));
    expect(f.code).toBe('MAIL_CONNECTION_FAILED');
    expect(f.message).not.toContain('internal detail');
  });
});

describe('the private network, where a connection without encryption may go', () => {
  it.each([
    '10.0.0.5',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.1',
    '192.168.1.20',
    '127.0.0.1',
    '::1',
    'fd12:3456::1',
    'fc00::9',
    '::ffff:10.1.2.3',
  ])('accepts %s', (address) => {
    expect(isPrivateMailAddress(address)).toBe(true);
  });

  it.each([
    '8.8.8.8',
    '172.15.0.1',
    '172.32.0.1',
    '192.169.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '2001:db8::1',
    'fe80::1',
    '::ffff:8.8.8.8',
  ])('refuses %s', (address) => {
    expect(isPrivateMailAddress(address)).toBe(false);
  });
});
