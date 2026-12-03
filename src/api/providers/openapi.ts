import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, jsonBody, security } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import {
  connectionReportSchema,
  createProviderBodySchema,
  providerParamsSchema,
  providerRemovedSchema,
  providerRolesSchema,
  providersPageSchema,
  providersQuerySchema,
  providerViewSchema,
  removeProviderQuerySchema,
  setProviderRolesBodySchema,
  updateProviderBodySchema,
} from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});
const notFound = error('No such provider (`PROVIDER_NOT_FOUND`)');

/** The model providers and which of them serves which agent role. Reads any role, changes the admin. */
export function registerProvidersPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/providers',
    tags: ['providers'],
    summary: 'The model providers',
    description:
      'The providers, for a table: `q` finds providers whose name or model contains the text, `sort` and `order` choose the order (name by default), and the page holds `limit` providers. `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts all that match. A provider shows whether a key is stored (`hasCredential`), never the key.',
    security,
    request: { query: providersQuerySchema },
    responses: {
      200: ok('A page of providers', providersPageSchema),
      400: error('Invalid query or cursor (`VALIDATION_FAILED`)'),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/providers/{name}',
    tags: ['providers'],
    summary: 'One model provider',
    security,
    request: { params: providerParamsSchema },
    responses: { 200: ok('The provider', providerViewSchema), 404: notFound, ...guarded },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/providers',
    tags: ['providers'],
    summary: 'Add a model provider',
    description:
      'Adds a provider. The key, if any, is stored encrypted and never returned. A provider marked `external` is refused unless `acknowledgeExternal` is true: that is you agreeing that code of repos that are not `localOnly` may be sent to it, and your name and the time are recorded on the provider. A provider cannot be edited afterwards, so that what you agreed to cannot be quietly redirected; to change one, remove it and add it again. The change is recorded in the audit log (without the key).',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(createProviderBodySchema) },
    responses: {
      201: ok('The provider as stored', providerViewSchema),
      400: error('Invalid body, or fields that cannot work together (`VALIDATION_FAILED`)'),
      409: error('A provider with this name exists (`PROVIDER_EXISTS`)'),
      422: error(
        'Marked external without the acknowledgement (`PROVIDER_EXTERNAL_NOT_ACKNOWLEDGED`)',
      ),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/providers/{name}',
    tags: ['providers'],
    summary: 'Switch a provider on or off',
    description:
      'Only `enabled` can change. A disabled provider is never given code. The change is recorded in the audit log.',
    security,
    request: {
      params: providerParamsSchema,
      headers: csrfHeaderSchema,
      body: jsonBody(updateProviderBodySchema),
    },
    responses: {
      200: ok('The provider after the change', providerViewSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      404: notFound,
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/api/v1/providers/{name}',
    tags: ['providers'],
    summary: 'Remove a provider and its key',
    description:
      'Refused while a role uses the provider: map those roles elsewhere first. The change is recorded in the audit log.',
    security,
    request: {
      params: providerParamsSchema,
      query: removeProviderQuerySchema,
      headers: csrfHeaderSchema,
    },
    responses: {
      200: ok('Removed', providerRemovedSchema),
      404: notFound,
      409: error('A role uses this provider (`PROVIDER_IN_USE`)'),
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/providers/{name}/test',
    tags: ['providers'],
    summary: 'Test the connection to a provider',
    description:
      'Checks the key, that the model exists, and a short JSON round trip, and measures tokens per second. A provider that fails is a `200` with `ok: false` and the failed checks, not an error. For an external provider this sends a short test prompt and no repository code. Recorded in the audit log.',
    security,
    request: { params: providerParamsSchema, headers: csrfHeaderSchema },
    responses: {
      200: ok('The result of each check', connectionReportSchema),
      404: notFound,
      ...changeForbidden,
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/provider-roles',
    tags: ['providers'],
    summary: 'Which provider serves which role',
    security,
    responses: {
      200: ok('The mapping; `null` for a role nobody serves', providerRolesSchema),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'put',
    path: '/api/v1/provider-roles',
    tags: ['providers'],
    summary: 'Set which provider serves which role',
    description:
      'Replaces the whole mapping: a role left out or `null` is cleared. Every provider named must exist. A role only ever uses a provider that may be given the repo’s code (enabled, and either local or acknowledged and the repo not `localOnly`); otherwise the `fallback`, and otherwise no model. The change is recorded in the audit log.',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(setProviderRolesBodySchema) },
    responses: {
      200: ok('The mapping after the change', providerRolesSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      404: error('A provider named does not exist (`PROVIDER_NOT_FOUND`)'),
      ...changeForbidden,
      ...guarded,
    },
  });
}
