import type { ProviderDoc, ProviderRole, ProviderRoles } from './settings.js';

/**
 * Whether a provider may be given code of a repo (architecture: Security, Where code goes). It
 * must be enabled, and either local, or external with an admin's acknowledgement for a repo that
 * is not marked local-only. This is the one place that decides, so no caller has its own idea.
 */
export function mayReceiveCode(provider: ProviderDoc, repo: { localOnly: boolean }): boolean {
  if (!provider.enabled) return false;
  if (provider.dataLocation === 'local') return true;
  return provider.acknowledgedAt !== undefined && !repo.localOnly;
}

/**
 * Whether the hub's hard limit on models lets this provider's model be used. An
 * empty list allows any model. A repo has no say in it.
 */
export function modelAllowed(provider: ProviderDoc, allowedModels: readonly string[]): boolean {
  return allowedModels.length === 0 || allowedModels.includes(provider.model);
}

export type Resolution =
  | { provider: ProviderDoc; via: 'role' | 'fallback' }
  | { provider: undefined; reason: 'role-not-mapped' | 'provider-missing' | 'blocked-by-policy' };

/**
 * The provider to use for a role on a repo: the role's own first, then the fallback. If neither
 * may receive the repo's code, or has a model the hard limit does not allow, there is no model,
 * and the review stays deterministic-only.
 */
export function resolveProvider(
  role: ProviderRole,
  roles: ProviderRoles,
  providers: ReadonlyMap<string, ProviderDoc>,
  repo: { localOnly: boolean },
  allowedModels: readonly string[] = [],
): Resolution {
  const named = [
    ['role', roles[role]],
    ['fallback', roles.fallback],
  ] as const;
  let blocked = false;
  let missing = false;
  for (const [via, name] of named) {
    if (name === undefined) continue;
    const provider = providers.get(name);
    if (provider === undefined) {
      missing = true;
    } else if (mayReceiveCode(provider, repo) && modelAllowed(provider, allowedModels)) {
      return { provider, via };
    } else {
      blocked = true;
    }
  }
  if (blocked) return { provider: undefined, reason: 'blocked-by-policy' };
  return { provider: undefined, reason: missing ? 'provider-missing' : 'role-not-mapped' };
}
