import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { applySettings } from '../../src/settings/apply.js';

const base = loadConfig({
  MONGODB_URI: 'mongodb://localhost:27017/crr?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
  SCAN_CONCURRENCY: '3',
});

describe('applying custom settings to a config', () => {
  it('puts each custom value in place of the deployment one, and leaves the rest', () => {
    const { config, applied, ignored } = applySettings(base, {
      'scan.concurrency': 8,
      'retention.brainVersions': 50,
      'session.idleMinutes': 15,
    });
    expect(config.scan.concurrency).toBe(8);
    expect(config.retention.brainVersions).toBe(50);
    expect(config.session.idleMs).toBe(15 * 60_000);
    expect(config.review.concurrency).toBe(base.review.concurrency);
    expect(applied.sort()).toEqual([
      'retention.brainVersions',
      'scan.concurrency',
      'session.idleMinutes',
    ]);
    expect(ignored).toEqual([]);
  });

  it('does not change the config it was given', () => {
    applySettings(base, { 'scan.concurrency': 8 });
    expect(base.scan.concurrency).toBe(3);
  });

  it('uses the deployment value when there is no custom one', () => {
    const { config, applied } = applySettings(base, {});
    expect(config).toBe(base);
    expect(applied).toEqual([]);
  });

  it('ignores a key this release does not know, with why', () => {
    const { config, ignored } = applySettings(base, { 'scan.nothing': 1 });
    expect(config.scan.concurrency).toBe(3);
    expect(ignored).toEqual([{ key: 'scan.nothing', reason: 'not a setting this release knows' }]);
  });

  it('ignores a value outside the limits and falls back to the deployment value, instead of refusing to start', () => {
    const { config, applied, ignored } = applySettings(base, {
      'scan.concurrency': 999,
      'review.concurrency': 'many',
      'retention.brainVersions': 30,
    });
    expect(config.scan.concurrency).toBe(3);
    expect(config.review.concurrency).toBe(base.review.concurrency);
    expect(config.retention.brainVersions).toBe(30);
    expect(applied).toEqual(['retention.brainVersions']);
    expect(ignored.map((i) => i.key).sort()).toEqual(['review.concurrency', 'scan.concurrency']);
    expect(ignored.every((i) => i.reason.length > 0)).toBe(true);
  });

  it('turns the recommended prompt note off and back on, and refuses another word', () => {
    expect(base.review.recommendPrompts).toBe('enabled');
    expect(
      applySettings(base, { 'review.recommendPrompts': 'disabled' }).config.review.recommendPrompts,
    ).toBe('disabled');
    const refused = applySettings(base, { 'review.recommendPrompts': 'maybe' });
    expect(refused.config.review.recommendPrompts).toBe('enabled');
    expect(refused.ignored.map((i) => i.key)).toEqual(['review.recommendPrompts']);
  });

  it('normalises a value the way the API does: lower-case hosts', () => {
    const { config } = applySettings(base, {
      'git.allowedHosts': ['GitHub.com', 'Git.Example.com'],
    });
    expect(config.allowedGitHosts).toEqual(['github.com', 'git.example.com']);
  });
});
