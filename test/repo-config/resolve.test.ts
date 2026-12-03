import { describe, expect, it } from 'vitest';
import { parseRepoConfig } from '../../src/config/repo-file.js';
import {
  FILE_VALUE,
  fileValuesOf,
  hardLimitRows,
  resolveRepoSettings,
} from '../../src/repo-config/resolve.js';
import type { RepoConfigDoc } from '../../src/repo-config/store.js';
import { SETTINGS } from '../../src/settings/registry.js';
import type { SettingView } from '../../src/settings/service.js';

const platform: SettingView[] = SETTINGS.filter((s) => s.group === 'merge-gate').map((s) => ({
  key: s.key,
  label: s.label,
  description: s.description,
  kind: s.kind,
  default: s.default,
  value: s.default,
  source: 'default',
  applies: s.apply,
}));
const file = (
  values: Record<string, unknown>,
  state: 'valid' | 'invalid' = 'valid',
): RepoConfigDoc => ({
  file: { state, commitSha: 'a'.repeat(40), readAt: new Date(), errors: [], warnings: [], values },
});
const of = (view: ReturnType<typeof resolveRepoSettings>, key: string) =>
  view.find((s) => s.key === key);

describe('the settings of a repo', () => {
  it('lists every setting of the Merge Gate group and nothing else', () => {
    expect(Object.keys(FILE_VALUE).sort()).toEqual(
      SETTINGS.filter((s) => s.group === 'merge-gate')
        .map((s) => s.key)
        .sort(),
    );
    expect(
      resolveRepoSettings({}, platform)
        .map((s) => s.key)
        .sort(),
    ).toEqual(Object.keys(FILE_VALUE).sort());
  });

  it('uses the platform value, and says where that comes from, when the repo says nothing', () => {
    const custom = platform.map((s) =>
      s.key === 'gate.mode' ? { ...s, value: 'blocking', source: 'custom' as const } : s,
    );
    expect(of(resolveRepoSettings({}, custom), 'gate.mode')).toMatchObject({
      value: 'blocking',
      source: 'custom',
      platformValue: 'blocking',
    });
    expect(of(resolveRepoSettings({}, custom), 'gate.atRisk')).toMatchObject({
      value: 'warn',
      source: 'default',
    });
  });

  it('takes the repo file over the platform, and the admin override over the file', () => {
    const doc: RepoConfigDoc = {
      ...file({ 'gate.mode': 'blocking', 'gate.atRisk': 'fail' }),
      override: { values: { 'gate.mode': 'advisory' }, updatedAt: new Date(), updatedBy: 'user:a' },
    };
    const view = resolveRepoSettings(doc, platform);
    expect(of(view, 'gate.mode')).toMatchObject({
      value: 'advisory',
      source: 'repo-override',
      platformValue: 'advisory',
    });
    expect(of(view, 'gate.atRisk')).toMatchObject({
      value: 'fail',
      source: 'repo-file',
      platformValue: 'warn',
    });
    expect(of(view, 'gate.staleBrain')).toMatchObject({
      value: 'use_last_good',
      source: 'default',
    });
  });

  it('does not use a repo file that has errors', () => {
    expect(
      of(resolveRepoSettings(file({ 'gate.mode': 'blocking' }, 'invalid'), platform), 'gate.mode'),
    ).toMatchObject({
      value: 'advisory',
      source: 'default',
    });
  });

  it('falls back to the next layer for a value that is not valid, instead of passing it on', () => {
    const doc: RepoConfigDoc = {
      ...file({ 'gate.mode': 'blocking', 'gate.overrideLabel': '<b>' }),
      override: { values: { 'gate.mode': 'strict' }, updatedAt: new Date(), updatedBy: 'user:a' },
    };
    const view = resolveRepoSettings(doc, platform);
    expect(of(view, 'gate.mode')).toMatchObject({ value: 'blocking', source: 'repo-file' });
    expect(of(view, 'gate.overrideLabel')).toMatchObject({
      value: 'cross-repo-ack',
      source: 'default',
    });
  });

  it('reads the gate settings out of a parsed repo file, and only those', () => {
    const parsed = parseRepoConfig(
      'version: 1\ntrackedBranch: main\ngate:\n  mode: blocking\n  failOn: [breaks_now]\n',
    );
    if (!parsed.ok) throw new Error('should parse');
    expect(fileValuesOf(parsed.config)).toEqual({
      'gate.mode': 'blocking',
      'gate.failOn': ['breaks_now'],
    });
  });

  describe('the hard limits of the hub', () => {
    const limits: SettingView[] = SETTINGS.filter((s) => s.group === 'hard-limits').map((s) => ({
      key: s.key,
      label: s.label,
      description: s.description,
      kind: s.kind,
      default: s.default,
      value: s.key === 'limits.maxTokensPerRun' ? 250_000 : s.default,
      source: s.key === 'limits.maxTokensPerRun' ? 'custom' : 'default',
      applies: s.apply,
    }));

    it('are listed with the source hard-limit and the platform value, with where that comes from', () => {
      const rows = hardLimitRows(limits);
      expect(rows.map((r) => r.key).sort()).toEqual([
        'limits.allowedModels',
        'limits.blockedPaths',
        'limits.maxTokensPerRun',
      ]);
      for (const row of rows) expect(row.source).toBe('hard-limit');
      expect(rows.find((r) => r.key === 'limits.maxTokensPerRun')).toMatchObject({
        value: 250_000,
        platformValue: 250_000,
        platformSource: 'custom',
      });
    });

    it('are not repo settings: neither the repo file nor an override has a key for them', () => {
      expect(Object.keys(FILE_VALUE).some((k) => k.startsWith('limits.'))).toBe(false);
      const doc: RepoConfigDoc = {
        override: {
          values: { 'limits.maxTokensPerRun': 1, 'limits.allowedModels': ['x'] },
          updatedAt: new Date(),
          updatedBy: 'user:a',
        },
        ...file({ 'limits.blockedPaths': [] }),
      };
      expect(resolveRepoSettings(doc, [...platform, ...limits]).map((s) => s.key)).not.toContain(
        'limits.maxTokensPerRun',
      );
    });
  });
});
