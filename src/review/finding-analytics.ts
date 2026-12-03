import { CONTRACT_KINDS, type ContractKind } from '../extractors/contracts/contract.js';
import type { AgentFinding } from './findings.js';

// The three axes analytics classifies a finding on (architecture: Analytics, What it counts). All
// of them come from data the agent already has, and none from a model.

/** `proven` is for a failed sandboxed type-check, which is not built yet, so nothing sets it. */
export const CONFIDENCES = ['proven', 'high', 'possible'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

export const STAGES = ['consumer-build', 'deploy', 'runtime'] as const;
export type Stage = (typeof STAGES)[number];

/**
 * What became of a finding. `open` while its PR is open. `superseded` when a newer push still has
 * the same finding, so it is counted on that newer record and not twice. `dismissed` is reserved
 * for a "not useful" action that does not exist yet, and nothing sets it.
 */
export const OUTCOMES = [
  'open',
  'fixed',
  'overridden',
  'dismissed',
  'merged_unresolved',
  'closed_unmerged',
  'superseded',
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** Where a break of each kind would show up first (architecture: Analytics). */
const STAGE_OF_KIND: Readonly<Record<ContractKind, Stage>> = {
  component: 'consumer-build',
  function: 'consumer-build',
  class: 'consumer-build',
  type: 'consumer-build',
  value: 'consumer-build',
  package: 'consumer-build',
  'db-table': 'deploy',
  'db-column': 'deploy',
  'env-var': 'deploy',
  'config-key': 'deploy',
  'deploy-output': 'deploy',
  'federation-module': 'runtime',
  'micro-frontend-app': 'runtime',
  'http-endpoint': 'runtime',
  'api-operation': 'runtime',
  event: 'runtime',
  'browser-state': 'runtime',
};

/** The kind inside a contract id (`repo[:package]:kind:name`), or `undefined` for anything else. */
export function kindOfContractId(contractId: string): ContractKind | undefined {
  const parts = contractId.split(':');
  return [parts[1], parts[2]].find((p): p is ContractKind =>
    (CONTRACT_KINDS as readonly string[]).includes(p ?? ''),
  );
}

/** The estimated stage, always an estimate. A finding about no contract (a code problem) has none. */
export function stageOf(finding: Pick<AgentFinding, 'contractId'>): Stage | undefined {
  if (finding.contractId === undefined) return undefined;
  const kind = kindOfContractId(finding.contractId);
  return kind === undefined ? undefined : STAGE_OF_KIND[kind];
}

/**
 * `high` when the run verified the finding and it names at least one use found in code, otherwise
 * `possible`. `proven` waits for the sandboxed type-check.
 */
export function confidenceOf(
  finding: Pick<AgentFinding, 'consumers'>,
  verified: boolean,
): Confidence {
  return verified && finding.consumers.length > 0 ? 'high' : 'possible';
}
