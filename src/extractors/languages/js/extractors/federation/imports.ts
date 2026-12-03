import ts from 'typescript';
import type { ConsumedContract } from '../../../../contracts/contract.js';
import type { ExtractInput } from '../../../../contracts/sdk.js';
import type { FederationContainer } from '../../config/federation.js';
import { isJsFile } from '../../parse/parse.js';
import type { JsSession } from '../../session.js';
import { collectImports, thenMembers } from '../modules/imports.js';
import { findUsages } from '../modules/usages.js';
import type { UsageDetails } from '../../../../contracts/usage-details.js';

const MAX_USAGES = 500;
const MAX_SNIPPET = 200;

interface Accumulated {
  container: string;
  key: string;
  alias: string;
  evidence: string;
  dialect: string | undefined;
  usages: ConsumedContract['usages'];
}

/**
 * Imports of remote modules: `host/ui`, `import('cart/Cart')`. Only specifiers whose first
 * segment is a configured remote alias count; the alias resolves to the remote's federation
 * name, so `reference` is `{ specifier: <container>, name: './ui' }`, matching what the
 * provider exposes.
 */
export async function remoteImports(
  input: ExtractInput,
  session: JsSession,
  containers: readonly FederationContainer[],
  signal: AbortSignal,
  dialectOf: (container: FederationContainer) => string,
): Promise<ConsumedContract[]> {
  // Alias → the remote's container name, and the dialect of the config that declared it.
  const aliases = new Map<string, { container: string; dialect: string }>();
  for (const c of containers) {
    for (const remote of c.remotes.values())
      aliases.set(remote.alias, { container: remote.container, dialect: dialectOf(c) });
  }
  if (aliases.size === 0) return [];

  const found = new Map<string, Accumulated>();
  for (const file of [...input.files].filter(isJsFile).sort()) {
    if (signal.aborted) break;
    const parsed = await session.sources.get(file);
    if (parsed === undefined) continue;
    const lines = parsed.sourceFile.text.split(/\r?\n/);
    const { bindings, direct } = collectImports(parsed.sourceFile);
    // A namespace import is recorded by the members it reads (`shop.list()` → `list`).
    const namespaceMembers = new Map<string, string[]>();
    for (const u of findUsages(
      parsed.sourceFile,
      bindings.filter((b) => b.namespace),
    )) {
      if (u.name === '*') continue;
      namespaceMembers.set(u.binding.local, [
        ...(namespaceMembers.get(u.binding.local) ?? []),
        u.name,
      ]);
    }
    const uses = [
      ...bindings.flatMap((b) =>
        (b.namespace ? (namespaceMembers.get(b.local) ?? ['*']) : [b.name]).map((member) => ({
          specifier: b.specifier,
          member,
          line: b.line,
          evidence: b.evidence,
        })),
      ),
      ...direct.map((d) => ({
        specifier: d.specifier,
        member: d.name,
        line: d.line,
        evidence: d.evidence,
      })),
      ...runtimeLoads(parsed.sourceFile),
      ...nativeLoads(parsed.sourceFile),
    ];
    for (const use of uses) {
      const [alias, ...rest] = use.specifier.split('/');
      const remote = alias === undefined ? undefined : aliases.get(alias);
      if (remote === undefined || alias === undefined || rest.length === 0) continue;
      const container = remote.container;
      const key = `./${rest.join('/')}`;
      const id = `${container}\u0000${key}`;
      const entry = found.get(id) ?? {
        container,
        key,
        alias,
        evidence: use.evidence,
        dialect: remote.dialect,
        usages: [],
      };
      const existing = entry.usages.find(
        (u) => u.location.path === file && u.location.line === use.line,
      );
      if (existing === undefined) {
        const snippet = (lines[use.line - 1] ?? '').trim().slice(0, MAX_SNIPPET);
        entry.usages.push({
          location: { path: file, line: use.line },
          ...(snippet === '' ? {} : { snippet }),
          details: { alias, members: [use.member] } satisfies UsageDetails,
        });
      } else {
        const details = existing.details as { alias: string; members: string[] }; // set just above, typed UsageDetails
        if (!details.members.includes(use.member))
          details.members = [...details.members, use.member].sort();
      }
      found.set(id, entry);
    }
  }
  return [...found.values()]
    .sort((a, b) => compare(a.container, b.container) || compare(a.key, b.key))
    .map((e) => ({
      kind: 'federation-module' as const,
      reference: { specifier: e.container, name: e.key },
      usages: e.usages
        .sort(
          (a, b) => compare(a.location.path, b.location.path) || a.location.line - b.location.line,
        )
        .slice(0, MAX_USAGES),
      confidence: 'high' as const,
      evidence: e.evidence,
      ...(e.dialect === undefined ? {} : { dialect: e.dialect }),
    }));
}

/**
 * `loadRemote('shop/Cart')` of the Module Federation runtime (also `instance.loadRemote(…)`):
 * a remote module loaded by name. What is read from the result is not followed.
 */
function runtimeLoads(
  sf: ts.SourceFile,
): { specifier: string; member: string; line: number; evidence: string }[] {
  const found: { specifier: string; member: string; line: number; evidence: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      /(^|\.)loadRemote$/.test(node.expression.getText(sf)) &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push({
        specifier: node.arguments[0].text,
        member: '*',
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        evidence: 'runtime-load',
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * Native Federation: `loadRemoteModule('mfe1', './Component')` and
 * `loadRemoteModule({ remoteName: 'mfe1', exposedModule: './Component' })`, with the members
 * the `.then` callback reads (`m => m.Component`).
 */
function nativeLoads(
  sf: ts.SourceFile,
): { specifier: string; member: string; line: number; evidence: string }[] {
  const found: { specifier: string; member: string; line: number; evidence: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && /(^|\.)loadRemoteModule$/.test(node.expression.getText(sf))) {
      const [first, second] = node.arguments;
      let remote: string | undefined;
      let module: string | undefined;
      if (first !== undefined && ts.isStringLiteralLike(first)) {
        remote = first.text;
        module = second !== undefined && ts.isStringLiteralLike(second) ? second.text : undefined;
      } else if (first !== undefined && ts.isObjectLiteralExpression(first)) {
        for (const p of first.properties) {
          if (!ts.isPropertyAssignment(p) || !ts.isStringLiteralLike(p.initializer)) continue;
          if (p.name.getText(sf) === 'remoteName') remote = p.initializer.text;
          if (p.name.getText(sf) === 'exposedModule') module = p.initializer.text;
        }
      }
      if (remote !== undefined && module !== undefined) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        for (const member of thenMembers(node)) {
          found.push({
            specifier: `${remote}/${module.replace(/^\.\//, '')}`,
            member,
            line,
            evidence: 'runtime-load',
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
