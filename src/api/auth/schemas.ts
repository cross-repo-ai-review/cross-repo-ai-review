import { ROLES } from '../../auth/roles.js';
import { z } from '../../lib/zod.js';

export const meSchema = z
  .object({
    user: z.object({
      sub: z.string().openapi({ description: "The account's id." }),
      username: z.string().openapi({
        description:
          'What the person signs in with: their email address, or `admin` for the default account.',
      }),
      email: z.string().optional(),
      name: z.string().optional(),
    }),
    role: z.enum(ROLES).openapi({
      description:
        "`viewer` may read repos, versions, the graph and scans; `auditor` may also read the audit log; `admin` may also change repos, queue scans and manage people. A role is fixed for the session; a change ends the person's sessions.",
    }),
    mustChangePassword: z.boolean().openapi({
      description:
        'True until the person has chosen their own password. While it is true every call except `GET /api/v1/me`, `POST /api/v1/me/password` and `POST /auth/sign-out` answers `403 PASSWORD_CHANGE_REQUIRED`.',
    }),
    csrfToken: z.string().openapi({
      description:
        'Send this in the `X-CSRF-Token` header on every change (anything but GET) made with the session cookie.',
    }),
    expiresAt: z.iso.datetime().openapi({
      description:
        'When the session ends if nothing happens; it moves forward with use, up to a maximum.',
    }),
  })
  .openapi('Me');

// The password fields have a generous upper bound only to refuse absurd bodies; the real rules
// (length, not the username) are applied, and explained, by the hub when a password is chosen.
export const signInBodySchema = z
  .object({
    username: z.string().min(1).max(320).openapi({
      description: 'The email address the account was added with, or `admin`.',
    }),
    password: z.string().min(1).max(1_024),
  })
  .strict()
  .openapi('SignInRequest');

export const changePasswordBodySchema = z
  .object({
    currentPassword: z.string().min(1).max(1_024),
    newPassword: z.string().min(1).max(1_024).openapi({
      description:
        '12 to 128 characters, not your username and not the current password. There are no other rules.',
    }),
  })
  .strict()
  .openapi('ChangePasswordRequest');
