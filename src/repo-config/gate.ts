import type { FailOn } from '../config/gate-values.js';
import { isFailOn } from '../config/gate-values.js';
import type { GateSettings } from '../review/gate.js';
import type { SettingView } from '../settings/service.js';
import { REPO_SETTINGS, resolveRepoSettings } from './resolve.js';
import type { RepoConfigDoc } from './store.js';

/**
 * The gate a review of this repo runs under: the admin's override for the repo, then the repo file,
 * then the platform's value. It is the same order as the Repo config screen, and
 * it uses the same function, so the screen and the review cannot disagree. A value that is not
 * valid falls back to the next layer, and an unknown `failOn` value is left out.
 */
export function gateOf(doc: RepoConfigDoc, platform: GateSettings): GateSettings {
  const platformValues: Record<string, unknown> = {
    'gate.mode': platform.mode,
    'gate.failOn': [...platform.failOn],
    'gate.atRisk': platform.atRisk,
    'gate.staleBrain': platform.staleBrain,
    'gate.timeoutMinutes': platform.timeoutMinutes,
    'gate.onTimeout': platform.onTimeout,
    'gate.overrideLabel': platform.overrideLabel,
  };
  const views: SettingView[] = REPO_SETTINGS.map((def) => ({
    key: def.key,
    label: def.label,
    description: def.description,
    kind: def.kind,
    default: def.default,
    value: platformValues[def.key],
    source: 'default',
    applies: def.apply,
  }));
  const value = (key: string): unknown =>
    resolveRepoSettings(doc, views).find((s) => s.key === key)?.value;
  const failOn = value('gate.failOn');
  return {
    mode: value('gate.mode') as GateSettings['mode'],
    failOn: (Array.isArray(failOn) ? failOn : []).filter(
      (v): v is FailOn => typeof v === 'string' && isFailOn(v),
    ),
    atRisk: value('gate.atRisk') as GateSettings['atRisk'],
    staleBrain: value('gate.staleBrain') as GateSettings['staleBrain'],
    timeoutMinutes: value('gate.timeoutMinutes') as number,
    onTimeout: value('gate.onTimeout') as GateSettings['onTimeout'],
    overrideLabel: value('gate.overrideLabel') as string,
  };
}
