import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, security } from '../hub/openapi.js';
import type { jsonBody } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import { changePlatformSettingsBodySchema, platformSettingsSchema } from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});

/** The settings of the hub and their defaults. */
export function registerPlatformSettingsPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/settings/platform',
    tags: ['settings'],
    summary: 'The settings of the hub, with their defaults',
    description:
      'Every setting an admin can change, in groups, each with its value in use, its default and where the value comes from (`custom`, `deployment` or `default`), its limits, and whether a change applies after a restart or at once. Also what only the deployment can change, read-only and without any secret. Any signed-in role may read it.',
    security,
    responses: {
      200: ok('The settings', platformSettingsSchema),
      ...guarded,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/settings/platform',
    tags: ['settings'],
    summary: 'Change some settings, or put them back to their defaults',
    description:
      'A value sets the custom value of a setting, `null` removes it so the setting goes back to the deployment value or the default. Every value is checked against the limits of its setting, and nothing is changed if any is refused. Recorded in the audit log as `settings.update` with the values before and after. Admin only.',
    security,
    request: {
      headers: csrfHeaderSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: changePlatformSettingsBodySchema } },
      },
    },
    responses: {
      200: ok('The settings after the change', platformSettingsSchema),
      400: error('A key is not a setting, or a value is outside its limits (`VALIDATION_FAILED`)'),
      ...guarded,
      ...changeForbidden,
    },
  });
}
