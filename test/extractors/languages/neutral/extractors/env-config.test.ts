import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { neutralPack } from '../../../../../src/extractors/languages/neutral/pack.js';
import { safeValue } from '../../../../../src/extractors/languages/neutral/extractors/env-config/value.js';
import {
  readHelmTemplate,
  readHelmValues,
} from '../../../../../src/extractors/languages/neutral/extractors/env-config/helm.js';
import {
  looksLikeKubernetes,
  readKubernetes,
} from '../../../../../src/extractors/languages/neutral/extractors/env-config/kubernetes.js';
import { readTerraform } from '../../../../../src/extractors/languages/neutral/extractors/env-config/terraform.js';
import {
  readDockerfile,
  readDotenv,
} from '../../../../../src/extractors/languages/neutral/extractors/env-config/dotenv.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(neutralPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['env-config']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

describe('env-config values', () => {
  it('keeps only URLs, host:port and ports, without credentials or query strings', () => {
    expect(safeValue('API_URL', 'https://u:p@api.example.com/v1?token=abc')).toBe(
      'https://api.example.com/v1',
    );
    expect(safeValue('DB', 'db.internal:5432')).toBe('db.internal:5432');
    expect(safeValue('PORT', '8080')).toBe('8080');
    expect(safeValue('WORKERS', '8080')).toBeUndefined();
    expect(safeValue('LOG_LEVEL', 'debug')).toBeUndefined();
  });

  it('never keeps a value for a name that looks like a secret', () => {
    for (const name of [
      'STRIPE_SECRET',
      'AUTH_URL',
      'GITHUB_TOKEN',
      'DB_PASSWORD',
      'SENTRY_DSN',
      'API_KEY',
      'TLS_CERT',
    ])
      expect(safeValue(name, 'https://example.com/x')).toBeUndefined();
  });

  it('takes the default of a substitution and nothing from the shell', () => {
    expect(safeValue('A_URL', '${A_URL:-http://a:1}')).toBe('http://a:1');
    expect(safeValue('A_URL', '${A_URL}')).toBeUndefined();
    expect(safeValue('A_URL', 'http://$HOST/x')).toBeUndefined();
  });
});

describe('env-config readers', () => {
  it('reads .env lines, quotes, comments and export', () => {
    expect(
      readDotenv('# c\nA=1 # note\nexport B="x # y"\n\nC=\n').map((d) => [d.name, d.raw, d.line]),
    ).toEqual([
      ['A', '1', 2],
      ['B', 'x # y', 3],
      ['C', '', 5],
    ]);
  });

  it('reads ENV in both forms and ARG', () => {
    expect(
      readDockerfile('ENV A=1 B="two words"\nENV C d e\nARG F=9\nRUN echo ENV').map((d) => [
        d.name,
        d.raw,
      ]),
    ).toEqual([
      ['A', '1'],
      ['B', '"two words"'],
      ['C', 'd e'],
      ['F', '9'],
    ]);
  });
});

