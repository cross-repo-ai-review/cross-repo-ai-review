import { SETTING_GROUPS } from '../../settings/registry.js';
import { z } from '../../lib/zod.js';

// A plain union, not a named component: each field says in its own words what the value is, and
// the request also takes `null` (remove the custom value). A shared component would take the
// description of whichever field was described last.
const value = z.union([z.number(), z.string(), z.array(z.string())]);

const setting = z
  .object({
    key: z.string().openapi({ example: 'scan.concurrency' }),
    label: z.string().openapi({ example: 'Scans at Once per Worker' }),
    description: z.string(),
    kind: z.enum(['integer', 'schedule', 'list', 'url', 'choice', 'text']),
    options: z.array(z.string()).optional().openapi({ description: 'The values of a choice.' }),
    unit: z.string().optional().openapi({ example: 'milliseconds' }),
    min: z.number().optional().openapi({ description: 'The lowest value, for a whole number.' }),
    max: z.number().optional().openapi({ description: 'The highest value, for a whole number.' }),
    default: value.openapi({ description: 'The value the hub runs with when nothing sets one.' }),
    value: value.openapi({
      description: 'The value in use: the custom one, else the deployment one, else the default.',
    }),
    source: z.enum(['custom', 'deployment', 'default']).openapi({
      description:
        '`custom` was set by an admin in the UI, `deployment` comes from the environment variable of the setting, `default` is built in. Custom beats deployment, and deployment beats the default.',
    }),
    deploymentValue: value.optional().openapi({
      description: 'What the deployment gives, when it gives a value that a custom one now hides.',
    }),
    applies: z.enum(['restart', 'live']).openapi({
      description:
        '`restart`: a change applies after the hub and the worker restart. `live`: it applies within seconds.',
    }),
  })
  .openapi('Setting');

const group = z
  .object({
    id: z.enum(SETTING_GROUPS.map((g) => g.id) as [string, ...string[]]),
    label: z.string(),
    description: z.string(),
    settings: z.array(setting),
  })
  .openapi('SettingGroup');

const deploymentItem = z
  .object({
    env: z.string().openapi({ example: 'PUBLIC_URL' }),
    label: z.string(),
    description: z.string(),
    value: z.string().nullable().openapi({
      description: 'The value in use, or `null` for a secret (never shown).',
    }),
    set: z
      .boolean()
      .openapi({ description: 'Whether the deployment gave it a value, or it is at its default.' }),
  })
  .openapi('DeploymentSetting');

export const platformSettingsSchema = z
  .object({
    groups: z.array(group),
    deployment: z.array(deploymentItem).openapi({
      description:
        'What only the deployment can change (where the hub listens, where its stores are, its keys, its public address), shown read-only so the whole picture is in one place. Secrets are never shown.',
    }),
    updatedAt: z.iso
      .datetime()
      .nullable()
      .openapi({ description: 'When a custom value was last changed.' }),
    updatedBy: z.string().nullable(),
  })
  .openapi('PlatformSettings');

export const changePlatformSettingsBodySchema = z
  .object({
    changes: z.record(z.string(), value.nullable()).openapi({
      description:
        'Setting key to its new value. `null` removes the custom value, so the setting goes back to the deployment value or the default.',
      example: { 'scan.concurrency': 4, 'review.concurrency': null },
    }),
    reason: z.string().min(1).max(1_000).optional().openapi({
      description: 'Why, in your words; kept in the audit log.',
    }),
  })
  .strict()
  .openapi('ChangePlatformSettingsRequest');
