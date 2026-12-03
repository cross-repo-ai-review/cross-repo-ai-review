import type { Logger } from 'pino';
import type { Config } from '../config/env.js';
import { applySettings } from './apply.js';
import { SETTINGS, type SettingDef } from './registry.js';
import type { PlatformSettingsStore } from './store.js';

/** How often a process looks at the stored settings, so a change applies within seconds. */
export const LIVE_REFRESH_MS = 5_000;

/** A setting that applies after a restart, whose stored value differs from the one this process runs with. */
export interface PendingRestart {
  key: string;
  label: string;
  /** The value this process runs with. */
  running: unknown;
  /** The value the settings now say. */
  wanted: unknown;
}

export type LiveListener = (config: Config, changed: readonly string[]) => void;

export interface LiveConfig {
  /**
   * The config with the settings that apply at once (`apply: 'live'`) as they are now, and every
   * other setting as it was when the process started. Read it where a value is used, not once.
   */
  current(): Config;
  /**
   * The settings that apply after a restart and that the stored settings now give another value
   * than this process runs with: what a restart would change. Empty when nothing is waiting.
   */
  pending(): readonly PendingRestart[];
  /** Called with the new config and the keys that changed, whenever a refresh finds a change. */
  onChange(listener: LiveListener): () => void;
  /** Looks at the stored settings now. The interval does it too. */
  refresh(): Promise<void>;
  close(): void;
}

export interface LiveConfigOptions {
  /** The deployment's config, before any custom value: what a reset falls back to. */
  base: Config;
  /** The config the process started with: the custom values at that moment applied. */
  startup: Config;
  store: PlatformSettingsStore;
  logger: Logger;
  intervalMs?: number;
}

const LIVE: readonly SettingDef[] = SETTINGS.filter((s) => s.apply === 'live');
const RESTART: readonly SettingDef[] = SETTINGS.filter((s) => s.apply === 'restart');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Keeps the settings that apply at once up to date in a running process.
 * The stored settings are read every few seconds, and only the settings declared `live` are taken
 * from them: the others keep the value the process started with, because they say they apply after
 * a restart. A failed read keeps the last values and is tried again, and a stored value outside its
 * limits is ignored, as it is at start, so neither can stop the process.
 */
export function createLiveConfig(options: LiveConfigOptions): LiveConfig {
  const { base, startup, store, logger } = options;
  let current = startup;
  let pending: readonly PendingRestart[] = [];
  const listeners = new Set<LiveListener>();
  let ignoredSeen = '';
  let failing = false;

  const refresh = async (): Promise<void> => {
    let stored;
    try {
      stored = await store.get();
    } catch (err) {
      // Said once, not every few seconds, until a read works again.
      if (!failing)
        logger.warn({ err }, 'the custom settings could not be read, keeping the last ones');
      failing = true;
      return;
    }
    failing = false;
    const { config: effective, ignored } = applySettings(base, stored.values);
    const signature = JSON.stringify(ignored);
    if (signature !== ignoredSeen) {
      ignoredSeen = signature;
      for (const item of ignored)
        logger.warn({ setting: item.key, reason: item.reason }, 'a custom setting was ignored');
    }
    // What a restart would change: the settings that wait for one, and now say something else.
    pending = RESTART.filter((def) => !same(def.read(startup), def.read(effective))).map((def) => ({
      key: def.key,
      label: def.label,
      running: def.read(startup),
      wanted: def.read(effective),
    }));
    let next = startup;
    for (const def of LIVE) next = def.write(next, def.read(effective));
    const changed = LIVE.filter((def) => !same(def.read(next), def.read(current))).map(
      (def) => def.key,
    );
    if (changed.length === 0) return;
    current = next;
    logger.info({ settings: changed }, 'settings changed, applied at once');
    for (const listener of listeners) {
      try {
        listener(current, changed);
      } catch (err) {
        logger.error({ err }, 'a listener of a settings change failed');
      }
    }
  };

  const timer = setInterval(() => {
    void refresh();
  }, options.intervalMs ?? LIVE_REFRESH_MS);
  timer.unref();

  return {
    current: () => current,
    pending: () => pending,
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    close() {
      clearInterval(timer);
    },
  };
}
