import type { RepoClassifier } from '../brain/file-classes.js';
import { assessImpact } from '../brain/impact.js';
import { linkAgainst } from '../brain/linker.js';
import type { RepoScan } from '../brain/provider-index.js';
import type { SignatureChange } from '../brain/signature-diff.js';
import { canonicalJson } from '../lib/hash.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../extractors/core/pipeline-types.js';
import { parseUsageDetails, type UsageDetails } from '../extractors/contracts/usage-details.js';
import type { AgentFinding } from './findings.js';

/** The most mismatches one review keeps. */
export const MAX_USE_MISMATCHES = 50;

/** A new or changed use of another repo's contract that does not fit what that contract offers now. */
export interface UseMismatch {
  providerRepo: string;
  /** The provider's contract id and name. */
  target: string;
  contractName: string;
  /** Where in the PR's repo the use is. */
  path: string;
  line: number;
  verdict: 'breaks-now' | 'at-risk' | 'breaks-tests';
  reason: string;
}

/** How many of the PR's new or changed uses were looked at, for the funnel. */
export interface UseCheckCounts {
  /** Uses the PR adds or changes (their details differ from the base). */
  changed: number;
  /** Of them, those linked to a contract of another tracked repo. */
  linked: number;
  /** Of those, the ones that do not fit the contract. */
  mismatched: number;
}

const referenceKey = (c: Pick<StoredConsumedContract, 'kind' | 'reference'>) =>
  `${c.kind}\u0000${c.reference.specifier}\u0000${c.reference.name}`;

/** What a use says it does, without where: a moved line is not a changed use. */
function usageKey(path: string, details: unknown): string {
  const d = parseUsageDetails(details);
  const keysOnly = (r: Record<string, unknown> | undefined) =>
    r === undefined ? undefined : Object.keys(r).sort();
  return canonicalJson({
    path,
    ...d,
    readsFields: keysOnly(d.readsFields),
    sendsFields: keysOnly(d.sendsFields),
    sendsQuery: keysOnly(d.sendsQuery),
    sendsHeaders: keysOnly(d.sendsHeaders),
    statusChecks: keysOnly(d.statusChecks),
    elementReads: keysOnly(d.elementReads),
  });
}

/**
 * The uses a PR adds or changes, checked against what their provider offers now (recall plan,
 * item 1). A use that reads a response field the endpoint does not send, sends no field it
 * requires, passes a prop the component does not take, or reads a field a hook or a message does
 * not have, breaks as written. The check builds the change that would have taken those away from
 * the provider and judges the use with the same rules a provider's own change is judged with
 * (`brain/impact.ts`), so the verdicts and reasons are the same kind.
 */
