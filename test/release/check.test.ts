import { describe, expect, it } from 'vitest';
import { checkRelease, isPrerelease, TAG_PATTERN } from '../../scripts/lib/release.js';

const spec = (version = '0.3.0') =>
  `${JSON.stringify({ openapi: '3.1.0', info: { version } }, null, 2)}\n`;
const ok = {
  tag: 'v0.1.0',
  packageVersion: '0.1.0',
  committedSpec: spec(),
  generatedSpec: spec(),
};

describe('release tags', () => {
  it.each([
    'v0.0.0',
    'v1.2.3',
    'v10.20.30',
    'v1.2.3-rc.1',
    'v1.2.3-alpha',
    'v1.0.0-0',
    'v1.0.0-x-y.7',
  ])('accepts %s', (tag) => {
    expect(TAG_PATTERN.test(tag)).toBe(true);
  });

  it.each([
    '1.2.3',
    'v1.2',
    'v1.2.3.4',
    'v01.2.3',
    'v1.02.3',
    'v1.2.03',
    'v1.2.3-',
    'v1.2.3-01',
    'v1.2.3-rc..1',
    'v1.2.3+build',
    'v1.2.3 ',
    ' v1.2.3',
    'v1.2.3\n',
    'latest',
    'v1.2.3-rc.1;rm',
    '',
  ])('refuses %j', (tag) => {
    expect(TAG_PATTERN.test(tag)).toBe(false);
  });

  it('tells a pre-release from a release', () => {
    expect(isPrerelease('v1.2.3-rc.1')).toBe(true);
    expect(isPrerelease('v1.2.3')).toBe(false);
    expect(isPrerelease('nonsense')).toBe(false);
  });
});

describe('checkRelease', () => {
  it('passes a tag that is the package version with an up-to-date spec', () => {
    expect(checkRelease(ok)).toEqual({ problems: [], prerelease: false, apiVersion: '0.3.0' });
  });

  it('marks a pre-release tag', () => {
    expect(checkRelease({ ...ok, tag: 'v0.1.0-rc.1', packageVersion: '0.1.0-rc.1' })).toMatchObject(
      { problems: [], prerelease: true },
    );
  });

  it('refuses a tag that is not a version, whatever package.json says', () => {
    const result = checkRelease({ ...ok, tag: 'release-1', packageVersion: 'release-1' });
    expect(result.problems).toEqual([expect.stringContaining('not a version')]);
    expect(result.prerelease).toBe(false);
  });

  it('refuses a tag that differs from package.json, naming both', () => {
    const { problems } = checkRelease({ ...ok, packageVersion: '0.0.0' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('v0.1.0');
    expect(problems[0]).toContain('0.0.0');
  });

  it('does not treat a pre-release tag as its release version', () => {
    expect(checkRelease({ ...ok, tag: 'v0.1.0-rc.1' }).problems).toHaveLength(1);
  });

  it('refuses a committed spec that is not what the code generates', () => {
    const { problems } = checkRelease({ ...ok, generatedSpec: spec('0.4.0') });
    expect(problems).toEqual([expect.stringContaining('out of date')]);
  });

  it('notices a difference in whitespace, since the file is compared as written', () => {
    expect(
      checkRelease({
        ...ok,
        committedSpec: ok.committedSpec.trimEnd(),
        generatedSpec: ok.generatedSpec,
      }).problems,
    ).toHaveLength(1);
  });

  it('refuses a spec with no version or that is not JSON, and does not throw', () => {
    const bare = `${JSON.stringify({ openapi: '3.1.0' })}\n`;
    expect(checkRelease({ ...ok, committedSpec: bare, generatedSpec: bare }).problems).toEqual([
      'openapi.json has no info.version',
    ]);
    const numeric = `${JSON.stringify({ info: { version: 3 } })}\n`;
    expect(
      checkRelease({ ...ok, committedSpec: numeric, generatedSpec: numeric }).problems,
    ).toEqual(['openapi.json has no info.version']);
    expect(
      checkRelease({ ...ok, committedSpec: 'not json', generatedSpec: 'not json' }).problems,
    ).toEqual(['openapi.json is not valid JSON']);
  });

  it('lists every problem at once', () => {
    const { problems } = checkRelease({
      tag: 'v9.9.9',
      packageVersion: '0.0.0',
      committedSpec: 'x',
      generatedSpec: 'y',
    });
    expect(problems).toHaveLength(3);
  });
});
