import type { ConsumedContract, ExposedContract } from '../../../../contracts/contract.js';
import {
  dialectForVersion,
  frameworkVersion,
  type DialectChoice,
} from '../../../../contracts/dialects.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import type { PackageProfile } from '../../../../contracts/profile.js';
import { defineExtractor, SDK_VERSION, type VersionSupport } from '../../../../contracts/sdk.js';
import { asString, getPath } from '../../static/values.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { packageEntries } from '../modules/entries.js';
import { ExportAnalyzer } from '../modules/exports.js';
import { lifecycleModules } from './apps.js';
import { importMapUrls, layoutApplications } from './import-maps.js';
import { ownerOf } from './package-files.js';
import { registrations } from './registrations.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

/** Architecture, "Supported versions": single-spa 5 and 6. Later majors are reported as untested. */
const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'single-spa', range: '>=5.0.0 <7.0.0', dialect: 'single-spa' },
];
const MAX_USAGES = 500;
const MAX_SNIPPET = 200;

/**
 * `micro-frontend-runtime`: single-spa applications. A package that exports `mount` and
 * `unmount` provides a `micro-frontend-app` named like its import-map entry
 * (`@org/project`); a root config that calls `registerApplication` or writes
 * `<application name>` in a single-spa-layout page consumes one, with the URL the import map
 * gives it. The linker joins them by name.
 */
export const microFrontendRuntime = defineExtractor<JsSession>({
  name: 'micro-frontend-runtime',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: (pkg) => pkg.frameworks.some((f) => /^single-spa(@|$)/.test(f)),
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const hint = versionChoice(input.package);
    if (hint?.note !== undefined) problems.push({ path: input.package.path, message: hint.note });
    const confidence = hint === undefined || hint.confidence === 'high' ? 'high' : 'possible';
    const files = [...input.files].filter(isJsFile).sort();

    const exposes = await providedApps(input.package.path, files, session, confidence, signal);
    const consumes = await registeredApps(input.package.path, files, session, confidence, signal);
    return { exposes, consumes, problems };
  },
});

function versionChoice(pkg: PackageProfile): DialectChoice | undefined {
  const version = frameworkVersion(pkg, 'single-spa');
  return version === undefined ? undefined : dialectForVersion(SUPPORTS, 'single-spa', version);
}

async function providedApps(
  packageDir: string,
  files: readonly string[],
  session: JsSession,
  confidence: 'high' | 'possible',
  signal: AbortSignal,
): Promise<ExposedContract[]> {
  const analyzer = new ExportAnalyzer(session);
  const modules = await lifecycleModules(files, session, analyzer);
  if (modules.length === 0 || signal.aborted) return [];
  const named = await applicationName(packageDir, session);
  if (named === undefined) return [];
  // One package is one application, even if several files export lifecycles: the first leads.
  const [first] = modules;
  if (first === undefined) return [];
  return [
    {
      kind: 'micro-frontend-app',
      name: named.name,
      location: { path: first.file, line: first.line },
      signature: {
        lifecycles: first.lifecycles,
        framework: first.framework,
        entry: first.file,
      },
      exposedVia: `single-spa:${named.name}`,
      confidence: named.exact && confidence === 'high' ? 'high' : 'possible',
      dialect: 'single-spa',
    },
  ];
}

/** `@org/project` from `singleSpaDefaults({ orgName, projectName })`, else the package name. */
async function applicationName(
  packageDir: string,
  session: JsSession,
): Promise<{ name: string; exact: boolean } | undefined> {
  for (const config of session.configs) {
    if (ownerOf(session, config.file) !== packageDir) continue;
    for (const call of config.pluginCalls) {
      if (call.type !== 'call' || !/singleSpaDefaults$/.test(call.callee)) continue;
      const project = asString(getPath(call.args[0], 'projectName'));
      const org = asString(getPath(call.args[0], 'orgName'));
      if (project !== undefined)
        return { name: org === undefined ? project : `@${org}/${project}`, exact: true };
    }
  }
  const { name } = await packageEntries(packageDir, session);
  return name === undefined ? undefined : { name, exact: false };
}

async function registeredApps(
  packageDir: string,
  files: readonly string[],
  session: JsSession,
  confidence: 'high' | 'possible',
  signal: AbortSignal,
): Promise<ConsumedContract[]> {
  const urls = await importMapUrls(session, packageDir);
  const grouped = new Map<string, { evidence: string; usages: ConsumedContract['usages'] }>();
  const add = (name: string, evidence: string, usage: ConsumedContract['usages'][number]): void => {
    const group = grouped.get(name) ?? { evidence, usages: [] };
    group.usages.push(usage);
    grouped.set(name, group);
  };
  for (const file of files) {
    if (signal.aborted) break;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    const lines = parsed.sourceFile.text.split(/\r?\n/);
    for (const r of registrations(parsed.sourceFile)) {
      const url = urls.get(r.name);
      const snippet = (lines[r.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
      add(r.name, 'register-application', {
        location: { path: file, line: r.line },
        ...(snippet === '' ? {} : { snippet }),
        details: { ...r.details, ...(url === undefined ? {} : { url }) } satisfies UsageDetails,
      });
    }
  }
  for (const a of await layoutApplications(session, packageDir)) {
    const url = urls.get(a.name);
    add(a.name, 'layout', {
      location: { path: a.file, line: a.line },
      ...(a.snippet === '' ? {} : { snippet: a.snippet }),
      details: { layout: true, ...(url === undefined ? {} : { url }) } satisfies UsageDetails,
    });
  }
  return [...grouped]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, group]) => ({
      kind: 'micro-frontend-app' as const,
      reference: { specifier: name, name: '*' },
      usages: group.usages
        .sort((a, b) =>
          a.location.path < b.location.path
            ? -1
            : a.location.path > b.location.path
              ? 1
              : a.location.line - b.location.line,
        )
        .slice(0, MAX_USAGES),
      confidence,
      evidence: group.evidence,
      dialect: 'single-spa',
    }));
}
