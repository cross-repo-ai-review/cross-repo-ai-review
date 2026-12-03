import { describe, expect, it } from 'vitest';
import { PluginDefinitionError } from '../../../src/extractors/contracts/errors.js';
import {
  defineExtractor,
  defineLanguagePack,
  SDK_VERSION,
  type ExtractorManifest,
  type LanguagePack,
} from '../../../src/extractors/contracts/sdk.js';
import { PackRegistry } from '../../../src/extractors/core/registry.js';
import { defaultRegistry } from '../../../src/extractors/core/packs.js';

const extractor = (overrides: Partial<ExtractorManifest> = {}): ExtractorManifest => ({
  name: 'go-modules',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'go', range: '>=1.18', dialect: 'generics' }],
  detect: () => true,
  extract: () => Promise.resolve({ exposes: [], consumes: [], problems: [] }),
  ...overrides,
});

const pack = (overrides: Partial<LanguagePack> = {}): LanguagePack => ({
  id: 'go',
  version: '0.1.0',
  sdkVersion: SDK_VERSION,
  languages: ['go'],
  extensions: ['.go'],
  detection: { analyse: () => Promise.resolve(undefined) },
  parsers: [],
  extractors: [],
  ...overrides,
});

function issuesOf(define: () => unknown): readonly string[] {
  try {
    define();
  } catch (err) {
    if (err instanceof PluginDefinitionError) return err.issues;
    throw err;
  }
  throw new Error('expected a PluginDefinitionError');
}

describe('defineLanguagePack', () => {
  it('accepts a valid pack and freezes it', () => {
    const defined = defineLanguagePack(pack());
    expect(Object.isFrozen(defined)).toBe(true);
  });

  it('lists every problem with a bad pack at once', () => {
    const issues = issuesOf(() =>
      defineLanguagePack(
        pack({ id: 'Go Lang', version: 'v1', sdkVersion: 99, extensions: ['go', '.go', '.go'] }),
      ),
    );
    expect(issues.join('\n')).toMatch(/id: id must be lower-case kebab-case/);
    expect(issues.join('\n')).toMatch(/version: version must be a semantic version/);
    expect(issues.join('\n')).toMatch(/sdkVersion: sdkVersion must be one of 1/);
    expect(issues.join('\n')).toMatch(/extensions.0: extensions look like/);
    expect(issues).toContain('duplicate extensions: .go');
  });

  it('requires a session factory when the pack has extractors', () => {
    expect(issuesOf(() => defineLanguagePack(pack({ extractors: [extractor()] })))).toEqual([
      'a pack with extractors must provide createSession',
    ]);
  });

  it('validates the extractors of a pack', () => {
    const bad = extractor({ version: 'latest' });
    expect(() =>
      defineLanguagePack(pack({ extractors: [bad], createSession: () => Promise.resolve({}) })),
    ).toThrow(PluginDefinitionError);
  });
});

describe('defineExtractor', () => {
  it('rejects repeated version ranges and bad dialect names', () => {
    expect(
      issuesOf(() =>
        defineExtractor(
          extractor({
            supports: [
              { framework: 'go', range: '>=1.18', dialect: 'generics' },
              { framework: 'go', range: '>=1.18', dialect: 'again' },
            ],
          }),
        ),
      ),
    ).toEqual(['supports repeats: go >=1.18']);
    expect(
      issuesOf(() =>
        defineExtractor(extractor({ supports: [{ framework: 'go', range: '*', dialect: 'Bad' }] })),
      ),
    ).toEqual(['supports.0.dialect: dialect must be lower-case kebab-case']);
  });
});

describe('PackRegistry', () => {
  it('registers packs in order and reports what they claim and implement', () => {
    const registry = new PackRegistry().register(pack()).register(
      pack({
        id: 'go-tools',
        extensions: ['.mod'],
        extractors: [extractor()],
        createSession: () => Promise.resolve({}),
      }),
    );
    expect(registry.packs().map((p) => p.id)).toEqual(['go', 'go-tools']);
    expect(registry.claims('.go')).toBe(true);
    expect(registry.claims('.rs')).toBe(false);
    expect([...registry.availableExtractors()]).toEqual(['go-modules']);
  });

  it('refuses two packs with the same id', () => {
    expect(() => new PackRegistry().register(pack()).register(pack())).toThrow(
      /already registered/,
    );
  });

  it('ships the JS, Python and neutral packs', () => {
    expect(
      defaultRegistry()
        .packs()
        .map((p) => p.id),
    ).toEqual(['js', 'python', 'neutral']);
  });
});
