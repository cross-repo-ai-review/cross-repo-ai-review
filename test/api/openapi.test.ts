import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../../src/api/openapi.js';

describe('OpenAPI document', () => {
  const doc = buildOpenApiDocument();

  it('documents the health endpoints and the error shape', () => {
    expect(Object.keys(doc.paths ?? {})).toEqual(expect.arrayContaining(['/healthz', '/readyz']));
    expect(doc.components?.schemas).toHaveProperty('ErrorResponse');
  });

  it('describes a review in the list with a count of findings and one opened with the list of them', () => {
    const schemas = doc.components?.schemas as Record<
      string,
      { properties?: Record<string, { type?: string }>; required?: string[] }
    >;
    expect(schemas['ReviewSummary']?.properties?.['findings']?.type).toBe('integer');
    // The detail is a flat object: a count and a list under one name would be an impossible type.
    expect(schemas['ReviewDetail']?.properties?.['findings']?.type).toBe('array');
    expect(schemas['ReviewDetail']?.required).toContain('findings');
  });

  it('has no graph endpoint, the graph screen was dropped (API 0.30.0)', () => {
    const paths = Object.keys(doc.paths ?? {});
    expect(paths.filter((p) => p.endsWith('/graph'))).toEqual([]);
    expect(doc.components?.schemas).not.toHaveProperty('RepoGraph');
  });

  it('describes the unsupported technologies on the stack of a repo, and the problems endpoint', () => {
    const schemas = doc.components?.schemas as Record<
      string,
      { properties?: Record<string, { properties?: Record<string, unknown> }> }
    >;
    expect(Object.keys(doc.paths ?? {})).toContain('/api/v1/repos/{repoId}/problems');
    expect(schemas['RepoDetail']?.properties?.['stack']).toBeDefined();
    expect(JSON.stringify(schemas['RepoDetail'])).toContain('"unsupported"');
    expect(schemas).toHaveProperty('RepoProblemsPage');
  });

  it('lets a setting be reset with null, and describes a value as a number, a text or a list', () => {
    const schemas = doc.components?.schemas as Record<string, unknown>;
    const change = JSON.stringify(schemas['ChangePlatformSettingsRequest']);
    expect(change).toContain('"type":"null"');
    expect(change).toContain('"type":"array"');
    // No shared component whose description would be overwritten by the field that used it last.
    expect(schemas).not.toHaveProperty('SettingValue');
    const setting = JSON.stringify(schemas['Setting']);
    expect(setting).toContain('The value the hub runs with when nothing sets one.');
    expect(setting).toContain(
      'The value in use: the custom one, else the deployment one, else the default.',
    );
  });

  it('matches the committed openapi.json (run `pnpm openapi` after API changes)', () => {
    const committed: unknown = JSON.parse(readFileSync('openapi.json', 'utf8'));
    expect(committed).toEqual(JSON.parse(JSON.stringify(doc)));
  });
});
