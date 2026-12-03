import { z } from '../lib/zod.js';
import { PROVIDER_TYPES, type ConnectionReport } from '../providers/types.js';
import type { ProviderDoc, ProviderRoles } from '../providers/settings.js';

export const providerNameParam = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,54}$/)
  .openapi({
    description: 'A letter, then letters, digits or `-`; up to 55 characters.',
    example: 'local-ollama',
  });

/** A provider as the API shows it: never its credential, only whether one is stored. */
export const providerViewSchema = z
  .object({
    name: providerNameParam,
    type: z.enum(PROVIDER_TYPES),
    model: z.string(),
    baseUrl: z.string().nullable(),
    apiVersion: z.string().nullable(),
    command: z.string().nullable(),
    contextWindow: z.number().int(),
    maxOutputTokens: z.number().int(),
    supportsJsonOutput: z.boolean(),
    temperature: z.number(),
    timeoutMs: z.number().int(),
    maxConcurrency: z.number().int(),
    dataLocation: z.enum(['local', 'external']).openapi({
      description:
        '`external` means code of a repo that is not `localOnly` may be sent to this provider.',
    }),
    acknowledgedBy: z.string().nullable().openapi({
      description: 'Who agreed that code may leave the network; set exactly when `external`.',
      example: 'user:alice@acme.com',
    }),
    acknowledgedAt: z.iso.datetime().nullable(),
    enabled: z.boolean(),
    hasCredential: z.boolean().openapi({
      description: 'Whether a key is stored. The key itself is never returned.',
    }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().nullable(),
  })
  .openapi('Provider');

export const providersPageSchema = z
  .object({
    items: z.array(providerViewSchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many providers match the search, across all pages.',
    }),
  })
  .openapi('ProvidersPage');

const roleName = providerNameParam.nullable();
export const providerRolesSchema = z
  .object({
    reasoning: roleName.openapi({ description: 'Planner, impact analyser, fix writer, verifier.' }),
    summary: roleName.openapi({ description: 'The summary comment.' }),
    extraction: roleName.openapi({ description: 'Ambiguous usages found while scanning.' }),
    fallback: roleName.openapi({
      description: 'Used when the role’s own provider may not be given a repo’s code.',
    }),
  })
  .openapi('ProviderRoles');

export const connectionReportSchema = z
  .object({
    ok: z.boolean(),
    checks: z.array(
      z.object({
        name: z.string().openapi({ example: 'auth' }),
        ok: z.boolean(),
        detail: z.string().optional(),
      }),
    ),
    tokensPerSecond: z.number().optional(),
  })
  .openapi('ConnectionReport');

export const providerRemovedSchema = z
  .object({ name: providerNameParam })
  .openapi('ProviderRemoved');

export type ProviderView = z.infer<typeof providerViewSchema>;
export type ProviderRolesView = z.infer<typeof providerRolesSchema>;
export type ConnectionReportView = z.infer<typeof connectionReportSchema>;

export function providerViewOf(doc: ProviderDoc, hasCredential: boolean): ProviderView {
  return {
    name: doc.name,
    type: doc.type,
    model: doc.model,
    baseUrl: doc.baseUrl ?? null,
    apiVersion: doc.apiVersion ?? null,
    command: doc.command ?? null,
    contextWindow: doc.contextWindow,
    maxOutputTokens: doc.maxOutputTokens,
    supportsJsonOutput: doc.supportsJsonOutput,
    temperature: doc.temperature,
    timeoutMs: doc.timeoutMs,
    maxConcurrency: doc.maxConcurrency,
    dataLocation: doc.dataLocation,
    acknowledgedBy: doc.acknowledgedBy ?? null,
    acknowledgedAt: doc.acknowledgedAt?.toISOString() ?? null,
    enabled: doc.enabled,
    hasCredential,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    updatedBy: doc.updatedBy ?? null,
  };
}

export const rolesViewOf = (roles: ProviderRoles): ProviderRolesView => ({
  reasoning: roles.reasoning ?? null,
  summary: roles.summary ?? null,
  extraction: roles.extraction ?? null,
  fallback: roles.fallback ?? null,
});

export const reportViewOf = (report: ConnectionReport): ConnectionReportView => report;