describe('env-config', () => {
  it('lists each definition of a variable once per variable, in file order', async () => {
    const result = await scan({
      '.env': 'BASE_URL=http://a:1\n',
      'compose.yaml': 'services:\n  s:\n    environment:\n      BASE_URL: http://a:1\n',
    });
    expect(result.exposes).toHaveLength(1);
    expect(result.exposes[0]).toMatchObject({
      kind: 'env-var',
      name: 'BASE_URL',
      location: { path: '.env', line: 1 },
    });
    expect(JSON.stringify(result.exposes[0]?.signature)).toContain('"service":"s"');
  });

  it('reports a Compose file that is not valid and keeps the .env files', async () => {
    const result = await scan({
      '.env': 'A_URL=http://a:1\n',
      'compose.yaml': 'services: [unclosed\n',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['A_URL']);
    expect(result.problems).toEqual([
      {
        path: 'compose.yaml',
        message: expect.stringMatching(/^Could not parse the Compose file/) as string,
      },
    ]);
  });

  it('ignores files that merely look similar', async () => {
    const result = await scan({ '.envrc': 'A=1', 'envfile.txt': 'A=1', 'compose.json': '{}' });
    expect(result.exposes).toEqual([]);
  });
});

/** `name value service` for each definition, with the value as the reader gives it. */
const defs = (list: ReturnType<typeof readTerraform>) =>
  list.map((d) => `${d.name} ${d.raw ?? '-'} ${d.service ?? '-'}`);

describe('env-config (Kubernetes)', () => {
  it('reads the env of every container, init containers too, and a valueFrom has no value', () => {
    const read = readKubernetes(`apiVersion: apps/v1
kind: Deployment
metadata: { name: api }
spec:
  template:
    spec:
      initContainers:
        - { name: i, env: [{ name: INIT, value: "1" }] }
      containers:
        - name: a
          env:
            - { name: A, value: "http://x:1" }
            - { name: B, valueFrom: { secretKeyRef: { name: s, key: k } } }
            - { name: C, value: 3 }
`);
    expect('problem' in read ? [] : defs(read)).toEqual([
      'A http://x:1 api',
      'B - api',
      'C 3 api',
      'INIT 1 api',
    ]);
  });

  it('reads a CronJob and a Pod, and several documents in one file', () => {
    const read = readKubernetes(`apiVersion: batch/v1
kind: CronJob
metadata: { name: nightly }
spec:
  jobTemplate: { spec: { template: { spec: { containers: [{ name: j, env: [{ name: R, value: "x" }] }] } } } }
---
apiVersion: v1
kind: Pod
metadata: { name: p }
spec:
  containers: [{ name: c, env: [{ name: P, value: "y" }] }]
`);
    expect('problem' in read ? [] : defs(read)).toEqual(['R x nightly', 'P y p']);
  });

  it('reads the keys of a ConfigMap with their values, and the keys of a Secret and never its values', () => {
    const read = readKubernetes(`apiVersion: v1
kind: ConfigMap
metadata: { name: cfg }
data:
  URL_A: "https://a.example.com"
  file.properties: "not a variable"
---
apiVersion: v1
kind: Secret
metadata: { name: sec }
data: { TOKEN_B: aHVudGVyMg== }
stringData: { PLAIN: hunter2 }
`);
    expect('problem' in read ? [] : defs(read)).toEqual([
      'URL_A https://a.example.com cfg',
      'TOKEN_B - sec',
      'PLAIN - sec',
    ]);
  });

  it('says a file is a manifest only when it has apiVersion and kind and is not a template', () => {
    expect(looksLikeKubernetes('apiVersion: v1\nkind: Pod\n')).toBe(true);
    expect(looksLikeKubernetes('name: ci\non: push\nenv:\n  A: b\n')).toBe(false);
    expect(looksLikeKubernetes('apiVersion: v1\nkind: Pod\nname: {{ .Values.x }}\n')).toBe(false);
  });

  it('reports a file it cannot parse, and reads nothing from a document with no name', () => {
    expect(readKubernetes('apiVersion: v1\nkind: Pod\nmetadata: [unclosed')).toMatchObject({
      problem: expect.stringContaining('Could not parse') as unknown,
    });
    expect(readKubernetes('apiVersion: v1\nkind: ConfigMap\ndata: { A: "b" }\n')).toEqual([]);
  });
});

describe('env-config (Helm)', () => {
  it('reads env maps written like variables and env lists, by the component they are under', () => {
    const read = readHelmValues(
      `env:
  TOP_URL: http://top:1
  lower: ignored
api:
  env:
    PORT: 8080
  extraEnvVars:
    - { name: ORDERS_URL, value: "http://o:2" }
    - { name: FROM_SECRET, valueFrom: { secretKeyRef: { name: s, key: k } } }
worker:
  config:
    QUEUE_URL: amqp://q:5672
replicaCount: 2
`,
      'shop',
    );
    expect('problem' in read ? [] : defs(read)).toEqual([
      'TOP_URL http://top:1 shop',
      'lower ignored shop',
      'PORT 8080 api',
      'ORDERS_URL http://o:2 api',
      'FROM_SECRET - api',
      'QUEUE_URL amqp://q:5672 worker',
    ]);
  });

  it('reads nothing from a map that is not written like variables', () => {
    const read = readHelmValues(
      'env:\n  some-key: 1\n  another: 2\nconfig:\n  replicas: 3\n',
      'shop',
    );
    expect(read).toEqual([]);
  });

  it('reads the capitalised names of a template, a literal value, and no value for an expression or a Secret', () => {
    const read = readHelmTemplate(
      `kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: app
          env:
            - name: LIT
              value: "http://lit:1"
            - name: TPL
              value: {{ .Values.x | quote }}
            - name: REF
              valueFrom:
                secretKeyRef: { name: s, key: k }
            - name: lowercase
              value: "x"
---
kind: ConfigMap
data:
  CM_URL: "http://cm:2"
  CM_TPL: {{ .Values.y }}
other:
  NOT_DATA: z
`,
      'shop',
    );
    expect(defs(read)).toEqual([
      'LIT http://lit:1 shop',
      'TPL - shop',
      'REF - shop',
      'CM_URL http://cm:2 shop',
      'CM_TPL - shop',
    ]);
    const secret = readHelmTemplate('kind: Secret\nstringData:\n  S_URL: "http://s:3"\n', 'shop');
    expect(defs(secret)).toEqual(['S_URL - shop']);
  });
});

describe('env-config (Terraform)', () => {
  it('reads a Lambda environment map: strings with a value, references and interpolations without', () => {
    const read = readTerraform(`resource "aws_lambda_function" "fn" {
  environment {
    variables = {
      A_URL = "https://a.example.com"
      B     = var.b
      C     = "\${var.base}/c"
      "D_URL" = "http://d:1"
    }
  }
}`);
    expect(defs(read)).toEqual([
      'A_URL https://a.example.com fn',
      'B - fn',
      'C - fn',
      'D_URL http://d:1 fn',
    ]);
  });

  it('reads env blocks with a name and a value, and a value_from has no value', () => {
    const read = readTerraform(`resource "kubernetes_deployment" "d" {
  spec { template { spec { container {
    env {
      name  = "X_URL"
      value = "http://x:1"
    }
    env {
      name = "Y"
      value_from { secret_key_ref { name = "s" key = "k" } }
    }
  } } } }
}`);
    expect(defs(read)).toEqual(['X_URL http://x:1 d', 'Y - d']);
  });

  it('reads an ECS task definition in jsonencode and in a JSON string, and a Docker env list', () => {
    const read = readTerraform(`resource "aws_ecs_task_definition" "t" {
  container_definitions = jsonencode([{ environment = [{ name = "E1", value = "http://e:1" }] }])
}
resource "aws_ecs_task_definition" "u" {
  container_definitions = <<DOC
[{"name": "c", "environment": [{"name": "E2", "value": "http://e:2"}]}]
DOC
}
resource "docker_container" "dc" {
  env = ["E3=redis://r:3", "E4=plain"]
}`);
    expect(defs(read)).toEqual([
      'E1 http://e:1 t',
      'E2 http://e:2 u',
      'E3 redis://r:3 dc',
      'E4 plain dc',
    ]);
  });

  it('skips comments and strings that look like blocks, and resources with no environment', () => {
    const read = readTerraform(`# env { name = "C1" value = "x" }
// env { name = "C2" value = "x" }
/* env { name = "C3" value = "x" } */
resource "aws_s3_bucket" "b" {
  tags = { Name = "env { name = \\"C4\\" }" }
  description = "variables = { C5 = \\"x\\" }"
}`);
    expect(read).toEqual([]);
  });

  it('gives the line of each variable in the file', () => {
    const read = readTerraform(
      'resource "aws_lambda_function" "fn" {\n  environment {\n    variables = {\n      A = "x"\n      B = "y"\n    }\n  }\n}',
    );
    expect(read.map((d) => [d.name, d.line])).toEqual([
      ['A', 4],
      ['B', 5],
    ]);
  });
});

describe('env-config (which file is which)', () => {
  const run = (files: Record<string, string>) =>
    scan(files).then((r) =>
      r.exposes.map((e) => {
        const d = (e.signature as { definitions: { source: string; service?: string }[] })
          .definitions;
        return `${e.name} ${d.map((x) => `${x.source}/${x.service ?? '-'}`).join(',')}`;
      }),
    );
  const pod =
    'apiVersion: v1\nkind: Pod\nmetadata: { name: p }\nspec:\n  containers: [{ name: c, env: [{ name: K, value: "1" }] }]\n';

  it('reads values beside a Chart.yaml as a chart’s, and one without a Chart.yaml as nothing', async () => {
    expect(
      await run({ 'chart/Chart.yaml': 'name: web\n', 'chart/values.yaml': 'env:\n  A: "1"\n' }),
    ).toEqual(['A helm/web']);
    // With something else that makes the extractor run, a values file with no chart is still not read.
    expect(await run({ '.env': 'X=1\n', 'values.yaml': 'env:\n  A: "1"\n' })).toEqual([
      'X dotenv/-',
    ]);
  });

  it('reads a YAML file in a chart’s templates folder as a template, and elsewhere only a manifest', async () => {
    expect(
      await run({
        'c/Chart.yaml': 'name: c\n',
        'c/templates/d.yaml': 'env:\n  - name: T_URL\n    value: "http://t:1"\n',
      }),
    ).toEqual(['T_URL helm/c']);
    expect(
      await run({ 'deploy/deployment.yaml': pod, '.github/ci.yml': 'name: ci\nenv:\n  CI: "1"\n' }),
    ).toEqual(['K kubernetes/p']);
  });

  it('does not report a YAML file with template syntax as a manifest it could not parse', async () => {
    const result = await scan({
      '.env': 'X=1\n',
      'deploy/other.yaml': 'apiVersion: v1\nkind: Pod\nname: {{ .Values.x }}\nspec: [unclosed\n',
    });
    expect(result.problems).toEqual([]);
  });

  it('reads .tf files, and keeps the same variable from several sources as one contract', async () => {
    const result = await run({
      'k/deployment.yaml': pod,
      'infra/main.tf': 'resource "docker_container" "d" {\n  env = ["K=2"]\n}',
    });
    expect(result).toEqual(['K terraform/d,kubernetes/p']);
  });
});
