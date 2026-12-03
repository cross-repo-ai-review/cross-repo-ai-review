import { describe, expect, it } from 'vitest';
import { codeBlock, codeSpan, escapeText, truncate } from '../../src/review/markdown.js';

describe('escapeText', () => {
  it('defuses @mentions and issue references, so a hostile repo cannot ping people', () => {
    expect(escapeText('thanks @octocat and @org/team, see #123')).toBe(
      'thanks @​octocat and @​org/team, see \\#123',
    );
  });

  it('removes links of any scheme, including bare ones', () => {
    const out = escapeText('go to https://evil.example/x?a=1 or ftp://h/p or git://h/r now');
    expect(out).toBe('go to [link removed] or [link removed] or [link removed] now');
    // The brackets are escaped, so this is plain text and not a link.
    expect(escapeText('[click](javascript:alert(1))')).toBe('\\[click\\](javascript:alert(1))');
  });

  it('escapes markdown, HTML and table syntax', () => {
    const out = escapeText('*bold* _it_ `code` <img src=x onerror=1> a|b ~~gone~~ &amp; \\');
    expect(out).toBe(
      '\\*bold\\* \\_it\\_ \\`code\\` \\<img src=x onerror=1\\> a\\|b \\~\\~gone\\~\\~ \\&amp; \\\\',
    );
  });

  it('flattens line breaks and control characters, so text cannot start a new block', () => {
    expect(escapeText('line one\n\n# Heading\r\n- item\u0000end')).toBe(
      'line one # Heading - item end',
    );
  });
});

describe('codeSpan', () => {
  it('uses a delimiter longer than any backtick run inside', () => {
    expect(codeSpan('a`b')).toBe('``a`b``');
    expect(codeSpan('a``b')).toBe('```a``b```');
    expect(codeSpan('`edge`')).toBe('`` `edge` ``');
  });

  it('flattens newlines', () => {
    expect(codeSpan('a\nb')).toBe('`a b`');
  });
});

describe('codeBlock', () => {
  it('cannot be closed from inside, however many backticks the content has', () => {
    const out = codeBlock('x\n```\n@everyone\n````\ny');
    expect(out.startsWith('`````\n')).toBe(true);
    expect(out.endsWith('\n`````')).toBe(true);
  });

  it('carries the info string and drops trailing blank lines', () => {
    expect(codeBlock('a\n\n\n', 'suggestion')).toBe('```suggestion\na\n```');
  });
});

describe('truncate', () => {
  it('leaves short text and cuts long text with an ellipsis, without splitting a character', () => {
    expect(truncate('short', 10)).toBe('short');
    expect(truncate('abcdefghij', 5)).toBe('abcd…');
    // Each emoji is two UTF-16 units; a cut must not leave half of one.
    expect(truncate('😀😀😀😀😀😀', 6)).toBe('😀😀…');
    expect(truncate('😀😀😀😀😀😀', 5)).toBe('😀😀…');
    expect(truncate('😀😀', 4)).toBe('😀😀');
    expect(truncate('😀😀😀', 8).length).toBeLessThanOrEqual(8);
  });
});
