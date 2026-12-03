import type { Logger } from 'pino';
import type { Config } from '../config/env.js';
import { settingOf } from './registry.js';
import type { PlatformSettingsStore } from './store.js';

export interface AppliedSettings {
  config: Config;
  /** The keys whose custom value is now in the config. */
  applied: string[];
  /** Custom values that were not used, with why. Never stops the hub: the next layer is used. */
  ignored: { key: string; reason: string }[];
}

/**
 * The config with an admin's custom values in place of the deployment ones. A value is checked
 * again here: one written straight into the database, or left over from
 * a release with other limits, is ignored and reported, and the deployment value is used.
 */
export function applySettings(base: Config, values: Record<string, unknown>): AppliedSettings {
  let config = base;
  const applied: string[] = [];
  const ignored: { key: string; reason: string }[] = [];
  for (const [key, value] of Object.entries(values)) {
    const def = settingOf(key);
    if (def === undefined) {
      ignored.push({ key, reason: 'not a setting this release knows' });
      continue;
    }
    const parsed = def.schema.safeParse(value);
    if (!parsed.success) {
      ignored.push({ key, reason: parsed.error.issues[0]?.message ?? 'not a valid value' });
      continue;
    }
    config = def.write(config, parsed.data);
    applied.push(key);
  }
  return { config, applied, ignored };
}

/** What a process starts with: its deployment config plus the custom values stored in the database. */
export async function loadEffectiveConfig(
  base: Config,
  store: PlatformSettingsStore,
  logger: Logger,
): Promise<Config> {
  const { values } = await store.get();
  const { config, applied, ignored } = applySettings(base, values);
  if (applied.length > 0) logger.info({ settings: applied }, 'custom settings applied');
  for (const item of ignored)
    logger.warn({ setting: item.key, reason: item.reason }, 'a custom setting was ignored');
  return config;
}