export async function checkChangedUses(input: {
  repoId: string;
  baseConsumes: readonly StoredConsumedContract[];
  headConsumes: readonly StoredConsumedContract[];
  headExposes: readonly StoredExposedContract[];
  /** Every tracked repo's exposes; asked for only when the PR adds or changes a use. */
  providers: () => Promise<readonly RepoScan[]>;
  classify?: RepoClassifier;
}): Promise<{ mismatches: UseMismatch[]; counts: UseCheckCounts }> {
  const before = new Map<string, Set<string>>();
  for (const c of input.baseConsumes) {
    const keys = before.get(referenceKey(c)) ?? new Set<string>();
    for (const u of c.usages) keys.add(usageKey(u.location.path, u.details));
    before.set(referenceKey(c), keys);
  }
  // The usages of each head reference whose details the base does not have.
  const changedUsages = new Map<string, StoredConsumedContract['usages']>();
  for (const c of input.headConsumes) {
    const known = before.get(referenceKey(c));
    const fresh = c.usages.filter((u) => !known?.has(usageKey(u.location.path, u.details)));
    if (fresh.length > 0) changedUsages.set(referenceKey(c), fresh);
  }
  const counts: UseCheckCounts = {
    changed: [...changedUsages.values()].reduce((n, u) => n + u.length, 0),
    linked: 0,
    mismatched: 0,
  };
  if (changedUsages.size === 0) return { mismatches: [], counts };

  const providers = await input.providers();
  const contracts = new Map<string, StoredExposedContract>();
  for (const p of providers)
    if (p.repoId !== input.repoId) for (const e of p.exposes) contracts.set(e.contractId, e);
  const linked = linkAgainst(
    { repoId: input.repoId, exposes: input.headExposes, consumes: input.headConsumes },
    providers,
  );

  const mismatches = new Map<string, UseMismatch>();
  // One entry per reference can appear twice (an import and the JSX that uses it): each use is judged once.
  const judged = new Set<string>();
  for (const c of linked) {
    const usages = changedUsages.get(referenceKey(c));
    if (usages === undefined || c.link !== 'linked' || c.target === undefined) continue;
    if (c.providerRepo === undefined || c.providerRepo === input.repoId) continue;
    const contract = contracts.get(c.target);
    if (contract === undefined) continue;
    for (const usage of usages) {
      const id = `${referenceKey(c)}\u0000${usage.location.path}\u0000${String(usage.location.line)}\u0000${usageKey(usage.location.path, usage.details)}`;
      if (judged.has(id)) continue;
      judged.add(id);
      counts.linked += 1;
      let found = false;
      // Each thing the use reads or passes is judged on its own, so its reason names it.
      for (const taken of takenAway(contract, parseUsageDetails(usage.details))) {
        const report = assessImpact(
          [
            {
              contractId: contract.contractId,
              kind: contract.kind,
              name: contract.name,
              change: 'changed',
              severity: 'breaking',
              before: contract,
              after: contract,
              changes: [taken],
            },
          ],
          () => [{ ...c, usages: [usage], repo: input.repoId, version: 1 }],
          input.classify,
        );
        for (const u of report.changes.flatMap((x) => x.consumers).flatMap((h) => h.usages)) {
          const raw = u.verdict === 'breaks-on-upgrade' ? 'breaks-now' : u.verdict;
          // A provider's list of fields can be short of what it sends (the scan may not follow
          // all that builds the object), so a field read it does not list is at risk, not a break.
          // What the contract states (its props, the fields it requires) is judged as is.
          const verdict = SOFT_PARTS.has(taken.part) && raw === 'breaks-now' ? 'at-risk' : raw;
          const reason = reasonOf(
            taken,
            contract.name,
            raw !== 'breaks-now' && raw !== 'breaks-tests',
          );
          const key = `${u.path}\u0000${String(u.line)}\u0000${contract.contractId}\u0000${reason}`;
          if (!mismatches.has(key))
            mismatches.set(key, {
              providerRepo: c.providerRepo,
              target: contract.contractId,
              contractName: contract.name,
              path: u.path,
              line: u.line,
              verdict,
              reason,
            });
          found = true;
        }
      }
      if (found) counts.mismatched += 1;
    }
  }
  const list = [...mismatches.values()];
  list.sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.target.localeCompare(b.target),
  );
  return { mismatches: list.slice(0, MAX_USE_MISMATCHES), counts };
}

/**
 * Why a use does not fit, from the side of the code that uses it. `unsure` when the scan could not
 * see all the use does (a spread of props, a body it cannot read whole).
 */
function reasonOf(t: SignatureChange, contract: string, unsure: boolean): string {
  const name = `\`${t.name}\``;
  const what = `\`${contract}\``;
  switch (t.part) {
    case 'prop':
      if (t.change === 'removed') return `passes prop ${name}, which ${what} does not take`;
      return unsure
        ? `spreads props; ${what} requires prop ${name}, which may be missing`
        : `does not pass prop ${name}, which ${what} requires`;
    case 'return-field':
      return `reads ${name}, which ${what} does not return`;
    case 'response-field':
      return `reads ${name} from the response of ${what}, which does not send it`;
    case 'payload-field':
      return `reads ${name} from ${what}, which no producer is seen sending`;
    case 'request-field':
      return unsure
        ? `calls ${what}, which requires ${name}; the scan cannot see that it is sent`
        : `does not send ${name}, which ${what} requires`;
    case 'query-param':
      return unsure
        ? `calls ${what}, which requires query parameter ${name}; the scan cannot see that it is sent`
        : `does not send query parameter ${name}, which ${what} requires`;
    default:
      return `uses ${name} of ${what}, which it does not offer`;
  }
}

/** Fields read that the provider may send without the scan seeing it: judged at risk. */
const SOFT_PARTS: ReadonlySet<string> = new Set([
  'response-field',
  'payload-field',
  'return-field',
]);

type Sig = Record<string, unknown>;
const isObject = (v: unknown): v is Sig => typeof v === 'object' && v !== null && !Array.isArray(v);
const names = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.flatMap((x) =>
        typeof x === 'string'
          ? [x]
          : isObject(x) && typeof x['name'] === 'string'
            ? [x['name']]
            : [],
      )
    : [];
const removed = (part: string, name: string): SignatureChange => ({
  part,
  name,
  change: 'removed',
  severity: 'breaking',
});
const required = (part: string, name: string): SignatureChange => ({
  part,
  name,
  change: 'now-required',
  severity: 'breaking',
});

