import { LineCounter, parseAllDocuments, type Document } from 'yaml';
import type { EnvDefinition } from './dotenv.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Where the pod spec is, by kind: `spec.template.spec` for most, `spec.jobTemplate…` for a CronJob. */
const POD_SPECS: Readonly<Record<string, readonly string[]>> = {
  Deployment: ['spec', 'template', 'spec'],
  StatefulSet: ['spec', 'template', 'spec'],
  DaemonSet: ['spec', 'template', 'spec'],
  ReplicaSet: ['spec', 'template', 'spec'],
  ReplicationController: ['spec', 'template', 'spec'],
  Job: ['spec', 'template', 'spec'],
  CronJob: ['spec', 'jobTemplate', 'spec', 'template', 'spec'],
  Pod: ['spec'],
};

/** A file that looks like a Kubernetes manifest: cheap, so a YAML file that is not one is not parsed. */
export const looksLikeKubernetes = (text: string): boolean =>
  /^apiVersion:/m.test(text) && /^kind:\s*\S/m.test(text) && !/\{\{/.test(text);

/**
 * The variables a Kubernetes manifest defines: the `env` of each container of a workload (a
 * `valueFrom` is defined with no value), and the keys of a ConfigMap's `data`. The keys of a Secret
 * are recorded and its values never are. The service is the workload, ConfigMap or Secret name.
 * Several documents in one file (`---`) are all read.
 */
export function readKubernetes(text: string): EnvDefinition[] | { problem: string } {
  const lines = new LineCounter();
  const documents = parseAllDocuments(text, { lineCounter: lines });
  const found: EnvDefinition[] = [];
  for (const document of documents) {
    if (document.errors.length > 0)
      return {
        problem: `Could not parse the Kubernetes file: ${document.errors[0]?.message ?? 'invalid'}`,
      };
    let data: unknown;
    try {
      data = document.toJS({ maxAliasCount: 100 });
    } catch {
      return { problem: 'Could not read the Kubernetes file: too many aliases' };
    }
    if (!isObject(data) || typeof data['kind'] !== 'string') continue;
    const metadata = isObject(data['metadata']) ? data['metadata'] : {};
    const service = typeof metadata['name'] === 'string' ? metadata['name'] : undefined;
    if (service === undefined) continue;
    const kind = data['kind'];
    const lineOf = (path: (string | number)[]): number => {
      const node = document.getIn(path, true);
      const range = isObject(node) && 'range' in node ? (node.range as number[] | null) : null;
      return range?.[0] === undefined ? 1 : lines.linePos(range[0]).line;
    };
    const spec = POD_SPECS[kind];
    if (spec !== undefined) workloadEnv(data, spec, service, lineOf, found);
    if (kind === 'ConfigMap' || kind === 'Secret') {
      for (const group of kind === 'Secret' ? ['data', 'stringData'] : ['data']) {
        const entries = data[group];
        if (!isObject(entries)) continue;
        for (const key of Object.keys(entries).sort()) {
          if (!NAME.test(key)) continue;
          const value = entries[key];
          found.push({
            name: key,
            line: lineOf([group, key]),
            // A Secret's values are never kept.
            raw:
              kind === 'ConfigMap' && (typeof value === 'string' || typeof value === 'number')
                ? String(value)
                : undefined,
            service,
          });
        }
      }
    }
  }
  return found;
}

function workloadEnv(
  data: Json,
  specPath: readonly string[],
  service: string,
  lineOf: (path: (string | number)[]) => number,
  found: EnvDefinition[],
): void {
  let spec: unknown = data;
  for (const part of specPath) spec = isObject(spec) ? spec[part] : undefined;
  if (!isObject(spec)) return;
  for (const group of ['containers', 'initContainers']) {
    const containers = spec[group];
    if (!Array.isArray(containers)) continue;
    containers.forEach((container, c) => {
      if (!isObject(container) || !Array.isArray(container['env'])) return;
      container['env'].forEach((entry, e) => {
        if (!isObject(entry) || typeof entry['name'] !== 'string' || !NAME.test(entry['name']))
          return;
        const value = entry['value'];
        found.push({
          name: entry['name'],
          line: lineOf([...specPath, group, c, 'env', e]),
          // `valueFrom` (a Secret, a ConfigMap, the pod's own fields) has no value to keep.
          raw: typeof value === 'string' || typeof value === 'number' ? String(value) : undefined,
          service,
        });
      });
    });
  }
}

export type { Document };
