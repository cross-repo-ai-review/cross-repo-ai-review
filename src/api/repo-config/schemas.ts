import { z } from '../../lib/zod.js';
import { repoParamsSchema } from '../hub/schemas.js';

export { repoParamsSchema };

// What a repo setting holds: text, a list of words, or a whole number (the wait for a verdict). The
// service checks each value against its own setting, and a hard limit cannot be set at all.
const value = z.union([z.string(), z.number(), z.array(z.string())]);

const setting = z
  .object({
    key: z.string().openapi({ example: 'gate.mode' }),
    label: z.string(),
    description: z.string(),
    kind: z.enum(['choice', 'text', 'list', 'integer']),
    options: z.array(z.string()).optional().openapi({ description: 'The values of a choice.' }),
    default: value.openapi({ description: 'The value built into the hub.' }),
    value: value.openapi({ description: 'The value reviews of this repo use.' }),
    source: z
      .enum(['hard-limit', 'repo-override', 'repo-file', 'custom', 'deployment', 'default'])
      .openapi({
        description:
          '`hard-limit` is a limit of the whole hub (Settings, Hard Limits) that no repo can change, shown read-only and not part of the order below. Otherwise, strongest first: `repo-override` was set for this repo by an admin, `repo-file` comes from the repo file on the tracked branch, then the platform value: `custom` (set in Settings), `deployment` (the environment variable) or `default`.',
      }),
    platformValue: value.openapi({
      description:
        'What the platform gives this repo when neither an override nor the file says anything.',
    }),
    platformSource: z.enum(['custom', 'deployment', 'default']),
  })
  .openapi('RepoSetting');

const issue = z.object({
  path: z.string().openapi({
    description: 'Where in the file, such as `gate.mode`. Empty for the file as a whole.',
    example: 'gate.mode',
  }),
  message: z
    .string()
    .openapi({ description: 'What is wrong. It never repeats the value in the file.' }),
});

export const repoConfigSchema = z
  .object({
    repoId: z.string(),
    file: z
      .object({
        state: z.enum(['absent', 'valid', 'invalid']).openapi({
          description: '`absent`: there is no file. `invalid`: it has errors, so it is not used.',
        }),
        commitSha: z
          .string()
          .openapi({ description: 'The head of the tracked branch it was read at.' }),
        readAt: z.iso.datetime(),
        errors: z.array(issue),
        warnings: z.array(issue).openapi({
          description:
            'Things worth fixing that do not stop the file being used, such as keys this hub does not know.',
        }),
      })
      .nullable()
      .openapi({
        description:
          'What `.cross-repo-ai-review.yml` on the tracked branch gave when last read, after a scan. `null` until the first read.',
      }),
    override: z.object({ updatedAt: z.iso.datetime(), updatedBy: z.string() }).nullable().openapi({
      description: "Who last changed the repo's override. `null` if it never had one.",
    }),
    settings: z.array(setting),
  })
  .openapi('RepoConfig');

export const changeRepoConfigBodySchema = z
  .object({
    changes: z.record(z.string(), value.nullable()).openapi({
      description:
        'Setting key to its override for this repo. `null` removes the override, so the repo file or the platform value applies again.',
      example: { 'gate.mode': 'blocking', 'gate.overrideLabel': null },
    }),
    reason: z.string().min(1).max(1_000).optional().openapi({
      description: 'Why, in your words; kept in the audit log.',
    }),
  })
  .strict()
  .openapi('ChangeRepoConfigRequest');