/**
 * A field read that the provider's list of fields does not have. Only judged when the provider
 * lists fields at all, and a nested path only when the provider lists the fields of its parent:
 * a provider that sends `owner` without saying what is in it says nothing about `owner.name`.
 */
function unknownPaths(read: readonly string[], offered: readonly string[]): string[] {
  if (offered.length === 0) return [];
  const has = new Set(offered);
  const listsChildren = (parent: string) =>
    offered.some((f) => f.startsWith(`${parent}.`) || f.startsWith(`${parent}[]`));
  return read.filter((path) => {
    if (has.has(path)) return false;
    const cut = Math.max(path.lastIndexOf('.'), path.lastIndexOf('[]'));
    if (cut <= 0) return true;
    const parent = path.slice(0, cut);
    return has.has(parent) && listsChildren(parent);
  });
}

/**
 * What the provider would have had to take away for this use to break: what the use reads or
 * passes that the contract does not offer, and what the contract requires that the use does not
 * send. Each becomes the signature change the impact rules already judge.
 */
function takenAway(contract: StoredExposedContract, d: UsageDetails): SignatureChange[] {
  const sig = isObject(contract.signature) ? contract.signature : {};
  const out: SignatureChange[] = [];
  // Props: a prop the component does not take, and a required prop not passed.
  if (d.props !== undefined && Array.isArray(sig['props'])) {
    const props: Sig[] = sig['props'].flatMap((x: unknown) => (isObject(x) ? [x] : []));
    const known = new Set(names(props));
    if (sig['acceptsMoreProps'] !== true)
      for (const p of d.props)
        if (!known.has(p) && p !== 'key' && p !== 'ref') out.push(removed('prop', p));
    for (const p of props) {
      const name = typeof p['name'] === 'string' ? p['name'] : undefined;
      const req = p['required'] === true || (p['required'] === undefined && p['optional'] !== true);
      if (name !== undefined && req && !d.props.includes(name)) out.push(required('prop', name));
    }
  }
  // A hook or function result: fields read that it does not return.
  const returns = isObject(sig['returns']) ? sig['returns'] : undefined;
  if (d.fieldsRead !== undefined && returns !== undefined && Array.isArray(returns['fields']))
    for (const f of unknownPaths(d.fieldsRead, names(returns['fields'])))
      out.push(removed('return-field', f));
  // An HTTP endpoint: response fields read, required request fields and query parameters sent.
  if (
    d.readsFields !== undefined &&
    Array.isArray(sig['responseFields']) &&
    contract.kind !== 'event'
  )
    for (const f of unknownPaths(Object.keys(d.readsFields), names(sig['responseFields'])))
      out.push(removed('response-field', f));
  if (d.sendsFields !== undefined)
    for (const f of names(sig['requiredRequestFields']))
      if (d.sendsFields[f] === undefined)
        out.push({ ...required('request-field', f), change: 'added' });
  if (d.sendsQuery !== undefined && d.spreadsQuery !== true)
    for (const q of names(sig['requiredQueryParams']))
      if (d.sendsQuery[q] === undefined)
        out.push({ ...required('query-param', q), change: 'added' });
  // An event: payload fields read that no producer sends.
  const payload = isObject(sig['payload']) ? sig['payload'] : undefined;
  if (contract.kind === 'event' && d.readsFields !== undefined && payload !== undefined)
    for (const f of unknownPaths(Object.keys(d.readsFields), names(payload['fields'])))
      out.push(removed('payload-field', f));
  return out;
}

/**
 * A mismatch as a finding at the PR's own line, beside the missing uses: the PR uses a contract
 * of another repo in a way that contract does not support today.
 */
export function useMismatchFinding(m: UseMismatch, myRepo: string): AgentFinding {
  const title = m.reason.charAt(0).toUpperCase() + m.reason.slice(1);
  return {
    category: 'missing_use',
    severity: m.verdict === 'breaks-now' ? 'high' : m.verdict === 'at-risk' ? 'medium' : 'low',
    title: title.length > 200 ? `${title.slice(0, 197)}...` : title,
    contractId: m.target,
    provider: { repo: myRepo, path: m.path, line: m.line, side: 'head' },
    consumers: [],
    reason:
      m.verdict === 'breaks-now'
        ? `This pull request ${m.reason}, as ${m.providerRepo} has it on its tracked branch, so the code will not work as written.`
        : `This pull request ${m.reason}, as ${m.providerRepo} has it on its tracked branch. The scan may not see all of what ${m.providerRepo} does, so check it.`,
    fixes: [],
  };
}
