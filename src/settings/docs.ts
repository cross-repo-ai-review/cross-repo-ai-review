import { SETTING_GROUPS, SETTINGS, type SettingDef } from './registry.js';

const show = (value: unknown): string =>
  Array.isArray(value)
    ? value.join(', ')
    : typeof value === 'number'
      ? value.toLocaleString('en-US')
      : String(value);

const limits = (s: SettingDef): string => {
  if (s.kind === 'choice') return (s.options ?? []).join(' or ');
  if (s.kind !== 'integer')
    return (
      s.format ??
      (s.kind === 'url' ? 'https address' : s.kind === 'text' ? 'short text' : 'cron or empty')
    );
  if (s.key === 'sync.pollIntervalMs') return '0 (off) or 60,000 and more';
  return `${show(s.min ?? 0)} to ${s.max === undefined ? 'no limit' : show(s.max)}`;
};

/**
 * The reference of every setting that can be changed in the UI, made from the registry, so the
 * defaults and limits in the docs are the ones in the code. `pnpm settings:docs`
 * writes it to `docs/admin/settings.md`, and a test fails when that file is out of date.
 */
export function settingsReference(): string {
  const lines = [
    '# Settings',
    '',
    '<!-- Generated from src/settings/registry.ts by `pnpm settings:docs`. Do not edit by hand. -->',
    '',
    'An admin can change every setting below in the admin UI (Settings), and every one has a default, so a hub can run on the defaults or be changed to fit.',
    '',
    'A setting has three layers, strongest first:',
    '',
    '1. **Custom:** set by an admin in the UI. **Reset to default** removes it.',
    '2. **Deployment:** the environment variable in the last column, kept so scripted installs and Compose files keep working.',
    '3. **Default:** built in, in the Default column.',
    '',
    'The **Applies** column says when a change takes effect: **At once** (within a few seconds, with no restart) or **After a restart** of the hub and the worker.',
    '',
  ];
  for (const group of SETTING_GROUPS) {
    lines.push(`## ${group.label}`, '', group.description, '');
    lines.push(
      '| Setting | Key | Default | Limits | Applies | Environment variable |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const s of SETTINGS.filter((x) => x.group === group.id)) {
      const unit = s.unit === undefined ? '' : ` ${s.unit}`;
      lines.push(
        `| ${s.label} | \`${s.key}\` | ${show(s.default) === '' ? 'empty (off)' : show(s.default)}${unit} | ${limits(s)} | ${s.apply === 'live' ? 'At once' : 'After a restart'} | \`${s.env}\` |`,
      );
    }
    lines.push('');
    for (const s of SETTINGS.filter((x) => x.group === group.id))
      lines.push(`- **${s.label}.** ${s.description}`);
    lines.push('');
  }
  lines.push(
    '## What only the deployment changes',
    '',
    'These are needed before the hub can read its database, or would lock everyone out if wrong, so they stay in the environment. The Settings screen lists them read-only: `NODE_ENV`, `PORT`, `PUBLIC_URL`, `LOG_LEVEL`, `TRUST_PROXY`, `BODY_LIMIT`, `MONGODB_URI`, `REDIS_URL`, `SECRETS_ENCRYPTION_KEY` and `ADMIN_TOKEN`. The two keys and the two addresses with a login are never shown, only whether they are set (the addresses are shown without their login).',
    '',
  );
  return lines.join('\n');
}
