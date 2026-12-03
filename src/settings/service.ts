import type { Logger } from 'pino';
import { createAudited, type AuditContext } from '../audit/audited.js';
import type { AuditLog } from '../audit/audit-log.js';
import type { Config } from '../config/env.js';
import { ValidationError } from '../lib/errors.js';
import { deploymentItems, type DeploymentItem } from './deployment.js';
import {
  SETTING_GROUPS,
  SETTINGS,
  settingOf,
  type SettingApply,
  type SettingDef,
  type SettingGroupId,
  type SettingKind,
} from './registry.js';
import type { PlatformSettingsStore } from './store.js';

/** Where the value in use comes from, strongest first. */
export type SettingSource = 'custom' | 'deployment' | 'default';

export interface SettingView {
  key: string;
  label: string;
  description: string;
  kind: SettingKind;
  options?: string[];
  unit?: string;
  min?: number;
  max?: number;
  default: unknown;
  /** The value in use: the custom one, else the deployment one, else the default. */
  value: unknown;
  source: SettingSource;
  /** The value the deployment gives, when it gives one and a custom value hides it. */
  deploymentValue?: unknown;
  applies: SettingApply;
}

export interface GroupView {
  id: SettingGroupId;
  label: string;
  description: string;
  settings: SettingView[];
}

export interface PlatformSettingsView {
  groups: GroupView[];
  deployment: DeploymentItem[];
  updatedAt: Date | null;
  updatedBy: string | null;
}

export interface SettingsService {
  view(): Promise<PlatformSettingsView>;
  /** Changes some settings: a value sets one, `null` removes the custom value (back to the deployment value or the default). */
  update(changes: Record<string, unknown>, ctx: AuditContext): Promise<PlatformSettingsView>;
}

export interface SettingsServiceOptions {
  store: PlatformSettingsStore;
  audit: AuditLog;
  logger: Logger;
  /** The deployment config: what the environment and the defaults give, before any custom value. */
  base: Config;
  env?: NodeJS.ProcessEnv;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function createSettingsService(options: SettingsServiceOptions): SettingsService {
  const { store, base } = options;
  const env = options.env ?? process.env;
  const audited = createAudited(options.audit, options.logger);

  /** The custom value of a setting, if it has one that is valid. */
  const customOf = (
    def: SettingDef,
    values: Record<string, unknown>,
  ): { value: unknown } | undefined => {
    if (!(def.key in values)) return undefined;
    const parsed = def.schema.safeParse(values[def.key]);
    return parsed.success ? { value: parsed.data } : undefined;
  };

  const viewOf = (def: SettingDef, values: Record<string, unknown>): SettingView => {
    const custom = customOf(def, values);
    const envSet = (env[def.env] ?? '') !== '';
    const deployment = def.read(base);
    const source: SettingSource =
      custom !== undefined ? 'custom' : envSet ? 'deployment' : 'default';
    return {
      key: def.key,
      label: def.label,
      description: def.description,
      kind: def.kind,
      ...(def.options !== undefined && { options: [...def.options] }),
      ...(def.unit !== undefined && { unit: def.unit }),
      ...(def.min !== undefined && { min: def.min }),
      ...(def.max !== undefined && { max: def.max }),
      default: def.default,
      value: custom !== undefined ? custom.value : deployment,
      source,
      ...(custom !== undefined && envSet && { deploymentValue: deployment }),
      applies: def.apply,
    };
  };

  const view = async (): Promise<PlatformSettingsView> => {
    const stored = await store.get();
    return {
      groups: SETTING_GROUPS.map((group) => ({
        ...group,
        settings: SETTINGS.filter((s) => s.group === group.id).map((s) => viewOf(s, stored.values)),
      })),
      deployment: deploymentItems(base, env),
      updatedAt: stored.updatedAt ?? null,
      updatedBy: stored.updatedBy ?? null,
    };
  };

  return {
    view,

    async update(changes, ctx) {
      const entries = Object.entries(changes);
      if (entries.length === 0) throw new ValidationError(['changes: change at least one setting']);
      const issues: string[] = [];
      const set: Record<string, unknown> = {};
      const unset: string[] = [];
      for (const [key, value] of entries) {
        const def = settingOf(key);
        if (def === undefined) {
          issues.push(`${key}: not a setting`);
          continue;
        }
        if (value === null) {
          unset.push(key);
          continue;
        }
        const parsed = def.schema.safeParse(value);
        if (parsed.success) set[key] = parsed.data;
        else issues.push(`${key}: ${parsed.error.issues[0]?.message ?? 'not a valid value'}`);
      }
      if (issues.length > 0) throw new ValidationError(issues);

      const before = await store.get();
      const valueAfter = (def: SettingDef): unknown => {
        if (def.key in set) return set[def.key];
        // A reset: the value is what the next layer gives.
        const kept = Object.entries(before.values).filter(([k]) => k !== def.key);
        return viewOf(def, Object.fromEntries(kept)).value;
      };
      const now = Object.fromEntries(
        [...Object.keys(set), ...unset].map((key) => {
          const def = settingOf(key) as SettingDef;
          return [key, { from: viewOf(def, before.values).value, to: valueAfter(def) }];
        }),
      );
      // A change that leaves the value as it was is not recorded as one.
      const real = Object.entries(now).filter(([, v]) => !same(v.from, v.to));
      // Nothing to store either: every value is already stored as it is, and every reset is of a
      // setting that was never changed. Pressing Save twice leaves no second entry and no new "updated by".
      const alreadyStored =
        Object.entries(set).every(
          ([key, value]) => key in before.values && same(before.values[key], value),
        ) && unset.every((key) => !(key in before.values));
      if (alreadyStored) return view();
      await audited(
        ctx,
        {
          action: 'settings.update',
          target: { type: 'settings', id: 'platform' },
          details: { changed: Object.fromEntries(real), reset: unset },
        },
        () => store.change({ set, unset }, ctx.actor),
      );
      return view();
    },
  };
}
