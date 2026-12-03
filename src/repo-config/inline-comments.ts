import type { InlineComments } from '../config/gate-values.js';
import type { SettingView } from '../settings/service.js';
import { REPO_SETTINGS, resolveRepoSettings } from './resolve.js';
import type { RepoConfigDoc } from './store.js';

/**
 * Whether a review of this repo places inline comments on the diff: the admin's
 * override for the repo, then the repo file, then the platform's value, the same order as the gate
 * and as the Repo config screen, read through the same function so the screen and the review cannot
 * disagree. A value that is not valid falls back to the next layer. The summary comment is not
 * affected: it is always posted.
 */
export function inlineCommentsOf(doc: RepoConfigDoc, platform: InlineComments): InlineComments {
  const views: SettingView[] = REPO_SETTINGS.map((def) => ({
    key: def.key,
    label: def.label,
    description: def.description,
    kind: def.kind,
    default: def.default,
    value: def.key === 'review.inlineComments' ? platform : def.default,
    source: 'default',
    applies: def.apply,
  }));
  const value = resolveRepoSettings(doc, views).find(
    (s) => s.key === 'review.inlineComments',
  )?.value;
  return value === 'disabled' ? 'disabled' : 'enabled';
}
