import type { Logger } from 'pino';
import { createAudited, type AuditContext } from '../audit/audited.js';
import type { AuditLog } from '../audit/audit-log.js';
import { RepoNotRegisteredError } from '../brain/errors.js';
import type { BrainStore } from '../brain/store.js';
import { ValidationError } from '../lib/errors.js';
import { SETTINGS } from '../settings/registry.js';
import type { SettingsService, SettingView } from '../settings/service.js';
import {
  hardLimitRows,
  REPO_SETTINGS,
  resolveRepoSettings,
  type RepoSettingView,
} from './resolve.js';
import type { ConfigIssue, RepoConfigDoc, RepoConfigStore } from './store.js';

export interface RepoConfigView {
  repoId: string;
  /** What the repo file on the tracked branch gave when last read. `null` before the first scan read it. */
  file: {
    state: 'absent' | 'valid' | 'invalid';
    commitSha: string;
    readAt: Date;
    errors: ConfigIssue[];
    warnings: ConfigIssue[];
  } | null;
  /** Who last changed the admin's override for this repo; `null` when it has never had one. */
  override: { updatedAt: Date; updatedBy: string } | null;
  settings: RepoSettingView[];
}

export interface RepoConfigService {
  view(repoId: string): Promise<RepoConfigView>;
  /** Sets the admin's override of some settings for the repo, `null` removes one. */
  change(
    repoId: string,
    changes: Record<string, unknown>,
    ctx: AuditContext,
  ): Promise<RepoConfigView>;
}

export interface RepoConfigServiceOptions {
  store: () => Promise<BrainStore>;
  configs: RepoConfigStore;
  settings: SettingsService;
  audit: AuditLog;
  logger: Logger;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const HARD_LIMIT_KEYS = new Set(
  SETTINGS.filter((s) => s.group === 'hard-limits').map((s) => s.key),
);

export function createRepoConfigService(options: RepoConfigServiceOptions): RepoConfigService {
  const { configs } = options;
  const audited = createAudited(options.audit, options.logger);

  const requireRepo = async (repoId: string) => {
    if ((await (await options.store()).getRepo(repoId)) === undefined)
      throw new RepoNotRegisteredError(repoId);
  };

  const platformOf = async (): Promise<SettingView[]> =>
    (await options.settings.view()).groups.find((g) => g.id === 'merge-gate')?.settings ?? [];
  const hardLimitsOf = async (): Promise<SettingView[]> =>
    (await options.settings.view()).groups.find((g) => g.id === 'hard-limits')?.settings ?? [];

  const viewOf = (
    repoId: string,
    doc: RepoConfigDoc,
    platform: SettingView[],
    hardLimits: SettingView[],
  ): RepoConfigView => ({
    repoId,
    file:
      doc.file === undefined
        ? null
        : {
            state: doc.file.state,
            commitSha: doc.file.commitSha,
            readAt: doc.file.readAt,
            errors: doc.file.errors,
            warnings: doc.file.warnings,
          },
    override:
      doc.override === undefined
        ? null
        : { updatedAt: doc.override.updatedAt, updatedBy: doc.override.updatedBy },
    settings: [...resolveRepoSettings(doc, platform), ...hardLimitRows(hardLimits)],
  });

  return {
    async view(repoId) {
      await requireRepo(repoId);
      return viewOf(repoId, await configs.get(repoId), await platformOf(), await hardLimitsOf());
    },

    async change(repoId, changes, ctx) {
      await requireRepo(repoId);
      const entries = Object.entries(changes);
      if (entries.length === 0) throw new ValidationError(['changes: change at least one setting']);
      const issues: string[] = [];
      const set: Record<string, unknown> = {};
      const unset: string[] = [];
      for (const [key, value] of entries) {
        const def = REPO_SETTINGS.find((s) => s.key === key);
        if (def === undefined) {
          issues.push(
            HARD_LIMIT_KEYS.has(key)
              ? `${key}: a hard limit of the whole hub, set in Settings, that no repo can change`
              : `${key}: not a setting a repo can differ on`,
          );
        } else if (value === null) {
          unset.push(key);
        } else {
          const parsed = def.schema.safeParse(value);
          if (parsed.success) set[key] = parsed.data;
          else issues.push(`${key}: ${parsed.error.issues[0]?.message ?? 'not a valid value'}`);
        }
      }
      if (issues.length > 0) throw new ValidationError(issues);

      const platform = await platformOf();
      const before = await configs.get(repoId);
      const afterValues = Object.fromEntries(
        Object.entries({ ...(before.override?.values ?? {}), ...set }).filter(
          ([key]) => !unset.includes(key),
        ),
      );
      const after: RepoConfigDoc = {
        ...before,
        override: { values: afterValues, updatedAt: new Date(), updatedBy: ctx.actor },
      };
      const was = new Map(resolveRepoSettings(before, platform).map((s) => [s.key, s.value]));
      const now = resolveRepoSettings(after, platform);
      const changed = Object.fromEntries(
        now
          .filter(
            (s) =>
              [...Object.keys(set), ...unset].includes(s.key) && !same(was.get(s.key), s.value),
          )
          .map((s) => [s.key, { from: was.get(s.key), to: s.value }]),
      );
      await audited(
        ctx,
        {
          action: 'repo.config-update',
          target: { type: 'repo', id: repoId },
          details: { changed, reset: unset },
        },
        () => configs.changeOverride(repoId, { set, unset }, ctx.actor),
      );
      return viewOf(repoId, await configs.get(repoId), platform, await hardLimitsOf());
    },
  };
}
