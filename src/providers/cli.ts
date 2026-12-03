import { z } from 'zod';
import type { BrainStore } from '../brain/store.js';
import { RepoNotRegisteredError } from '../brain/errors.js';
import { ValidationError } from '../lib/errors.js';
import {
  PROVIDER_ROLES,
  type ProviderDoc,
  type ProviderRoles,
  type ProviderSettings,
} from './settings.js';

export interface ProvidersCliDeps {
  settings: ProviderSettings;
  store: BrainStore;
  /** Who is recorded for changes, such as `cli:alice`. */
  actor: string;
  /** Reads a file; secrets and provider definitions come from files, never from the command line. */
  readFile: (path: string) => Promise<string>;
  print: (line: string) => void;
  fetch?: typeof fetch;
}

const USAGE = [
  'usage: providers add --file <provider.json> [--credential-file <path>] [--acknowledge-external]',
  '       providers list | test <name> | enable <name> | disable <name> | remove <name>',
  '       providers roles show | roles set [--reasoning <n>] [--summary <n>] [--extraction <n>] [--fallback <n>]',
  '       providers repo local-only <repoId> on|off',
].join('\n');

/** Everything a provider.json may hold: the connection fields and the name, nothing secret. */
const definitionSchema = z.looseObject({ name: z.string() });

/**
 * The admin commands for model providers, until the admin API and Setup screen exist (see
 * `pnpm secrets` for the same arrangement). Keys come from a file so they stay out of shell
 * history and the process list, and nothing here prints one.
 */
