import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { neutralPack } from '../../../../../src/extractors/languages/neutral/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(new Map(Object.entries(files)));
  const registry = new PackRegistry().register(neutralPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['openapi']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

const MINIMAL = (head: string) =>
  `${head}\npaths:\n  /ping:\n    get:\n      responses:\n        '200': { description: ok }\n`;

describe('openapi', () => {
  it('names operations METHOD /path and exposes them as api-operation', async () => {
    const result = await scan({ 'api/openapi.yaml': MINIMAL('openapi: 3.1.0') });
    expect(result.exposes.map((e) => [e.kind, e.name, e.dialect, e.confidence])).toEqual([
      ['api-operation', 'GET /ping', 'openapi-3', 'high'],
    ]);
  });

  it('reads files such as petstore.openapi.json anywhere in the package', async () => {
    const result = await scan({
      'docs/petstore.openapi.json': JSON.stringify({
        openapi: '3.0.0',
        paths: { '/pets': { get: {}, parameters: [] } },
      }),
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['GET /pets']);
  });

  it('skips a file called openapi.yaml that is not a spec, without a problem', async () => {
    const result = await scan({ 'openapi.yaml': 'replicaCount: 2\n' });
    expect(result.exposes).toEqual([]);
    expect(result.problems).toEqual([]);
  });

  it('marks an unknown spec version possible and says so', async () => {
    const result = await scan({ 'openapi.yaml': MINIMAL('openapi: 4.0.0') });
    expect(result.exposes[0]).toMatchObject({ confidence: 'possible', dialect: 'openapi-3' });
    expect(result.problems.map((p) => p.message)).toEqual(['openapi 4: untested version']);
  });

  it('lets an operation parameter replace the path-level one of the same name', async () => {
    const result = await scan({
      'openapi.yaml': [
        'openapi: 3.0.3',
        'paths:',
        '  /a/{id}:',
        '    parameters:',
        '      - { name: id, in: path, required: true, schema: { type: string } }',
        '    get:',
        '      parameters:',
        '        - { name: id, in: path, required: true, schema: { type: integer } }',
        '      responses: {}',
      ].join('\n'),
    });
    expect(result.exposes[0]?.signature).toMatchObject({
      parameters: [{ name: 'id', in: 'path', required: true, type: { type: 'integer' } }],
    });
  });

  it('keeps a recursive schema finite and reports a ref it cannot follow', async () => {
    const result = await scan({
      'openapi.yaml': [
        'openapi: 3.0.3',
        'paths:',
        '  /tree:',
        '    get:',
        '      responses:',
        "        '200':",
        '          description: ok',
        '          content:',
        '            application/json:',
        "              schema: { $ref: '#/components/schemas/Node' }",
        "        '404':",
        '          description: gone',
        '          content:',
        '            application/json:',
        "              schema: { $ref: 'other.yaml#/Missing' }",
        'components:',
        '  schemas:',
        '    Node:',
        '      type: object',
        '      properties:',
        "        child: { $ref: '#/components/schemas/Node' }",
      ].join('\n'),
    });
    const signature = JSON.stringify(result.exposes[0]?.signature);
    expect(signature).toContain('"child":{"$ref":"#/components/schemas/Node"}');
    expect(result.problems.map((p) => p.message)).toEqual([
      'Not followed ($ref outside this file or missing): other.yaml#/Missing',
    ]);
  });

  it('reads tab-indented JSON with real line numbers', async () => {
    const result = await scan({
      'swagger.json': '{\n\t"swagger": "2.0",\n\t"paths": { "/a": { "get": {} } }\n}',
    });
    expect(result.exposes.map((e) => [e.name, e.location.line])).toEqual([['GET /a', 3]]);
  });

  it('falls back to plain JSON when YAML refuses it (a repeated key), with line 1', async () => {
    const result = await scan({
      'swagger.json': '{"swagger":"2.0","swagger":"2.0","paths":{"/a":{"get":{}}}}',
    });
    expect(result.exposes.map((e) => [e.name, e.location.line])).toEqual([['GET /a', 1]]);
  });

  it('records a spec that cannot be parsed and keeps the other specs', async () => {
    const result = await scan({
      'openapi.yaml': 'openapi: [3.0\n  paths: {',
      'swagger.json': '{"swagger":"2.0","paths":{"/ok":{"get":{}}}}',
    });
    expect(result.exposes.map((e) => e.name)).toEqual(['GET /ok']);
    expect(result.problems).toEqual([
      {
        path: 'openapi.yaml',
        message: expect.stringMatching(/^Could not parse the spec/) as string,
      },
    ]);
  });

  it('refuses a YAML alias bomb instead of expanding it', async () => {
    const lines = ['openapi: 3.0.0', 'x-a: &a [1,2,3,4,5,6,7,8,9]'];
    for (let i = 0; i < 30; i++)
      lines.push(`x-b${i}: &b${i} [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]`);
    lines.push('paths: {}');
    const result = await scan({ 'openapi.yaml': lines.join('\n') });
    expect(result.runs[0]?.status).toBe('ok');
    expect(result.exposes).toEqual([]);
    expect(result.problems.map((p) => p.message)).toEqual([
      'Could not read the spec: too many aliases',
    ]);
  });
});
