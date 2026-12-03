import { describe, expect, it } from 'vitest';
import { inlineCommentsOf } from '../../src/repo-config/inline-comments.js';
import type { RepoConfigDoc } from '../../src/repo-config/store.js';
import { parseRepoConfig } from '../../src/config/repo-file.js';

const file = (
  values: Record<string, unknown>,
  state: 'valid' | 'invalid' = 'valid',
): RepoConfigDoc => ({
  file: { state, commitSha: 'a'.repeat(40), readAt: new Date(), errors: [], warnings: [], values },
});
const override = (values: Record<string, unknown>): NonNullable<RepoConfigDoc['override']> => ({
  values,
  updatedAt: new Date(),
  updatedBy: 'user:a',
});

describe('whether a review of a repo places inline comments', () => {
  it('is the platform’s value when the repo says nothing', () => {
    expect(inlineCommentsOf({}, 'enabled')).toBe('enabled');
    expect(inlineCommentsOf({}, 'disabled')).toBe('disabled');
  });

  it('takes the repo file over the platform', () => {
    expect(inlineCommentsOf(file({ 'review.inlineComments': 'disabled' }), 'enabled')).toBe(
      'disabled',
    );
    expect(inlineCommentsOf(file({ 'review.inlineComments': 'enabled' }), 'disabled')).toBe(
      'enabled',
    );
  });

  it('takes the admin’s override for the repo over the file and the platform', () => {
    const doc: RepoConfigDoc = {
      ...file({ 'review.inlineComments': 'disabled' }),
      override: override({ 'review.inlineComments': 'enabled' }),
    };
    expect(inlineCommentsOf(doc, 'disabled')).toBe('enabled');
  });

  it('falls back to the next layer for a value that is not valid, and for a file with errors', () => {
    expect(
      inlineCommentsOf({ override: override({ 'review.inlineComments': 'maybe' }) }, 'disabled'),
    ).toBe('disabled');
    expect(
      inlineCommentsOf(file({ 'review.inlineComments': 'disabled' }, 'invalid'), 'enabled'),
    ).toBe('enabled');
  });

  it('is the platform’s for a repo whose other settings are overridden', () => {
    expect(inlineCommentsOf({ override: override({ 'gate.mode': 'blocking' }) }, 'disabled')).toBe(
      'disabled',
    );
  });
});

describe('the repo file key for inline comments', () => {
  const read = (text: string) => parseRepoConfig(`version: 1\n${text}`);

  it('reads comments.inline as enabled or disabled', () => {
    for (const value of ['enabled', 'disabled'] as const) {
      const result = read(`comments:\n  inline: ${value}\n`);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.config.comments?.inline).toBe(value);
    }
  });

  it('refuses another value, naming the field', () => {
    const result = read('comments:\n  inline: sometimes\n');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain('comments.inline');
  });
});