export async function runProvidersCli(argv: string[], deps: ProvidersCliDeps): Promise<void> {
  try {
    await dispatch(argv, deps);
  } catch (error) {
    // A schema failure is the admin's mistake in a file or an option: say which field, plainly.
    if (error instanceof z.ZodError)
      throw new ValidationError(
        error.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`),
      );
    throw error;
  }
}

async function dispatch(argv: string[], deps: ProvidersCliDeps): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'add':
      return add(rest, deps);
    case 'list':
      expectNothing(rest);
      return list(deps);
    case 'test':
      return test(only(rest, 'test'), deps);
    case 'enable':
    case 'disable': {
      const doc = await deps.settings.setEnabled(
        only(rest, command),
        command === 'enable',
        deps.actor,
      );
      deps.print(`${doc.name} is now ${doc.enabled ? 'enabled' : 'disabled'}`);
      return;
    }
    case 'remove': {
      const name = only(rest, 'remove');
      await deps.settings.remove(name);
      deps.print(`removed ${name} and its credential`);
      return;
    }
    case 'roles':
      return roles(rest, deps);
    case 'repo':
      return repo(rest, deps);
    default:
      throw new ValidationError([USAGE]);
  }
}

async function add(argv: string[], deps: ProvidersCliDeps): Promise<void> {
  const flags = parseFlags(argv, {
    values: ['--file', '--credential-file'],
    switches: ['--acknowledge-external'],
  });
  const file = flags.values['--file'];
  if (file === undefined) throw new ValidationError(['add needs --file <provider.json>']);
  let json: unknown;
  try {
    json = JSON.parse(await deps.readFile(file));
  } catch {
    throw new ValidationError([`${file} is not readable JSON`]);
  }
  const definition = definitionSchema.parse(json);
  for (const forbidden of ['credential', 'acknowledgeExternal'])
    if (forbidden in definition)
      throw new ValidationError([
        `${forbidden} does not belong in the file: use ${forbidden === 'credential' ? '--credential-file' : '--acknowledge-external'}`,
      ]);
  const credentialFile = flags.values['--credential-file'];
  const credential =
    credentialFile === undefined ? undefined : (await deps.readFile(credentialFile)).trim();
  if (credential === '')
    throw new ValidationError([`${credentialFile ?? 'the credential file'} is empty`]);

  const doc = await deps.settings.add(
    {
      ...definition,
      ...(credential !== undefined && { credential }),
      acknowledgeExternal: flags.switches.has('--acknowledge-external'),
    } as Parameters<ProviderSettings['add']>[0],
    deps.actor,
  );
  deps.print(
    `added ${doc.name} (${doc.type}, ${doc.dataLocation})${credential === undefined ? '' : ', credential stored encrypted'}`,
  );
  if (doc.dataLocation === 'external')
    deps.print(
      `${deps.actor} acknowledged that code of repos that are not local-only may be sent to this provider`,
    );
}

async function list(deps: ProvidersCliDeps): Promise<void> {
  const [providers, mapping] = await Promise.all([deps.settings.list(), deps.settings.roles()]);
  if (providers.length === 0) deps.print('no providers are set up');
  for (const p of providers) {
    const used = Object.entries(mapping)
      .filter(([, name]) => name === p.name)
      .map(([role]) => role);
    deps.print(
      [
        p.name,
        p.type,
        p.model,
        describeLocation(p),
        p.enabled ? 'enabled' : 'DISABLED',
        `credential: ${(await deps.settings.hasCredential(p.name)) ? 'yes' : 'no'}`,
        used.length > 0 ? `roles: ${used.join(',')}` : 'roles: none',
      ].join('  '),
    );
  }
}

const describeLocation = (p: ProviderDoc) =>
  p.dataLocation === 'local'
    ? 'local'
    : `EXTERNAL (acknowledged by ${p.acknowledgedBy ?? '?'} on ${p.acknowledgedAt?.toISOString() ?? '?'})`;

async function test(name: string, deps: ProvidersCliDeps): Promise<void> {
  const doc = await deps.settings.get(name);
  if (doc?.dataLocation === 'external')
    deps.print('this sends a short test prompt to the provider; no repository code is sent');
  const provider = await deps.settings.build(name, deps.fetch);
  const report = await provider.testConnection();
  for (const check of report.checks)
    deps.print(
      `${check.ok ? 'ok    ' : 'FAILED'}  ${check.name}${check.detail === undefined ? '' : `: ${check.detail}`}`,
    );
  if (report.tokensPerSecond !== undefined)
    deps.print(`speed: ${report.tokensPerSecond.toFixed(1)} tokens per second`);
  if (!report.ok) throw new ValidationError([`${name} did not pass its connection test`]);
}

async function roles(argv: string[], deps: ProvidersCliDeps): Promise<void> {
  const [sub, ...rest] = argv;
  if (sub === 'show') {
    expectNothing(rest);
    deps.print(describeRoles(await deps.settings.roles()));
    return;
  }
  if (sub !== 'set') throw new ValidationError([USAGE]);
  const flags = parseFlags(rest, {
    values: ['--reasoning', '--summary', '--extraction', '--fallback'],
    switches: [],
  });
  const mapping: ProviderRoles = {};
  for (const key of [...PROVIDER_ROLES, 'fallback'] as const) {
    const named = flags.values[`--${key}`];
    if (named !== undefined) mapping[key] = named;
  }
  // The whole mapping is replaced, so a role left out is cleared; say so rather than surprise.
  deps.print(describeRoles(await deps.settings.setRoles(mapping, deps.actor)));
}

const describeRoles = (mapping: ProviderRoles) =>
  [...PROVIDER_ROLES, 'fallback']
    .map((key) => `${key}: ${mapping[key as keyof ProviderRoles] ?? '(none)'}`)
    .join('\n');

async function repo(argv: string[], deps: ProvidersCliDeps): Promise<void> {
  const [sub, repoId, state, ...extra] = argv;
  if (
    sub !== 'local-only' ||
    repoId === undefined ||
    (state !== 'on' && state !== 'off') ||
    extra.length > 0
  )
    throw new ValidationError([USAGE]);
  const updated = await deps.store.updateRepo(repoId, { localOnly: state === 'on' });
  if (updated === undefined) throw new RepoNotRegisteredError(repoId);
  deps.print(
    state === 'on'
      ? `${repoId} is local-only: its code will never be sent to an external provider`
      : `${repoId} is no longer local-only: acknowledged external providers may receive its code`,
  );
}

function only(argv: string[], command: string): string {
  const [name, ...extra] = argv;
  if (name === undefined || extra.length > 0 || name.startsWith('--'))
    throw new ValidationError([`${command} needs one provider name`]);
  return name;
}

function expectNothing(argv: string[]): void {
  if (argv.length > 0) throw new ValidationError([`unexpected argument ${argv[0] ?? ''}`]);
}

/** Flags with a value and plain switches; anything else is an error, so a typo cannot be ignored. */
function parseFlags(
  argv: string[],
  allowed: { values: string[]; switches: string[] },
): { values: Record<string, string | undefined>; switches: Set<string> } {
  const values: Record<string, string | undefined> = {};
  const switches = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i] ?? '';
    if (allowed.switches.includes(flag)) {
      switches.add(flag);
    } else if (allowed.values.includes(flag)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--'))
        throw new ValidationError([`${flag} needs a value`]);
      values[flag] = value;
      i += 1;
    } else {
      throw new ValidationError([`unknown option ${flag}`]);
    }
  }
  return { values, switches };
}
