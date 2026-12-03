import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { changeForbidden, error, guarded, jsonBody, security } from '../hub/openapi.js';
import { csrfHeaderSchema } from '../hub/schemas.js';
import {
  addUserBodySchema,
  deleteUserQuerySchema,
  resetPasswordBodySchema,
  updateUserBodySchema,
  userParamsSchema,
  usersPageSchema,
  usersQuerySchema,
  userViewSchema,
} from './schemas.js';

const ok = (description: string, schema: Parameters<typeof jsonBody>[0]) => ({
  description,
  content: { 'application/json': { schema } },
});
const notFound = error('No such person (`USER_NOT_FOUND`)');
const sendFailed = error('The email could not be sent (`EMAIL_SEND_FAILED`); nothing was changed');

/**
 * The people who can sign in. Admin role only. A temporary password is made, hashed
 * and emailed by the hub; it is never in a response, a log or the audit log.
 */
export function registerUsersPaths(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/api/v1/users',
    tags: ['users'],
    summary: 'The people who can sign in',
    description:
      'The accounts, for a table: `q` finds people whose email address or name contains the text, `sort` and `order` choose the order (username by default), and the page holds `limit` accounts. `nextCursor` is opaque and leads to the next page, `null` on the last; `total` counts everyone who matches. Each account shows its role, whether it is switched on, whether the person still has to choose a password and when the temporary one expires, last sign-in, who added them. Never a password or a hash.',
    security,
    request: { query: usersQuerySchema },
    responses: {
      200: ok('A page of people', usersPageSchema),
      400: error('Invalid query (`VALIDATION_FAILED`)'),
      ...guarded,
      403: error('Only the admin role may see them (`FORBIDDEN`)'),
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/users/{id}',
    tags: ['users'],
    summary: 'One person',
    security,
    request: { params: userParamsSchema },
    responses: { 200: ok('The person', userViewSchema), 404: notFound, ...guarded },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/users',
    tags: ['users'],
    summary: 'Add a person',
    description:
      'Adds a person by email address with a role. The hub makes a temporary password (16 characters, valid for 72 hours), emails it to that address, and stores only its hash; the person must choose their own password at the first sign-in. The password is never shown to the admin. Needs email set up first (`409 EMAIL_NOT_CONFIGURED`). If the email cannot be sent nothing is created (`502 EMAIL_SEND_FAILED`). An address that already has an account is `409 USER_EXISTS`: switch it on again instead. Recorded in the audit log without the password.',
    security,
    request: { headers: csrfHeaderSchema, body: jsonBody(addUserBodySchema) },
    responses: {
      201: ok('Added; a `Location` header names the account', userViewSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      409: error('`EMAIL_NOT_CONFIGURED`, `USER_EXISTS`, or `USER_LIMIT` (at most 1000 accounts)'),
      502: sendFailed,
      ...guarded,
      ...changeForbidden,
    },
  });

  registry.registerPath({
    method: 'patch',
    path: '/api/v1/users/{id}',
    tags: ['users'],
    summary: 'Change a role or switch an account on or off',
    description:
      "Only `role` and `enabled` can change. A new role or a switched-off account ends the person's sessions at once (a role is fixed for a session). Refused when it would leave the hub without an enabled admin (`409 LAST_ADMIN`), and for your own account (`409 CANNOT_CHANGE_OWN_ACCOUNT`). To remove an account for good, delete it.",
    security,
    request: {
      headers: csrfHeaderSchema,
      params: userParamsSchema,
      body: jsonBody(updateUserBodySchema),
    },
    responses: {
      200: ok('The person now', userViewSchema),
      400: error('Invalid body (`VALIDATION_FAILED`)'),
      404: notFound,
      409: error('`LAST_ADMIN` or `CANNOT_CHANGE_OWN_ACCOUNT`'),
      ...guarded,
      ...changeForbidden,
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/api/v1/users/{id}',
    tags: ['users'],
    summary: 'Delete an account',
    description:
      "Deletes the account for good and ends the person's sessions at once; the audit log keeps their entries, which name them by their address. They can be added again, as a new account. To stop someone logging in but keep the account, switch it off instead (`PATCH`). Refused for your own account (`409 CANNOT_CHANGE_OWN_ACCOUNT`) and when it would leave the hub without an enabled admin (`409 LAST_ADMIN`). Recorded in the audit log as `user.delete`.",
    security,
    request: {
      headers: csrfHeaderSchema,
      params: userParamsSchema,
      query: deleteUserQuerySchema,
    },
    responses: {
      204: { description: 'Deleted' },
      404: notFound,
      409: error('`LAST_ADMIN` or `CANNOT_CHANGE_OWN_ACCOUNT`'),
      ...guarded,
      ...changeForbidden,
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/users/{id}/reset-password',
    tags: ['users'],
    summary: 'Send a new temporary password',
    description:
      'Emails a new temporary password, sets "must change password" and ends the person\'s sessions. The old password stops working only once the email was sent: if it cannot be sent nothing changes. Not for your own account, a switched-off account (`409 USER_DISABLED`), or one with no email address such as the default `admin` (`409 USER_HAS_NO_EMAIL`).',
    security,
    request: {
      headers: csrfHeaderSchema,
      params: userParamsSchema,
      body: {
        required: false,
        content: { 'application/json': { schema: resetPasswordBodySchema } },
      },
    },
    responses: {
      200: ok('The person now', userViewSchema),
      404: notFound,
      409: error(
        '`EMAIL_NOT_CONFIGURED`, `USER_DISABLED`, `USER_HAS_NO_EMAIL` or `CANNOT_CHANGE_OWN_ACCOUNT`',
      ),
      502: sendFailed,
      ...guarded,
      ...changeForbidden,
    },
  });
}
