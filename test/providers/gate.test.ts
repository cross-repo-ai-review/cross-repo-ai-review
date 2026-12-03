import { describe, expect, it } from 'vitest';
import { mayReceiveCode, modelAllowed, resolveProvider } from '../../src/providers/gate.js';
import type { ProviderDoc, ProviderRoles } from '../../src/providers/settings.js';

const provider = (name: string, over: Partial<ProviderDoc> = {}): ProviderDoc => ({
  schemaVersion: 1,
  name,
  type: 'openai-compatible',
  baseUrl: 'http://gpu:11434/v1',
  model: 'm',
  contextWindow: 1,
  maxOutputTokens: 1,
  supportsJsonOutput: false,
  temperature: 0,
  timeoutMs: 1,
  maxConcurrency: 1,
  dataLocation: 'local',
  enabled: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...over,
});
const acknowledged = { acknowledgedBy: 'cli:admin', acknowledgedAt: new Date() };
const external = (name: string, over: Partial<ProviderDoc> = {}) =>
  provider(name, { dataLocation: 'external', ...acknowledged, ...over });
const map = (...providers: ProviderDoc[]) => new Map(providers.map((p) => [p.name, p]));
const open = { localOnly: false };
const sealed = { localOnly: true };

describe('who may receive a repo’s code', () => {
  it.each([
    ['a local provider, any repo', provider('a'), open, true],
    ['a local provider, a local-only repo', provider('a'), sealed, true],
    ['an acknowledged external provider, an ordinary repo', external('a'), open, true],
    ['an acknowledged external provider, a local-only repo', external('a'), sealed, false],
    [
      'an external provider nobody acknowledged',
      external('a', { acknowledgedAt: undefined, acknowledgedBy: undefined }),
      open,
      false,
    ],
    ['a disabled local provider', provider('a', { enabled: false }), open, false],
    ['a disabled external provider', external('a', { enabled: false }), open, false],
  ])('%s: %s', (_name, p, repo, expected) => {
    expect(mayReceiveCode(p, repo)).toBe(expected);
  });
});

describe('the provider for a role', () => {
  const roles: ProviderRoles = { reasoning: 'claude', summary: 'ollama', fallback: 'ollama' };

  it('is the role’s own provider when it may receive the code', () => {
    const result = resolveProvider(
      'reasoning',
      roles,
      map(external('claude'), provider('ollama')),
      open,
    );
    expect(result).toMatchObject({ via: 'role', provider: { name: 'claude' } });
  });

  it('falls back to the fallback when the role’s provider may not, as for a local-only repo', () => {
    const result = resolveProvider(
      'reasoning',
      roles,
      map(external('claude'), provider('ollama')),
      sealed,
    );
    expect(result).toMatchObject({ via: 'fallback', provider: { name: 'ollama' } });
  });

  it('gives no model when neither may, and says it was the policy', () => {
    const both = map(external('claude'), external('ollama'));
    expect(resolveProvider('reasoning', roles, both, sealed)).toEqual({
      provider: undefined,
      reason: 'blocked-by-policy',
    });
  });

  describe('the hard limit on models', () => {
    const models = map(
      provider('claude', { model: 'big' }),
      provider('ollama', { model: 'small' }),
    );

    it('allows any model when the list is empty', () => {
      expect(resolveProvider('reasoning', roles, models, open, [])).toMatchObject({
        provider: { name: 'claude' },
      });
    });

    it('skips a provider whose model is not on the list, and falls back to one that is', () => {
      expect(resolveProvider('reasoning', roles, models, open, ['small'])).toMatchObject({
        via: 'fallback',
        provider: { name: 'ollama' },
      });
    });

    it('gives no model, as policy, when none of the models is on the list', () => {
      expect(resolveProvider('reasoning', roles, models, open, ['other'])).toEqual({
        provider: undefined,
        reason: 'blocked-by-policy',
      });
    });

    it('matches the name exactly, not a part of it or another case', () => {
      for (const listed of ['bi', 'Big', 'big-2', ' big']) {
        expect(modelAllowed(provider('x', { model: 'big' }), [listed]), listed).toBe(false);
      }
      expect(modelAllowed(provider('x', { model: 'big' }), ['big'])).toBe(true);
    });
  });

  it('never gives an unacknowledged external provider, however the roles are set', () => {
    const unacknowledged = external('claude', {
      acknowledgedAt: undefined,
      acknowledgedBy: undefined,
    });
    for (const role of ['reasoning', 'summary', 'extraction'] as const)
      expect(
        resolveProvider(
          role,
          { reasoning: 'claude', summary: 'claude', extraction: 'claude', fallback: 'claude' },
          map(unacknowledged),
          open,
        ).provider,
      ).toBeUndefined();
  });

  it('gives no model for a role nobody mapped, and none for a mapping to a provider that is gone', () => {
    expect(
      resolveProvider('extraction', { reasoning: 'claude' }, map(external('claude')), open),
    ).toEqual({
      provider: undefined,
      reason: 'role-not-mapped',
    });
    expect(resolveProvider('reasoning', { reasoning: 'gone' }, map(), open)).toEqual({
      provider: undefined,
      reason: 'provider-missing',
    });
  });

  it('uses a fallback when the role’s provider is missing or disabled', () => {
    expect(resolveProvider('reasoning', roles, map(provider('ollama')), open)).toMatchObject({
      via: 'fallback',
    });
    expect(
      resolveProvider(
        'reasoning',
        roles,
        map(external('claude', { enabled: false }), provider('ollama')),
        open,
      ),
    ).toMatchObject({ via: 'fallback' });
  });
});
