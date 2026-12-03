import { ROLES } from '../../auth/roles.js';
import { hasControlCharacters } from '../../lib/text.js';
import { z } from '../../lib/zod.js';
import { USER_SORTS } from '../../users/store.js';
import { pageQuerySchema, searchQuery } from '../hub/schemas.js';

const reason = z.string().min(1).max(1_000).optional().openapi({
  description: 'Why, in your words; kept in the audit log.',
});
const userId = z
  .string()
  .regex(/^[0-9a-f]{24}$/)
  .openapi({ description: 'The account id.' });
const role = z.enum(ROLES).openapi({
  description:
    '`viewer` reads; `auditor` also reads the audit log; `admin` also changes things and manages people.',
});

export const userParamsSchema = z.object({ id: userId });
export const usersQuerySchema = pageQuerySchema.extend({
  ...searchQuery,
  q: searchQuery.q.openapi({
    description: 'Only people whose email address or name contains this text, ignoring case.',
  }),
  sort: z.enum(USER_SORTS).default('username').openapi({
    description:
      'What to sort by: the username, name, role, whether the account is switched on (`status`), the last sign-in or when the account was added. Ties are broken by username.',
  }),
});

export const userViewSchema = z
  .object({
    id: userId,
    username: z.string().openapi({ description: 'What the person signs in with.' }),
    email: z
      .string()
      .optional()
      .openapi({ description: 'Absent for the default `admin` account.' }),
    name: z.string().optional(),
    role,
    enabled: z.boolean(),
    mustChangePassword: z.boolean().openapi({
      description: 'True until the person has signed in and chosen their own password.',
    }),
    tempPasswordExpiresAt: z.iso.datetime().optional().openapi({
      description:
        'When the emailed temporary password stops working; absent once a password was chosen.',
    }),
    passwordChangedAt: z.iso.datetime().optional(),
    lastSignInAt: z.iso.datetime().optional(),
    createdBy: z.string(),
    createdAt: z.iso.datetime(),
  })
  .openapi('User');

export const usersPageSchema = z
  .object({
    items: z.array(userViewSchema),
    nextCursor: z.string().nullable(),
    total: z.number().int().min(0).openapi({
      description: 'How many people match the search, across all pages.',
    }),
  })
  .openapi('UsersPage');

export const addUserBodySchema = z
  .object({
    email: z.email().max(320).openapi({
      description:
        "The person's email address. It is their username, and the temporary password is sent here.",
    }),
    role,
    name: z
      .string()
      .min(1)
      .max(100)
      .refine((v) => !hasControlCharacters(v), 'must be a single line of text')
      .optional()
      .openapi({ description: 'Used in the greeting of the email.' }),
    reason,
  })
  .strict()
  .openapi('AddUserRequest');

export const updateUserBodySchema = z
  .object({ role: role.optional(), enabled: z.boolean().optional(), reason })
  .strict()
  .refine((v) => v.role !== undefined || v.enabled !== undefined, 'give `role`, `enabled` or both')
  .openapi('UpdateUserRequest');

export const deleteUserQuerySchema = z.object({
  reason: z.string().min(1).max(1_000).optional().openapi({
    description: 'Why, in your words; kept in the audit log.',
  }),
});

export const resetPasswordBodySchema = z
  .object({ reason })
  .strict()
  .openapi('ResetPasswordRequest');
