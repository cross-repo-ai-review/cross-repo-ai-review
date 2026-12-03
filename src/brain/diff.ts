import { compareText } from '../lib/hash.js';
import type { StoredExposedContract } from '../extractors/core/pipeline-types.js';
import { diffSignature, type Severity, type SignatureChange } from './signature-diff.js';

export {
  diffSignature,
  SEVERITIES,
  type Severity,
  type SignatureChange,
} from './signature-diff.js';

export interface ContractChange {
  contractId: string;
  kind: StoredExposedContract['kind'];
  name: string;
  change: 'removed' | 'added' | 'changed';
  severity: Severity;
  before?: Pick<StoredExposedContract, 'location' | 'signature' | 'signatureHash'>;
  after?: Pick<StoredExposedContract, 'location' | 'signature' | 'signatureHash'>;
  changes: SignatureChange[];
}

/** One side of a diff: a brain version, or a fresh scan of a commit. */
export interface DiffSide {
  exposes: readonly StoredExposedContract[];
  extractorVersions: Record<string, string>;
  parserVersions: Record<string, string>;
}

export type ContractDiff =
  | { comparable: true; changes: ContractChange[] }
  | {
      comparable: false;
      /** Tools whose versions differ, as `name: base → head`. Rescan the base, then diff. */
      mismatches: string[];
    };

const RANK: Record<Severity, number> = { breaking: 0, risky: 1, safe: 2 };

/**
 * The exposed contracts that were removed, added or changed between two scans of one repo.
 * Only like-for-like scans are compared (architecture: Diffs across upgrades): otherwise every
 * extractor upgrade would look like a breaking change.
 */
export function diffContracts(base: DiffSide, head: DiffSide): ContractDiff {
  const mismatches = [
    ...versionMismatches(base.extractorVersions, head.extractorVersions),
    ...versionMismatches(base.parserVersions, head.parserVersions),
  ];
  if (mismatches.length > 0) return { comparable: false, mismatches };

  const before = new Map(base.exposes.map((c) => [c.contractId, c]));
  const after = new Map(head.exposes.map((c) => [c.contractId, c]));
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort(compareText);
  const changes: ContractChange[] = [];
  for (const id of ids) {
    const b = before.get(id);
    const a = after.get(id);
    if (b !== undefined && a === undefined) changes.push(whole(b, 'removed', 'breaking'));
    else if (b === undefined && a !== undefined) changes.push(whole(a, 'added', 'safe'));
    else if (b !== undefined && a !== undefined && b.signatureHash !== a.signatureHash)
      changes.push(changed(b, a));
  }
  return { comparable: true, changes };
}

function whole(
  c: StoredExposedContract,
  change: 'removed' | 'added',
  severity: Severity,
): ContractChange {
  return {
    contractId: c.contractId,
    kind: c.kind,
    name: c.name,
    change,
    severity,
    [change === 'removed' ? 'before' : 'after']: sideOf(c),
    changes: [],
  };
}

function changed(b: StoredExposedContract, a: StoredExposedContract): ContractChange {
  const changes = diffSignature(b.signature, a.signature);
  // The hash moved but no known field explains it: say so rather than call it safe.
  if (changes.length === 0)
    changes.push({ part: 'signature', name: b.name, change: 'changed', severity: 'risky' });
  return {
    contractId: b.contractId,
    kind: b.kind,
    name: b.name,
    change: 'changed',
    severity: worst(changes),
    before: sideOf(b),
    after: sideOf(a),
    changes,
  };
}

function sideOf(c: StoredExposedContract): NonNullable<ContractChange['before']> {
  return {
    location: c.location,
    ...(c.signature === undefined ? {} : { signature: c.signature }),
    signatureHash: c.signatureHash,
  };
}

function worst(changes: readonly SignatureChange[]): Severity {
  return changes.reduce<Severity>((w, c) => (RANK[c.severity] < RANK[w] ? c.severity : w), 'safe');
}

function versionMismatches(base: Record<string, string>, head: Record<string, string>): string[] {
  return [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .sort(compareText)
    .filter((name) => base[name] !== head[name])
    .map((name) => `${name}: ${base[name] ?? 'none'} → ${head[name] ?? 'none'}`);
}
