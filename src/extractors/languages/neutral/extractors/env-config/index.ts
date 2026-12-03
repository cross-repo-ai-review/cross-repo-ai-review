import type { ExposedContract } from '../../../../contracts/contract.js';
import path from 'node:path';
import { baseName } from '../../../../contracts/paths.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION } from '../../../../contracts/sdk.js';
import type { NeutralSession } from '../../session.js';
import { readCompose } from './compose.js';
import { readDockerfile, readDotenv, type EnvDefinition } from './dotenv.js';
import { readHelmTemplate, readHelmValues } from './helm.js';
import { looksLikeKubernetes, readKubernetes } from './kubernetes.js';
import { readTerraform } from './terraform.js';
import { safeValue } from './value.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DEFINITIONS_PER_VARIABLE = 50;

type Source = 'dotenv' | 'compose' | 'dockerfile' | 'kubernetes' | 'helm' | 'terraform';
/** What a file is read as: a source, and for Helm which part of a chart it is. */
type Kind = Source | 'helm-values' | 'helm-template';
const SOURCES: readonly { source: Source; pattern: RegExp }[] = [
  { source: 'dotenv', pattern: /^\.env(?:\..+)?$/ },
  { source: 'compose', pattern: /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/ },
  { source: 'dockerfile', pattern: /^(?:Dockerfile(?:\.[\w-]+)?|[\w-]+\.Dockerfile)$/ },
];

type Definition = {
  source: Source;
  file: string;
  line: number;
  service?: string;
  value?: string;
};

/**
 * What a file is. The names decide `.env*`, Compose and Dockerfiles; a `.tf` file is Terraform; a
 * `values*.yaml` beside a `Chart.yaml` is a chart's values, and a YAML file in a chart's `templates/`
 * is a template; any other YAML file is a Kubernetes manifest when its text says it is one.
 */
function classify(file: string, files: ReadonlySet<string>): Kind | undefined {
  const base = baseName(file);
  const direct = SOURCES.find((s) => s.pattern.test(base))?.source;
  if (direct !== undefined) return direct;
  if (/\.tf$/.test(base)) return 'terraform';
  const dir = path.posix.dirname(file);
  if (/^values(?:[-.][\w.-]+)?\.ya?ml$/.test(base) && files.has(path.posix.join(dir, 'Chart.yaml')))
    return 'helm-values';
  if (
    /\.(?:ya?ml|tpl)$/.test(base) &&
    path.posix.basename(dir) === 'templates' &&
    files.has(path.posix.join(path.posix.dirname(dir), 'Chart.yaml'))
  )
    return 'helm-template';
  if (/\.ya?ml$/.test(base) && base !== 'Chart.yaml' && base !== 'Chart.lock') return 'kubernetes';
  return undefined;
}

/** The chart's name: `name:` in its `Chart.yaml`, else the folder's. */
function chartName(chartYaml: string | undefined, dir: string): string {
  const m = chartYaml === undefined ? null : /^name:\s*["']?([^\s"']+)/m.exec(chartYaml);
  return m?.[1] ?? path.posix.basename(dir);
}

/**
 * `env-config`, provider side: the variables a repo defines in `.env*` files, Docker Compose
 * (`environment`, `build.args`) and Dockerfiles (`ENV`, `ARG`), as one `env-var` contract per
 * variable listing where it is defined. A value is kept only when it is safe to store (a URL or
 * host with a port, credentials removed), never for a name that looks like a secret. Kubernetes
 * manifests, Helm charts (values and templates) and Terraform resources are read too (`kubernetes.ts`,
 * `helm.ts`, `terraform.ts`); the code that reads the variables is the language packs'.
 */
export const envConfig = defineExtractor<NeutralSession>({
  name: 'env-config',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: [{ framework: 'env-files', range: '*', dialect: 'env-files' }],
  detect: () => true,
  async extract(input, { session, signal }) {
    const problems: ScanProblem[] = [];
    const byName = new Map<string, Definition[]>();
    const fileSet = new Set(input.files);
    const charts = new Map<string, string>();
    for (const file of [...input.files].sort()) {
      if (signal.aborted) break;
      const kind = classify(file, fileSet);
      if (kind === undefined) continue;
      const text = await session.reader.text(file, MAX_FILE_BYTES);
      if (text === undefined) continue;
      let read: EnvDefinition[] | { problem: string };
      let source: Source = kind === 'helm-values' || kind === 'helm-template' ? 'helm' : kind;
      if (kind === 'helm-values' || kind === 'helm-template') {
        const root =
          kind === 'helm-values'
            ? path.posix.dirname(file)
            : path.posix.dirname(path.posix.dirname(file));
        let chart = charts.get(root);
        if (chart === undefined) {
          chart = chartName(
            await session.reader.text(path.posix.join(root, 'Chart.yaml'), MAX_FILE_BYTES),
            root,
          );
          charts.set(root, chart);
        }
        read = kind === 'helm-values' ? readHelmValues(text, chart) : readHelmTemplate(text, chart);
      } else if (kind === 'kubernetes') {
        // Most YAML files are not manifests: only one that says it is, is read.
        if (!looksLikeKubernetes(text)) continue;
        read = readKubernetes(text);
      } else if (kind === 'terraform') read = readTerraform(text);
      else if (kind === 'compose') read = readCompose(text);
      else if (kind === 'dotenv') read = readDotenv(text);
      else read = readDockerfile(text);
      source = kind === 'helm-values' || kind === 'helm-template' ? 'helm' : source;
      if ('problem' in read) {
        problems.push({ path: file, message: read.problem });
        continue;
      }
      for (const d of read) add(byName, d, source, file);
    }
    problems.push(...session.reader.problems.filter((p) => input.files.includes(p.path)));

    const exposes: ExposedContract[] = [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, found]) => {
        const first = found[0] as Definition;
        return {
          kind: 'env-var',
          name,
          location: { path: first.file, line: first.line },
          signature: { definitions: found.slice(0, MAX_DEFINITIONS_PER_VARIABLE) },
          confidence: 'high',
          dialect: 'env-files',
        };
      });
    return { exposes, consumes: [], problems };
  },
});

function add(
  byName: Map<string, Definition[]>,
  d: EnvDefinition,
  source: Source,
  file: string,
): void {
  const value = safeValue(d.name, d.raw);
  const entry: Definition = {
    source,
    file,
    line: d.line,
    ...(d.service === undefined ? {} : { service: d.service }),
    ...(value === undefined ? {} : { value }),
  };
  byName.set(d.name, [...(byName.get(d.name) ?? []), entry]);
}
