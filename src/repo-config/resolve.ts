import type { RepoConfig } from '../config/repo-file.js';
import { SETTINGS, type SettingDef, type SettingKind } from '../settings/registry.js';
import type { SettingSource, SettingView } from '../settings/service.js';
import type { RepoConfigDoc } from './store.js';

/**
 * Where the value of a review setting for one repo comes from, strongest first.
 * The hub's hard limits sit above all of these and arrive in the last step of the decision.
 */
export type RepoSettingSource = 'hard-limit' | 'repo-override' | 'repo-file' | SettingSource;

export interface RepoSettingView {
  key: string;
  label: string;
  description: string;
  kind: SettingKind;
  options?: string[];
  default: unknown;
  /** The value reviews of this repo use. */
  value: unknown;
  source: RepoSettingSource;
  /** What the platform gives this repo when neither an override nor the repo file says anything. */
  platformValue: unknown;
  platformSource: SettingSource;
}

/** How each setting is spelled in the repo file. A repo setting of the Merge Gate group must be listed here. */
export const FILE_VALUE: Readonly<Record<string, (config: RepoConfig) => unknown>> = {
  'gate.mode': (c) => c.gate?.mode,
  'gate.failOn': (c) => c.gate?.failOn,
  'gate.atRisk': (c) => c.gate?.atRisk,
  'gate.staleBrain': (c) => c.gate?.staleBrain,
  'gate.timeoutMinutes': (c) => c.gate?.timeoutMinutes,
  'gate.onTimeout': (c) => c.gate?.onTimeout,
  'gate.overrideLabel': (c) => c.gate?.overrideLabel,
  'review.inlineComments': (c) => c.comments?.inline,
};

/** The settings a repo can differ on. */
export const REPO_SETTINGS: readonly SettingDef[] = SETTINGS.filter((s) => s.key in FILE_VALUE);

/** The values of a parsed repo file that are repo settings, by key. */
export function fileValuesOf(config: RepoConfig): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, read] of Object.entries(FILE_VALUE)) {
    const value = read(config);
    if (value !== undefined) values[key] = value;
  }
  return values;
}

/**
 * The hub's hard limits as a repo sees them: the platform value, which nothing about the repo can
 * change, with the source `hard-limit`. They are not repo settings, so the repo file and the admin's
 * override have no key for them.
 */
export function hardLimitRows(platform: readonly SettingView[]): RepoSettingView[] {
  return platform.map((s) => ({
    key: s.key,
    label: s.label,
    description: s.description,
    kind: s.kind,
    ...(s.options !== undefined && { options: s.options }),
    default: s.default,
    value: s.value,
    source: 'hard-limit' as const,
    platformValue: s.value,
    platformSource: s.source,
  }));
}

/**
 * The effective value of every repo setting: the admin's override for the repo, then the repo file,
 * then the platform value. A value is checked again here against the registry, so one written
 * straight into the database falls back to the next layer instead of reaching a review.
 */
export function resolveRepoSettings(
  doc: RepoConfigDoc,
  platform: readonly SettingView[],
): RepoSettingView[] {
  const fileValues = doc.file?.state === 'valid' ? doc.file.values : {};
  return REPO_SETTINGS.flatMap((def) => {
    const base = platform.find((s) => s.key === def.key);
    if (base === undefined) return [];
    const valid = (values: Record<string, unknown> | undefined) => {
      const parsed =
        values !== undefined && def.key in values
          ? def.schema.safeParse(values[def.key])
          : undefined;
      return parsed?.success === true ? { value: parsed.data } : undefined;
    };
    const override = valid(doc.override?.values);
    const file = valid(fileValues);
    const [value, source]: [unknown, RepoSettingSource] =
      override !== undefined
        ? [override.value, 'repo-override']
        : file !== undefined
          ? [file.value, 'repo-file']
          : [base.value, base.source];
    return [
      {
        key: def.key,
        label: def.label,
        description: def.description,
        kind: def.kind,
        ...(def.options !== undefined && { options: [...def.options] }),
        default: def.default,
        value,
        source,
        platformValue: base.value,
        platformSource: base.source,
      },
    ];
  });
}
