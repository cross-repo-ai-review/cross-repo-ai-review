import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, jsonBody, security } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import {
  emailSettingsSchema,
  removeEmailSettingsQuerySchema,
  saveEmailSettingsBodySchema,
  testEmailBodySchema,
  testEmailResultSchema,
} from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});

/**
 * The mail server the hub sends people their temporary passwords through. Admin
 * role only: the settings name the server and the login. The password is saved encrypted and is
 * never returned.
 */
export function registerSettingsPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/settings/email',
    tags: ['settings'],
    summary: 'The email settings',
    description:
      'The saved mail server settings, and whether a password is saved. `404 EMAIL_NOT_CONFIGURED` when nothing is saved yet.',
    security,
    responses: {
      200: ok('The settings', emailSettingsSchema),
      404: error('No email settings are saved (`EMAIL_NOT_CONFIGURED`)'),
      ...guarded,
      403: error('Only the admin role may see them (`FORBIDDEN`)'),
    },
  });

  registry.registerPath({
    method: 'put',
    path: '/api/v1/settings/email',
    tags: ['settings'],
    summary: 'Save the email settings',
    description:
      "Replaces the mail server settings. The password, if given, is saved encrypted (the hub needs `SECRETS_ENCRYPTION_KEY`, else `503 SECRETS_KEY_MISSING`); leave it out to keep the saved one. A login needs a password. `security: none` (no encryption) is accepted only for a server on the hub's own machine, and link-local and cloud metadata addresses are refused. Nothing is sent: use the test call for that. Recorded in the audit log without the password.",
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(saveEmailSettingsBodySchema) },
    responses: {
      200: ok('The settings now saved', emailSettingsSchema),
      400: error('Invalid settings (`VALIDATION_FAILED`)'),
      ...guarded,
      ...changeForbidden,
      503: error('A password was given but the hub has no encryption key (`SECRETS_KEY_MISSING`)'),
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/api/v1/settings/email',
    tags: ['settings'],
    summary: 'Remove the email settings',
    description:
      'Removes the settings and the saved password. Afterwards nobody can be added until email is set up again. `404` when nothing was saved.',
    security,
    request: { headers: csrfHeaderSchema, query: removeEmailSettingsQuerySchema },
    responses: {
      204: { description: 'Removed' },
      404: error('No email settings are saved (`EMAIL_NOT_CONFIGURED`)'),
      ...guarded,
      ...changeForbidden,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/settings/email/test',
    tags: ['settings'],
    summary: 'Send a test email',
    description:
      'Sends a short message with no secret in it to `to`, using the saved settings. A mail server that cannot be reached, refuses the login or refuses the message is an answer, not an error: `200` with `ok: false` and the reason. Answers `409 EMAIL_NOT_CONFIGURED` when no settings are saved.',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(testEmailBodySchema) },
    responses: {
      200: ok('Whether the message was sent', testEmailResultSchema),
      400: error('Invalid address (`VALIDATION_FAILED`)'),
      409: error('No email settings are saved (`EMAIL_NOT_CONFIGURED`)'),
      ...guarded,
      ...changeForbidden,
    },
  });
}
