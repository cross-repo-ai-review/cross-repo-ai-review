import type { ContractKind } from './contract.js';

/**
 * Stable contract ids: `repo[:package]:kind:name`, e.g. `mfe-3-common:component:DataTable`.
 * Built only from what the contract is, never from an extractor or parser version, so a
 * rescan with a newer extractor never renames a contract.
 */
export function contractId(parts: {
  repoId: string;
  packagePath: string;
  kind: ContractKind;
  name: string;
}): string {
  const segments = [parts.repoId.trim().toLowerCase()];
  if (parts.packagePath !== '.' && parts.packagePath !== '') segments.push(parts.packagePath);
  segments.push(parts.kind, parts.name.trim());
  return segments.map(escapeSegment).join(':');
}

// Names may contain ':' (for example `GET /users/:id`); escaping keeps the id unambiguous.
function escapeSegment(segment: string): string {
  return segment.replace(/%/g, '%25').replace(/:/g, '%3A');
}
