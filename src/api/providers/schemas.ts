import { z } from '../../lib/zod.js';
import { PROVIDER_SORTS } from '../../providers/settings.js';
import { PROVIDER_TYPES } from '../../providers/types.js';
import { pageQuerySchema, searchQuery } from '../hub/schemas.js';
import { providerNameParam } from '../../services/provider-views.js';

const reason = z.string().min(1).max(1_000).optional().openapi({
  description: 'Why, in your words; kept in the audit log.',
});

export const providerParamsSchema = z.object({ name: providerNameParam });

export const createProviderBodySchema = z
  .object({
    name: providerNameParam,
    type: z.enum(PROVIDER_TYPES).openapi({
      description:
        '`openai-compatible`: Ollama, vLLM, LM Studio, gateways. `anthropic`: the Anthropic API. `agent-cli`: Claude Code run headless on the worker.',
    }),
    model: z.string().min(1).max(200).openapi({ example: 'qwen2.5-coder' }),
    baseUrl: z.url().max(2_000).optional().openapi({
      description:
        'Required for `openai-compatible` (it ends in `/v1`). For `anthropic`, a gateway; the public API when left out.',
      example: 'http://gpu-box.internal:11434/v1',
    }),
    apiVersion: z.string().min(1).max(50).optional().openapi({
      description: "Anthropic's `anthropic-version` header; the adapter has a default.",
    }),
    command: z.string().min(1).max(500).optional().openapi({
      description: 'For `agent-cli`: the executable to run (default `claude`).',
    }),
    contextWindow: z.number().int().min(1).openapi({ example: 32_000 }),
    maxOutputTokens: z.number().int().min(1).openapi({ example: 4_096 }),
    supportsJsonOutput: z.boolean().optional(),
    temperature: z.number().min(0).max(2).optional().openapi({ description: 'Default 0.' }),
    timeoutMs: z.number().int().min(1).optional().openapi({ description: 'Default 120000.' }),
    maxConcurrency: z.number().int().min(1).optional().openapi({ description: 'Default 1.' }),
    dataLocation: z.enum(['local', 'external']).openapi({
      description:
        '`external` means code of repos that are not `localOnly` may be sent to this provider, so `acknowledgeExternal: true` is required.',
    }),
    credential: z.string().min(1).max(10_000).optional().openapi({
      description:
        'The API key or token. Stored encrypted and never returned or logged; only `hasCredential` shows it exists.',
      format: 'password',
    }),
    acknowledgeExternal: z.boolean().optional().openapi({
      description:
        'You agree that code may leave the network. Required for an `external` provider; you, the signed-in person, are recorded as having agreed.',
    }),
    reason,
  })
  .strict()
  .openapi('CreateProviderRequest');

export const updateProviderBodySchema = z
  .object({
    enabled: z.boolean().openapi({
      description:
        'False stops the provider being used, without removing it. Its other settings cannot be changed: remove it and add it again.',
    }),
    reason,
  })
  .strict()
  .openapi('UpdateProviderRequest');

export const removeProviderQuerySchema = z.object({ reason });

const roleChoice = providerNameParam.nullable().optional();
export const setProviderRolesBodySchema = z
  .object({
    reasoning: roleChoice,
    summary: roleChoice,
    extraction: roleChoice,
    fallback: roleChoice,
    reason,
  })
  .strict()
  .openapi('SetProviderRolesRequest');

export type CreateProviderBody = z.infer<typeof createProviderBodySchema>;

export {
  connectionReportSchema,
  providerRemovedSchema,
  providerRolesSchema,
  providersPageSchema,
  providerViewSchema,
} from '../../services/provider-views.js';

export const providersQuerySchema = pageQuerySchema.extend({
  ...searchQuery,
  q: searchQuery.q.openapi({
    description: 'Only providers whose name or model contains this text, ignoring case.',
  }),
  sort: z.enum(PROVIDER_SORTS).default('name').openapi({
    description:
      'What to sort by: the name, type, model, where the data goes (`dataLocation`), whether it is enabled (`status`) or when it last changed. Ties are broken by name.',
  }),
});
