import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { csrfHeaderSchema } from '../hub/schemas.js';
import { errorResponseSchema } from '../schemas/error.js';
import { changePasswordBodySchema, meSchema, signInBodySchema } from './schemas.js';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: errorResponseSchema } },
});

/**
 * Sign-in with an account held by the hub, who is signed in, and choosing a new
 * password. `POST /auth/sign-out` is an ordinary call the UI makes with the CSRF header.
 */
export function registerAuthPaths(registry: OpenAPIRegistry): void {
  registry.registerComponent('securitySchemes', 'sessionCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'crr_session',
    description:
      'The session cookie the hub sets after sign-in (`POST /auth/sign-in`). It is named `__Host-crr_session` when the hub is served over https. Browsers send it on their own; changes made with it also need the `X-CSRF-Token` header from `GET /api/v1/me`.',
  });

  registry.registerPath({
    method: 'post',
    path: '/auth/sign-in',
    tags: ['auth'],
    summary: 'Sign in',
    description:
      "Signs a person in with the username and password of an account held by the hub. A fresh hub has `admin` with the password `admin`, and a person added by an admin has a temporary password sent by email; both have `mustChangePassword` set until they choose their own. A wrong password, an unknown name and a disabled account all answer the same `INVALID_CREDENTIALS`. After too many failures the answer is `429` with `Retry-After`. A browser must send an `Origin` equal to the hub's address.",
    request: {
      body: { required: true, content: { 'application/json': { schema: signInBodySchema } } },
    },
    responses: {
      200: {
        description: 'Signed in; the session cookie is set. Same body as `GET /api/v1/me`.',
        content: { 'application/json': { schema: meSchema } },
      },
      400: error('The body is not valid (`VALIDATION_FAILED`)'),
      401: error('Wrong username or password, or a disabled account (`INVALID_CREDENTIALS`)'),
      403: error('The request came from another site (`CSRF_REJECTED`)'),
      429: error('Too many failed attempts (`TOO_MANY_ATTEMPTS`); see `Retry-After`'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/auth/sign-out',
    tags: ['auth'],
    summary: 'Sign out',
    description:
      "Ends the session and clears the cookie. It is a change, so it needs the `X-CSRF-Token` header from `GET /api/v1/me` and the hub's own `Origin`. Allowed while a password change is still required.",
    security: [{ sessionCookie: [] }],
    request: { headers: csrfHeaderSchema },
    responses: {
      204: { description: 'Signed out' },
      401: error('Not signed in (`UNAUTHENTICATED`)'),
      403: error('Missing or wrong CSRF token, or a foreign origin (`CSRF_REJECTED`)'),
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/me',
    tags: ['auth'],
    summary: 'Who is signed in',
    description:
      'The person behind the session cookie, their role, whether they must still choose a password, and the CSRF token to send with changes. The UI calls this on load: a `401` means to show the sign-in page.',
    security: [{ sessionCookie: [] }],
    responses: {
      200: {
        description: 'The signed-in person',
        content: { 'application/json': { schema: meSchema } },
      },
      401: error('Not signed in, or the session ended (`UNAUTHENTICATED`)'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/me/password',
    tags: ['auth'],
    summary: 'Choose a new password',
    description:
      "Replaces the signed-in person's password. It is how a temporary password, or the default `admin` password, is replaced, and it is the only change allowed until then. On success every session of the person ends and a new one starts: the response sets a new cookie and carries the new `csrfToken`. A wrong current password counts toward the same limit as failed sign-ins.",
    security: [{ sessionCookie: [] }],
    request: {
      headers: csrfHeaderSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: changePasswordBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Changed; a new session cookie is set',
        content: { 'application/json': { schema: meSchema } },
      },
      400: error(
        'The body is not valid, or the new password is not accepted (`PASSWORD_TOO_WEAK`)',
      ),
      401: error('Not signed in (`UNAUTHENTICATED`)'),
      403: error('The current password is wrong (`CURRENT_PASSWORD_WRONG`), or `CSRF_REJECTED`'),
      429: error('Too many failed attempts (`TOO_MANY_ATTEMPTS`)'),
    },
  });
}
