import { describe, expect, it } from 'vitest';
import { normalizePath, pathMatcher, patternProblem } from '../../src/lib/path-patterns.js';

const blocked = (patterns: string[], path: string) => pathMatcher(patterns)(path);

describe('path patterns', () => {
  it.each([
    ['**/.env', '.env', true],
    ['**/.env', 'app/config/.env', true],
    ['**/.env', 'app/.env.local', false],
    ['**/.env.*', 'app/.env.production', true],
    ['**/*.pem', 'certs/server.pem', true],
    ['**/*.pem', 'server.pem', true],
    ['**/*.pem', 'server.pem.txt', false],
    ['**/secrets/**', 'secrets/db.json', true],
    ['**/secrets/**', 'a/b/secrets/db.json', true],
    ['**/secrets/**', 'a/not-secrets/db.json', false],
    ['**/secrets/**', 'secrets', false],
    ['src/*.ts', 'src/app.ts', true],
    ['src/*.ts', 'src/deep/app.ts', false],
    ['src/**', 'src/deep/er/app.ts', true],
    ['src/**/app.ts', 'src/app.ts', true],
    ['src/**/app.ts', 'src/a/b/app.ts', true],
    ['config?.json', 'config1.json', true],
    ['config?.json', 'config12.json', false],
  ])('%s matches %s: %s', (pattern, path, expected) => {
    expect(blocked([pattern], path)).toBe(expected);
  });

  it('matches a name with no slash at any depth, as .gitignore does', () => {
    expect(blocked(['.npmrc'], '.npmrc')).toBe(true);
    expect(blocked(['.npmrc'], 'packages/web/.npmrc')).toBe(true);
    expect(blocked(['*.key'], 'a/b/tls.key')).toBe(true);
  });

  it('ignores case, because blocking too much is the safe mistake', () => {
    expect(blocked(['**/.env'], 'App/.ENV')).toBe(true);
    expect(blocked(['**/*.pem'], 'KEY.PEM')).toBe(true);
  });

  it('sees a path the way the patterns do, whatever the separator or a leading ./', () => {
    expect(normalizePath('.\\a\\b')).toBe('a/b');
    expect(normalizePath('./a/b')).toBe('a/b');
    expect(normalizePath('/a/b')).toBe('a/b');
    expect(blocked(['a/b'], '.\\a\\b')).toBe(true);
    expect(blocked(['**/.env'], '/.env')).toBe(true);
  });

  it('matches regular expression characters in a name as plain characters', () => {
    expect(blocked(['a+b(1).txt'], 'a+b(1).txt')).toBe(true);
    expect(blocked(['a.b'], 'axb')).toBe(false);
    expect(blocked(['[x]'], 'x')).toBe(false);
  });

  it('blocks nothing with no patterns, and matches any of several', () => {
    expect(blocked([], '.env')).toBe(false);
    expect(blocked(['*.pem', '**/.env'], 'x/.env')).toBe(true);
  });

  it('refuses what cannot be a path pattern, and ignores it if it is used anyway', () => {
    for (const bad of [
      '',
      'a,b',
      'a{b,c}',
      'a\\b',
      '/abs',
      '../x',
      'a/../b',
      'x'.repeat(201),
      'a\u0000b',
    ])
      expect(patternProblem(bad), JSON.stringify(bad)).toBeDefined();
    for (const good of ['**/.env', 'src/*.ts', '.npmrc', 'a b/c d.txt'])
      expect(patternProblem(good)).toBeUndefined();
    expect(blocked(['/abs', '../x'], 'abs')).toBe(false);
  });

  it('is not slowed by a pattern or a path made to make a matcher backtrack', () => {
    const start = Date.now();
    expect(blocked(['**/**/**/**/**/**/x'], 'a/'.repeat(1000) + 'y')).toBe(false);
    expect(blocked(['a*a*a*a*a*a*a*a*a*b'], 'a'.repeat(200))).toBe(false);
    expect(blocked(['**/a*a*a*a*a*a*b/**/c'], ('a'.repeat(30) + '/').repeat(100))).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('counts a path too long to look at as blocked, the safe answer', () => {
    expect(blocked(['**/.env'], 'a/'.repeat(3000) + 'readme')).toBe(true);
    expect(blocked([], 'a/'.repeat(3000))).toBe(false);
  });
});
