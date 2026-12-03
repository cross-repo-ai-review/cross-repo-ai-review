import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  oneLine,
  renderCredentialsMessage,
  renderTestMessage,
  SIGNATURE,
  withSignature,
} from '../../src/mail/templates.js';

describe('escaping', () => {
  it('turns the characters that make markup into text', () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;',
    );
  });

  it('leaves ordinary text alone', () => {
    expect(escapeHtml('Alice O. 123 é')).toBe('Alice O. 123 é');
  });

  it('keeps a value to one line', () => {
    expect(oneLine('a\r\nBcc: x\u0000 b')).toBe('aBcc: x b');
    expect(oneLine('  padded  ')).toBe('padded');
  });
});

describe('the test message', () => {
  const message = renderTestMessage({
    to: 'bob@acme.com',
    hubUrl: 'https://hub.example.com',
    sentBy: 'user:admin',
  });

  it('goes to the person asked, with a clear subject', () => {
    expect(message.to).toBe('bob@acme.com');
    expect(message.subject).toBe('Cross-Repo AI Review: test message');
  });

  it('says who sent it and from where, in both forms', () => {
    expect(message.text).toContain('Sent by user:admin from https://hub.example.com.');
    expect(message.html).toContain('Sent by user:admin from https://hub.example.com.');
  });

  it('carries no secret', () => {
    expect(message.text).not.toMatch(/password\s*[:=]/i);
  });

  it('escapes what it inserts into the HTML and keeps the text one line per value', () => {
    const hostile = renderTestMessage({
      to: 'bob@acme.com',
      hubUrl: 'https://hub.example.com',
      sentBy: 'user:<img src=x onerror=alert(1)>\r\nBcc: a@b.c',
    });
    expect(hostile.html).not.toContain('<img');
    expect(hostile.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(hostile.text).not.toMatch(/\r?\nBcc:/);
  });
});

describe('the message that gives a temporary password', () => {
  const input = {
    kind: 'welcome' as const,
    to: 'alice@acme.com',
    name: 'Alice',
    username: 'alice@acme.com',
    temporaryPassword: 'Abcd2345Efgh6789',
    signInUrl: 'https://hub.example.com',
    expiresAt: new Date('2026-11-13T10:00:00Z'),
  };

  it('carries the sign-in address, the username, the password and when it expires, in both forms', () => {
    const m = renderCredentialsMessage(input);
    for (const body of [m.text, m.html]) {
      expect(body).toContain('https://hub.example.com');
      expect(body).toContain('alice@acme.com');
      expect(body).toContain('Abcd2345Efgh6789');
      expect(body).toContain('2026-11-13 10:00 UTC');
    }
    expect(m.text).toContain('Hello Alice,');
    expect(m.subject).toBe('Your Cross-Repo AI Review account');
  });

  it('says it is a new password when it is a reset', () => {
    const m = renderCredentialsMessage({ ...input, kind: 'reset' });
    expect(m.subject).toBe('Your new temporary password for Cross-Repo AI Review');
    expect(m.text).toContain('new temporary password');
  });

  it('greets without a name', () => {
    const nameless: Partial<typeof input> = { ...input };
    delete nameless.name;
    expect(renderCredentialsMessage(nameless as typeof input).text.startsWith('Hello,')).toBe(true);
  });

  it('says the temporary password stops working once the person chooses their own', () => {
    expect(renderCredentialsMessage(input).text).toMatch(/stops working then/);
  });

  it('escapes every value in the HTML and keeps each to one line in the text', () => {
    const m = renderCredentialsMessage({
      ...input,
      name: '<script>x</script>\r\nBcc: a@b.c',
      username: 'a"><b>@acme.com',
      signInUrl: 'https://hub.example.com/"><img src=x>',
    });
    expect(m.html).not.toContain('<script>');
    expect(m.html).not.toContain('<img');
    expect(m.html).not.toContain('<b>@');
    expect(m.text).not.toMatch(/\r?\nBcc:/);
  });
});

describe('the signature', () => {
  const message = { to: 'a@acme.com', subject: 's', text: 'Hello', html: '<p>Hello</p>' };

  it('is the product name and the company, as the product owner wrote it', () => {
    expect(SIGNATURE).toBe('Cross Repo AI Review - Hardi Solutions');
  });

  it('goes at the very end of the text and of the HTML', () => {
    const signed = withSignature(message);
    expect(signed.text).toBe(`Hello\n\n${SIGNATURE}`);
    expect(signed.html).toBe(`<p>Hello</p>\n<p>${SIGNATURE}</p>`);
    expect(signed.to).toBe('a@acme.com');
    expect(signed.subject).toBe('s');
  });

  it('is not added twice, and trailing blank lines do not push it away', () => {
    const once = withSignature({ ...message, text: 'Hello\n\n', html: '<p>Hello</p>\n' });
    expect(once.text).toBe(`Hello\n\n${SIGNATURE}`);
    expect(withSignature(once)).toEqual(once);
  });

  it('is not part of the templates themselves, so the service is the one place that adds it', () => {
    const m = renderTestMessage({
      to: 'a@acme.com',
      hubUrl: 'https://hub.example.com',
      sentBy: 'user:a',
    });
    expect(m.text).not.toContain(SIGNATURE);
    expect(m.html).not.toContain(SIGNATURE);
    expect(m.text.trimEnd().endsWith('.')).toBe(true);
  });
});
