import type { Logger } from 'pino';
import type { AuditLog } from '../audit/audit-log.js';
import { createAudited, type AuditContext } from '../audit/audited.js';
import {
  ProviderNotFoundError,
  type NewProvider,
  type ProviderRoles,
  type ProviderSettings,
} from '../providers/settings.js';
import { decodeOffset, nextCursorOf, type ListQuery } from '../lib/list-query.js';
import type { ProviderSort } from '../providers/settings.js';
import type { ConnectionReport } from '../providers/types.js';
import { providerViewOf, type ProviderView } from './provider-views.js';

export interface ProvidersPage {
  items: ProviderView[];
  nextCursor: string | null;
}

/**
 * The model providers, for the admin UI (architecture: Model providers). Reads show a provider
 * and whether it has a key, never the key. Every change leaves an audit entry under the person,
 * and the person is who is recorded as having acknowledged an external provider. The audit
 * details name what changed and never carry a credential.
 */
export interface ProvidersListQuery extends ListQuery {
  sort?: ProviderSort;
}

export interface ProviderAdminService {
  list(query: ProvidersListQuery): Promise<ProvidersPage>;
  get(name: string): Promise<ProviderView>;
  add(input: NewProvider, ctx: AuditContext): Promise<ProviderView>;
  setEnabled(name: string, enabled: boolean, ctx: AuditContext): Promise<ProviderView>;
  remove(name: string, ctx: AuditContext): Promise<{ name: string }>;
  /** Runs the connection test. A provider that fails it is a result, not an error. */
  test(name: string, ctx: AuditContext): Promise<ConnectionReport>;
  roles(): Promise<ProviderRoles>;
  setRoles(roles: ProviderRoles, ctx: AuditContext): Promise<ProviderRoles>;
}

export interface ProviderAdminOptions {
  settings: ProviderSettings;
  audit: AuditLog;
  logger: Logger;
  fetch?: typeof fetch;
}

export function createProviderAdminService(options: ProviderAdminOptions): ProviderAdminService {
  const { settings, audit, logger } = options;
  const audited = createAudited(audit, logger);

  const view = async (name: string): Promise<ProviderView> => {
    const doc = await settings.get(name);
    if (doc === undefined) throw new ProviderNotFoundError(name);
    return providerViewOf(doc, await settings.hasCredential(name));
  };

  return {
    async list({ limit, cursor, q, sort, order }) {
      const offset = decodeOffset(cursor);
      const page = await settings.page({
        limit,
        offset,
        ...(q !== undefined && { q }),
        ...(sort !== undefined && { sort }),
        ...(order !== undefined && { order }),
      });
      return {
        items: await Promise.all(
          page.items.map(async (d) => providerViewOf(d, await settings.hasCredential(d.name))),
        ),
        nextCursor: nextCursorOf(offset, page.items.length, page.total),
        total: page.total,
      };
    },

    get: view,

    async add(input, ctx) {
      const { credential, acknowledgeExternal, ...fields } = input;
      await audited(
        ctx,
        {
          action: 'provider.add',
          target: { type: 'provider', id: input.name },
          details: {
            after: {
              type: fields.type,
              model: fields.model,
              ...(fields.baseUrl !== undefined && { baseUrl: fields.baseUrl }),
              dataLocation: fields.dataLocation,
              hasCredential: credential !== undefined,
              acknowledgedExternal: acknowledgeExternal === true,
            },
          },
        },
        // The person who is signed in is the one who agrees that code may leave the network.
        () => settings.add(input, ctx.actor),
      );
      return view(input.name);
    },

    async setEnabled(name, enabled, ctx) {
      const before = await settings.get(name);
      if (before === undefined) throw new ProviderNotFoundError(name);
      await audited(
        ctx,
        {
          action: enabled ? 'provider.enable' : 'provider.disable',
          target: { type: 'provider', id: name },
          details: { changes: { enabled: { from: before.enabled, to: enabled } } },
        },
        () => settings.setEnabled(name, enabled, ctx.actor),
      );
      return view(name);
    },

    async remove(name, ctx) {
      const before = await settings.get(name);
      if (before === undefined) throw new ProviderNotFoundError(name);
      await audited(
        ctx,
        {
          action: 'provider.remove',
          target: { type: 'provider', id: name },
          details: {
            before: { type: before.type, model: before.model, dataLocation: before.dataLocation },
          },
        },
        () => settings.remove(name),
      );
      return { name };
    },

    async test(name, ctx) {
      if ((await settings.get(name)) === undefined) throw new ProviderNotFoundError(name);
      return audited(
        ctx,
        { action: 'provider.test', target: { type: 'provider', id: name } },
        async () => (await settings.build(name, options.fetch)).testConnection(),
      );
    },

    roles: () => settings.roles(),

    async setRoles(roles, ctx) {
      const before = await settings.roles();
      const changes: Record<string, { from: string | null; to: string | null }> = {};
      for (const key of ['reasoning', 'summary', 'extraction', 'fallback'] as const)
        if ((before[key] ?? null) !== (roles[key] ?? null))
          changes[key] = { from: before[key] ?? null, to: roles[key] ?? null };
      return audited(
        ctx,
        {
          action: 'provider.roles',
          target: { type: 'provider-roles', id: 'roles' },
          details: { changes },
        },
        () => settings.setRoles(roles, ctx.actor),
      );
    },
  };
}
