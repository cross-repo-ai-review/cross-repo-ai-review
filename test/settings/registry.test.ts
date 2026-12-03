import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { pathMatcher } from '../../src/lib/path-patterns.js';
import { parseRepoConfig } from '../../src/config/repo-file.js';
import { SETTING_GROUPS, SETTINGS, settingOf } from '../../src/settings/registry.js';

// The registry and the environment parsing in `src/config/env.ts` both know a default and the
// limits of a setting. These tests make them agree, so the two can never drift apart.
const required = {
  MONGODB_URI: 'mongodb://localhost:27017/crr?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
};
const config = (env: Record<string, string> = {}) => loadConfig({ ...required, ...env });

describe('the settings registry', () => {
  it('has a unique key and a unique environment variable for every setting', () => {
    expect(new Set(SETTINGS.map((s) => s.key)).size).toBe(SETTINGS.length);
    expect(new Set(SETTINGS.map((s) => s.env)).size).toBe(SETTINGS.length);
  });

  it('puts every setting in a group that exists, and every group has settings', () => {
    const groups = new Set<string>(SETTING_GROUPS.map((g) => g.id));
    for (const s of SETTINGS) expect(groups, s.key).toContain(s.group);
    for (const g of SETTING_GROUPS)
      expect(
        SETTINGS.some((s) => s.group === g.id),
        g.id,
      ).toBe(true);
  });

  it('writes labels in Title Case and descriptions as sentences, without a semicolon', () => {
    for (const s of SETTINGS) {
      expect(s.label, s.key).toMatch(/^[A-Z]/);
      expect(s.description, s.key).toMatch(/\.$/);
      expect(`${s.label} ${s.description}`, s.key).not.toContain(';');
    }
  });

  it.each(SETTINGS.map((s) => [s.key, s] as const))(
    '%s: its default is valid, and is what the environment parsing gives with nothing set',
    (_key, s) => {
      expect(s.schema.safeParse(s.default).success).toBe(true);
      expect(s.read(config())).toEqual(s.default);
    },
  );

  it.each(SETTINGS.map((s) => [s.key, s] as const))(
    '%s: writing a value into a config and reading it back gives the value',
    (_key, s) => {
      const base = config();
      const value = s.kind === 'integer' ? ((s.min ?? 1) === 0 ? 5 : (s.min ?? 1) + 1) : s.default;
      const changed = s.write(base, value);
      expect(s.read(changed)).toEqual(value);
      // Nothing else in the config moved, and the base was not touched.
      expect(s.read(base)).toEqual(s.default);
    },
  );

  it.each(
    SETTINGS.filter((s) => s.kind === 'integer' && s.min !== undefined).map(
      (s) => [s.key, s] as const,
    ),
  )(
    '%s: the registry refuses the same values as the environment parsing at the limits',
    (_key, s) => {
      const min = s.min as number;
      const lowest = s.key === 'sync.pollIntervalMs' ? 0 : min;
      // Valid at the lower limit, on both sides.
      expect(s.schema.safeParse(lowest).success).toBe(true);
      expect(() => config({ [s.env]: String(lowest) })).not.toThrow();
      // Refused just under it (poll interval is also refused between 0 and 60000).
      const under = min - 1;
      expect(s.schema.safeParse(under).success).toBe(false);
      expect(() => config({ [s.env]: String(under) })).toThrow();
      const max = s.max;
      if (max !== undefined) {
        expect(s.schema.safeParse(max).success).toBe(true);
        expect(() => config({ [s.env]: String(max) })).not.toThrow();
        expect(s.schema.safeParse(max + 1).success).toBe(false);
        expect(() => config({ [s.env]: String(max + 1) })).toThrow();
      }
    },
  );

  it('refuses a fraction and a text for a whole number', () => {
    const s = settingOf('scan.concurrency');
    expect(s?.schema.safeParse(2.5).success).toBe(false);
    expect(s?.schema.safeParse('2').success).toBe(false);
  });

  it('accepts the poll interval off, refuses one between 0 and a minute', () => {
    const s = settingOf('sync.pollIntervalMs');
    expect(s?.schema.safeParse(0).success).toBe(true);
    expect(s?.schema.safeParse(30_000).success).toBe(false);
    expect(s?.schema.safeParse(60_000).success).toBe(true);
  });

  it('accepts a five-field schedule or an empty one, refuses anything else', () => {
    const s = settingOf('sync.reconcileCron');
    expect(s?.schema.safeParse('0 3 * * *').success).toBe(true);
    expect(s?.schema.safeParse('').success).toBe(true);
    expect(s?.schema.safeParse('every night').success).toBe(false);
    expect(s?.schema.safeParse('0 3 * *').success).toBe(false);
  });

  it('lower-cases and trims allowed hosts, refuses none, a URL, or a host with a path', () => {
    const s = settingOf('git.allowedHosts');
    expect(s?.schema.parse(['GitHub.com', ' git.example.com '])).toEqual([
      'github.com',
      'git.example.com',
    ]);
    expect(s?.schema.safeParse([]).success).toBe(false);
    expect(s?.schema.safeParse(['https://github.com']).success).toBe(false);
    expect(s?.schema.safeParse(['github.com/org']).success).toBe(false);
    expect(s?.schema.safeParse('github.com').success).toBe(false);
  });

  it('accepts an https GitHub API address, refuses http and a bare host', () => {
    const s = settingOf('github.apiUrl');
    expect(s?.schema.safeParse('https://ghe.example.com/api/v3').success).toBe(true);
    expect(s?.schema.safeParse('http://ghe.example.com/api/v3').success).toBe(false);
    expect(s?.schema.safeParse('ghe.example.com').success).toBe(false);
  });

  it('keeps the units that the sessions use: minutes and hours in the registry, milliseconds in the config', () => {
    const c = config({ SESSION_IDLE_MINUTES: '30', SESSION_MAX_HOURS: '2' });
    expect(c.session.idleMs).toBe(30 * 60_000);
    expect(settingOf('session.idleMinutes')?.read(c)).toBe(30);
    expect(settingOf('session.maxHours')?.read(c)).toBe(2);
    const changed = settingOf('session.idleMinutes')?.write(c, 45);
    expect(changed?.session.idleMs).toBe(45 * 60_000);
    expect(changed?.session.maxMs).toBe(2 * 3_600_000);
  });

  describe('the merge gate settings', () => {
    const valid = (key: string, value: unknown) => settingOf(key)?.schema.safeParse(value).success;

    it('take only the values the design allows', () => {
      expect(valid('gate.mode', 'blocking')).toBe(true);
      expect(valid('gate.mode', 'strict')).toBe(false);
      expect(valid('gate.staleBrain', 'fail')).toBe(true);
      expect(valid('gate.staleBrain', 'ignore')).toBe(false);
      expect(valid('gate.failOn', ['breaks_now'])).toBe(true);
      expect(valid('gate.failOn', ['Breaks Now'])).toBe(false);
      expect(valid('gate.failOn', 'breaks_now')).toBe(false);
      expect(
        valid('gate.failOn', ['breaks_now', 'breaks_on_upgrade', 'at_risk', 'inrepo_high']),
      ).toBe(true);
      expect(valid('gate.failOn', ['something_new'])).toBe(false);
      expect(valid('gate.atRisk', 'warn')).toBe(true);
      expect(valid('gate.atRisk', 'fail')).toBe(true);
      expect(valid('gate.atRisk', 'ignore')).toBe(false);
      expect(valid('gate.atRisk', '')).toBe(false);
      expect(valid('gate.overrideLabel', 'ack: reviewed')).toBe(true);
      expect(valid('gate.overrideLabel', '<script>')).toBe(false);
    });

    it('offer exactly the options their schema accepts', () => {
      for (const key of ['gate.mode', 'gate.staleBrain', 'gate.atRisk']) {
        const s = settingOf(key);
        expect(s?.kind).toBe('choice');
        for (const option of s?.options ?? []) expect(valid(key, option), option).toBe(true);
      }
    });

    it('accept what a repo file accepts, so the two layers cannot disagree', () => {
      const file = (gate: string) => parseRepoConfig(`version: 1\ngate:\n${gate}`).ok;
      const cases: [string, string, unknown][] = [
        ['gate.atRisk', '  atRisk: Warn', 'Warn'],
        ['gate.atRisk', '  atRisk: ignore', 'ignore'],
        ['gate.atRisk', '  atRisk: fail', 'fail'],
        ['gate.overrideLabel', '  overrideLabel: "a<b"', 'a<b'],
        ['gate.failOn', '  failOn: [Breaks]', ['Breaks']],
      ];
      for (const [key, yaml, value] of cases) expect(valid(key, value), key).toBe(file(yaml));
    });

    it('take a wait for a verdict of 1 to 240 minutes, and open or closed when it runs out', () => {
      expect(valid('gate.timeoutMinutes', 15)).toBe(true);
      expect(valid('gate.timeoutMinutes', 1)).toBe(true);
      expect(valid('gate.timeoutMinutes', 240)).toBe(true);
      for (const bad of [0, 241, 1.5, '15', -1])
        expect(valid('gate.timeoutMinutes', bad), String(bad)).toBe(false);
      expect(valid('gate.onTimeout', 'open')).toBe(true);
      expect(valid('gate.onTimeout', 'closed')).toBe(true);
      expect(valid('gate.onTimeout', 'shut')).toBe(false);
      expect(settingOf('gate.timeoutMinutes')).toMatchObject({
        kind: 'integer',
        unit: 'minutes',
        default: 15,
      });
      expect(settingOf('gate.onTimeout')).toMatchObject({ kind: 'choice', default: 'open' });
    });

    it('accept what a repo file accepts for the wait, so the two layers cannot disagree', () => {
      const file = (gate: string) => parseRepoConfig(`version: 1\ngate:\n${gate}`).ok;
      for (const [yaml, value] of [
        ['  timeoutMinutes: 30', 30],
        ['  timeoutMinutes: 0', 0],
        ['  timeoutMinutes: 999', 999],
        ['  timeoutMinutes: "30"', '30'],
      ] as const)
        expect(valid('gate.timeoutMinutes', value), yaml).toBe(file(yaml));
      for (const [yaml, value] of [
        ['  onTimeout: closed', 'closed'],
        ['  onTimeout: shut', 'shut'],
      ] as const)
        expect(valid('gate.onTimeout', value), yaml).toBe(file(yaml));
    });

    it('read their deployment values from the environment', () => {
      const c = config({
        REVIEW_GATE_MODE: 'blocking',
        REVIEW_GATE_FAIL_ON: 'breaks_now, at_risk',
        REVIEW_GATE_OVERRIDE_LABEL: 'ack',
      });
      expect(settingOf('gate.mode')?.read(c)).toBe('blocking');
      expect(settingOf('gate.failOn')?.read(c)).toEqual(['breaks_now', 'at_risk']);
      expect(settingOf('gate.overrideLabel')?.read(c)).toBe('ack');
    });
  });

  describe('the hard limit on models', () => {
    const def = settingOf('limits.allowedModels');
    it('is a hard limit that applies at once, allows any model by default, and takes model names', () => {
      expect(def).toMatchObject({ group: 'hard-limits', apply: 'live', default: [] });
      expect(def?.schema.safeParse([]).success).toBe(true);
      expect(
        def?.schema.safeParse(['claude-sonnet-5-5', 'llama3.1:70b', 'org/model@v1']).success,
      ).toBe(true);
      for (const bad of ['x', [''], ['has space'], ['<b>'], ['a,b'], Array(101).fill('m')])
        expect(def?.schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    });

    it('reads its deployment value from the environment', () => {
      const c = config({ REVIEW_ALLOWED_MODELS: 'a, b' });
      expect(def?.read(c)).toEqual(['a', 'b']);
    });
  });

  describe('the hard limit on paths', () => {
    const def = settingOf('limits.blockedPaths');
    it('is a hard limit that applies at once and blocks the usual secret files by default', () => {
      expect(def).toMatchObject({ group: 'hard-limits', apply: 'live' });
      const blocked = pathMatcher(def?.default as string[]);
      for (const path of [
        '.env',
        'app/.env.local',
        'k/server.pem',
        'a/id_rsa',
        'a/secrets/x.json',
        '.npmrc',
      ])
        expect(blocked(path), path).toBe(true);
      for (const path of ['src/app.ts', 'README.md', 'docs/environment.md'])
        expect(blocked(path), path).toBe(false);
    });

    it('takes path patterns, refuses what is not one, and may be emptied', () => {
      expect(def?.schema.safeParse([]).success).toBe(true);
      expect(def?.schema.safeParse(['**/.env', 'src/*.ts']).success).toBe(true);
      for (const bad of ['x', [''], ['/abs'], ['../x'], ['a,b'], Array(101).fill('x')])
        expect(def?.schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    });

    it('reads its deployment value from the environment', () => {
      expect(def?.read(config({ REVIEW_BLOCKED_PATHS: '*.pem, secrets/**' }))).toEqual([
        '*.pem',
        'secrets/**',
      ]);
      expect(def?.read(config({ REVIEW_BLOCKED_PATHS: ' ' }))).toEqual([]);
    });
  });
});
