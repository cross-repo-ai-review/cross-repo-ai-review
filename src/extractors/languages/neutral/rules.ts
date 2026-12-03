import type { FileRule } from '../../contracts/detection.js';

/** File formats that belong to no language: they select extractors without being frameworks. */
export const NEUTRAL_FILE_RULES: readonly FileRule[] = [
  {
    pattern: /^(?:.+[.-])?(?:openapi|swagger)\.(?:ya?ml|json)$/,
    label: 'openapi',
    kind: 'signal',
    extractors: ['openapi'],
  },
  {
    pattern: /^(?:.+[.-])?asyncapi\.(?:ya?ml|json)$/,
    label: 'asyncapi',
    kind: 'signal',
    extractors: ['asyncapi'],
  },
  // Avro and JSON Schema files of events, and the config file that can attach them to one.
  { pattern: /\.avsc$/, label: 'avro', kind: 'signal', extractors: ['asyncapi'] },
  {
    pattern: /^.+-value(?:\.schema)?\.json$/,
    label: 'event-schema',
    kind: 'signal',
    extractors: ['asyncapi'],
  },
  {
    pattern: /^\.cross-repo-ai-review\.yml$/,
    label: 'repo-config',
    kind: 'signal',
    extractors: ['asyncapi'],
  },
  { pattern: /\.sql$/i, label: 'sql', kind: 'signal', extractors: ['db-schema'] },
  {
    pattern: /\.(?:graphql|gql|graphqls)$/i,
    label: 'graphql',
    kind: 'signal',
    extractors: ['graphql'],
  },
  { pattern: /\.prisma$/i, label: 'prisma', kind: 'signal', extractors: ['db-schema'] },
  { pattern: /^\.env(\..+)?$/, label: 'dotenv', kind: 'signal', extractors: ['env-config'] },
  { pattern: /^\.env(\..+)?$/, label: 'dotenv', kind: 'signal', extractors: ['env-config'] },
  {
    pattern: /^(Dockerfile|Chart\.yaml|serverless\.ya?ml|(docker-)?compose(\.[\w-]+)?\.ya?ml)$/,
    label: 'deployment-config',
    kind: 'signal',
    extractors: ['env-config'],
  },
  { pattern: /\.tf$/, label: 'terraform', kind: 'signal', extractors: ['env-config'] },
  {
    // Manifests have no fixed name, so the conventional ones select `env-config`; any other YAML file
    // is read as a manifest once the extractor runs for another reason.
    pattern:
      /^(?:kustomization|deployment|statefulset|daemonset|cronjob|configmap|secret|pod|job)(?:[-.][\w.-]*)?\.ya?ml$/i,
    label: 'kubernetes-manifest',
    kind: 'signal',
    extractors: ['env-config'],
  },
];
