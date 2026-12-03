import { describe, expect, it } from 'vitest';
import { diffContracts, diffSignature, type DiffSide } from '../../src/brain/diff.js';
import type { ContractKind } from '../../src/extractors/contracts/contract.js';
import { contractId } from '../../src/extractors/contracts/ids.js';
import { sha256Of } from '../../src/lib/hash.js';
import type { StoredExposedContract } from '../../src/extractors/core/pipeline-types.js';
import { mfeHost, scanFiles } from '../helpers/scan.js';

function contract(
  kind: ContractKind,
  name: string,
  signature: StoredExposedContract['signature'],
  line = 1,
): StoredExposedContract {
  return {
    contractId: contractId({ repoId: 'host', packagePath: '.', kind, name }),
    kind,
    name,
    location: { path: 'src/ui.jsx', line },
    signature,
    confidence: 'high',
    signatureHash: sha256Of(signature),
    packagePath: '.',
    producedBy: 'react@1.0.0',
  };
}

const side = (...exposes: StoredExposedContract[]): DiffSide => ({
  exposes,
  extractorVersions: { react: '1.0.0' },
  parserVersions: { typescript: '6.0.3' },
});

const summary = (changes: ReturnType<typeof diffSignature>) =>
  changes.map((c) => [c.severity, c.part, c.name, c.change, c.field].filter(Boolean).join(' '));

describe('diffContracts', () => {
  it('lists removed, added and changed contracts by id, and ignores a move', () => {
    const button = contract('component', 'Button', { props: [{ name: 'label', required: true }] });
    const moved = { ...button, location: { path: 'src/ui.jsx', line: 40 } };
    const card = contract('component', 'Card', { props: [] });
    const input = contract('component', 'Input', { props: [] });
    const inputV2 = contract('component', 'Input', { props: [{ name: 'size', required: false }] });

    const diff = diffContracts(side(button, card, input), side(moved, inputV2));
    expect(diff.comparable).toBe(true);
    if (!diff.comparable) return;
    expect(diff.changes.map((c) => [c.contractId, c.change, c.severity])).toEqual([
      ['host:component:Card', 'removed', 'breaking'],
      ['host:component:Input', 'changed', 'safe'],
    ]);
    expect(diff.changes[1]?.before?.signature).toEqual({ props: [] });
    expect(diff.changes[1]?.after?.signature).toEqual(inputV2.signature);

    const added = diffContracts(side(), side(card));
    expect(added.comparable && added.changes[0]).toMatchObject({
      change: 'added',
      severity: 'safe',
    });
  });

  it('refuses to compare scans made by different extractor or parser versions', () => {
    const head = { ...side(), extractorVersions: { react: '1.1.0' }, parserVersions: {} };
    expect(diffContracts(side(), head)).toEqual({
      comparable: false,
      mismatches: ['react: 1.0.0 → 1.1.0', 'typescript: 6.0.3 → none'],
    });
  });

  it('calls a changed hash with no explained difference risky, not safe', () => {
    const a = contract('value', 'x', { a: 1 });
    const b = { ...a, signatureHash: 'sha256:other' };
    const diff = diffContracts(side(a), side(b));
    expect(diff.comparable && diff.changes[0]?.severity).toBe('risky');
  });
});

describe('diffSignature', () => {
  it('grades prop changes', () => {
    const before = {
      props: [
        { name: 'loading', required: false },
        { name: 'label', required: false },
        { name: 'onClick', required: true, type: '() => void' },
        { name: 'tone', required: false, default: "'info'" },
        { name: 'size', required: true },
      ],
      acceptsMoreProps: true,
    };
    const after = {
      props: [
        { name: 'isLoading', required: false },
        { name: 'icon', required: true },
        { name: 'label', required: true },
        { name: 'onClick', required: true, type: '(e: Event) => void' },
        { name: 'tone', required: false, default: "'neutral'" },
        { name: 'size', required: false },
      ],
    };
    expect(summary(diffSignature(before, after))).toEqual([
      'breaking prop icon added',
      'safe prop isLoading added',
      'breaking prop label now-required',
      'breaking prop loading removed',
      'breaking prop onClick changed type',
      'safe prop size now-optional',
      'risky prop tone changed default',
      'breaking component acceptsMoreProps changed acceptsMoreProps',
    ]);
  });

  it('grades parameters by position', () => {
    const before = { params: [{ name: 'id' }, { name: 'opts', optional: true }, { name: 'cb' }] };
    const after = { params: [{ name: 'id', type: 'string' }, { name: 'opts' }], async: true };
    expect(summary(diffSignature(before, after))).toEqual([
      // A type annotation added where there was none narrows nothing callers relied on.
      'safe param id changed type',
      'breaking param opts now-required',
      'breaking param cb removed',
      'risky signature async added',
    ]);
    expect(
      summary(diffSignature({ params: [] }, { params: [{ name: 'x', default: '1' }] })),
    ).toEqual(['safe param x added']);
  });

  it('reads a class constructor as its own key, never Object.prototype.constructor', () => {
    expect(diffSignature({ members: [] }, { members: [] })).toEqual([]);
    expect(summary(diffSignature({}, { constructor: [{ name: 'title' }] }))).toEqual([
      'breaking constructor-param title added',
    ]);
  });

  it('grades returned fields, exports and package fields', () => {
    expect(
      summary(
        diffSignature(
          { hook: true, returns: { fields: ['items', 'total'] } },
          { hook: true, returns: { fields: ['lines', 'total'] } },
        ),
      ),
    ).toEqual(['breaking return-field items removed', 'safe return-field lines added']);
    expect(
      summary(
        diffSignature(
          { hook: true, returns: { fields: ['items'], elementFields: { items: ['title', 'id'] } } },
          { hook: true, returns: { fields: ['items'], elementFields: { items: ['name', 'id'] } } },
        ),
      ),
    ).toEqual([
      'breaking return-element-field items[].title removed',
      'safe return-element-field items[].name added',
    ]);
    // A list one version could not follow is not a difference.
    expect(
      summary(
        diffSignature(
          { hook: true, returns: { fields: ['items'], elementFields: { items: ['title'] } } },
          { hook: true, returns: { fields: ['items'] } },
        ),
      ),
    ).toEqual([]);
    expect(summary(diffSignature({ returns: 'string' }, { returns: 'number' }))).toEqual([
      'breaking returns returns changed',
    ]);
    expect(
      summary(
        diffSignature(
          { container: 'host', exports: ['Button', 'formatPrice'], file: 'a.js' },
          { container: 'shell', exports: ['Button', 'Tooltip'], file: 'b.js' },
        ),
      ),
    ).toEqual([
      'breaking export formatPrice removed',
      'safe export Tooltip added',
      'breaking federation container changed name',
    ]);
    expect(
      summary(
        diffSignature(
          { version: '1.0.0', bin: ['old'], peerDependencies: { react: '^18' }, engines: {} },
          {
            version: '2.0.0',
            bin: [],
            peerDependencies: { react: '^19', 'react-dom': '^19' },
            engines: { node: '>=24' },
          },
        ),
      ),
    ).toEqual([
      'breaking bin old removed',
      'breaking peer-dependency react changed range',
      'breaking peer-dependency react-dom added',
      'breaking engine node added',
      'safe package version changed version',
    ]);
  });

  it('grades a peer or engine range that takes every version it did as safe', () => {
    const pkg = (react: string, node: string) => ({
      version: '1.0.0',
      peerDependencies: { react },
      engines: { node },
    });
    expect(
      summary(diffSignature(pkg('^18.2.0', '>=20'), pkg('^18.2.0 || ^19.0.0', '>=18'))),
    ).toEqual(['safe peer-dependency react changed range', 'safe engine node changed range']);
    // Narrowed, moved, or not a range the scan can compare: it can break.
    expect(
      summary(diffSignature(pkg('^18.0.0 || ^19.0.0', '>=20'), pkg('^19.0.0', 'latest'))),
    ).toEqual([
      'breaking peer-dependency react changed range',
      'breaking engine node changed range',
    ]);
  });
});

describe('diffContracts with the extractors', () => {
  it('finds a removed component and an export dropped from the federation module', async () => {
    const scan = async (components: string[]) => {
      const { result } = await scanFiles('host', mfeHost(components));
      return result;
    };
    const diff = diffContracts(await scan(['Button', 'Card']), await scan(['Card']));
    expect(diff.comparable).toBe(true);
    if (!diff.comparable) return;
    expect(diff.changes.map((c) => [c.contractId, c.change, c.severity])).toEqual([
      ['host:component:./ui#Button', 'removed', 'breaking'],
      ['host:federation-module:./ui', 'changed', 'breaking'],
    ]);
    expect(summary(diff.changes[1]?.changes ?? [])).toEqual(['breaking export Button removed']);
  });
});

describe('status codes of an HTTP route', () => {
  const sig = (statuses?: number[]) => ({
    method: 'POST',
    path: '/x',
    params: [],
    ...(statuses === undefined ? {} : { statuses }),
  });

  it('grades a code no longer sent as risky and a new one as safe', () => {
    expect(diffSignature(sig([200, 409]), sig([200, 422]))).toEqual([
      { part: 'status', name: '409', change: 'removed', severity: 'risky' },
      { part: 'status', name: '422', change: 'added', severity: 'safe' },
    ]);
  });

  it('says nothing when either side could not be read', () => {
    expect(diffSignature(sig([409]), sig())).toEqual([]);
    expect(diffSignature(sig(), sig([409]))).toEqual([]);
  });
});

describe('request headers of an HTTP route', () => {
  const sig = (requestHeaders?: string[]) => ({
    method: 'POST',
    path: '/x',
    params: [],
    ...(requestHeaders === undefined ? {} : { requestHeaders }),
  });

  it('grades a header no longer read as risky and a new one as safe', () => {
    expect(diffSignature(sig(['x-internal-key']), sig(['x-service-key']))).toEqual([
      { part: 'request-header', name: 'x-internal-key', change: 'removed', severity: 'risky' },
      { part: 'request-header', name: 'x-service-key', change: 'added', severity: 'safe' },
    ]);
  });

  it('treats a route that read no header as reading none', () => {
    expect(diffSignature(sig(), sig(['x-key']))).toEqual([
      { part: 'request-header', name: 'x-key', change: 'added', severity: 'safe' },
    ]);
  });
});

describe('request body fields of an HTTP route', () => {
  const sig = (requestFields?: string[]) => ({
    method: 'POST',
    path: '/x',
    params: [],
    ...(requestFields === undefined ? {} : { requestFields }),
  });

  it('grades a field no longer read as risky and a new one as safe', () => {
    expect(diffSignature(sig(['lines[].unitPrice']), sig(['lines[].unitPriceCents']))).toEqual([
      { part: 'request-field', name: 'lines[].unitPrice', change: 'removed', severity: 'risky' },
      { part: 'request-field', name: 'lines[].unitPriceCents', change: 'added', severity: 'safe' },
    ]);
  });
});

describe('required request body fields of an HTTP route', () => {
  const sig = (requestFields: string[], requiredRequestFields?: string[]) => ({
    method: 'POST',
    path: '/x',
    params: [],
    requestFields,
    ...(requiredRequestFields === undefined ? {} : { requiredRequestFields }),
  });

  it('grades a new required field as breaking and a new optional one as safe', () => {
    expect(diffSignature(sig(['a']), sig(['a', 'b', 'c'], ['b']))).toEqual([
      { part: 'request-field', name: 'b', change: 'added', severity: 'breaking' },
      { part: 'request-field', name: 'c', change: 'added', severity: 'safe' },
    ]);
  });

  it('grades a field that became required as breaking, and says nothing when it stops being', () => {
    expect(diffSignature(sig(['a']), sig(['a'], ['a']))).toEqual([
      {
        part: 'request-field',
        name: 'a',
        change: 'changed',
        field: 'required',
        before: 'optional',
        after: 'required',
        severity: 'breaking',
      },
    ]);
    expect(diffSignature(sig(['a'], ['a']), sig(['a']))).toEqual([]);
  });

  it('still grades a removed required field as risky', () => {
    expect(diffSignature(sig(['a'], ['a']), sig([]))).toEqual([
      { part: 'request-field', name: 'a', change: 'removed', severity: 'risky' },
    ]);
  });
});

describe('query parameters of an HTTP route', () => {
  const sig = (queryParams?: string[], requiredQueryParams?: string[]) => ({
    method: 'GET',
    path: '/x',
    params: [],
    ...(queryParams === undefined ? {} : { queryParams }),
    ...(requiredQueryParams === undefined ? {} : { requiredQueryParams }),
  });

  it('grades a new required parameter as breaking, and a new optional or a removed one as safe', () => {
    expect(diffSignature(sig(['page']), sig(['q', 'tenant'], ['tenant']))).toEqual([
      { part: 'query-param', name: 'page', change: 'removed', severity: 'safe' },
      { part: 'query-param', name: 'q', change: 'added', severity: 'safe' },
      { part: 'query-param', name: 'tenant', change: 'added', severity: 'breaking' },
    ]);
  });

  it('grades a parameter that became required as breaking, and says nothing when it stops being', () => {
    expect(diffSignature(sig(['page']), sig(['page'], ['page']))).toEqual([
      { part: 'query-param', name: 'page', change: 'now-required', severity: 'breaking' },
    ]);
    expect(diffSignature(sig(['page'], ['page']), sig(['page']))).toEqual([]);
  });

  it('does not report again a parameter that was already required', () => {
    expect(diffSignature(sig(['page', 'q'], ['page']), sig(['page'], ['page']))).toEqual([
      { part: 'query-param', name: 'q', change: 'removed', severity: 'safe' },
    ]);
  });
});

describe('response fields of an HTTP route', () => {
  const sig = (responseFields?: string[]) => ({
    method: 'GET',
    path: '/x',
    params: [],
    ...(responseFields === undefined ? {} : { responseFields }),
  });

  it('breaks on a field that is gone, and is safe for a new one', () => {
    expect(diffSignature(sig(['id', 'fullName']), sig(['id', 'displayName']))).toEqual([
      { part: 'response-field', name: 'displayName', change: 'added', severity: 'safe' },
      { part: 'response-field', name: 'fullName', change: 'removed', severity: 'breaking' },
    ]);
  });

  it('breaks on a value that became an object, and the other way round', () => {
    expect(diffSignature(sig(['price']), sig(['price', 'price.amount']))).toEqual([
      {
        part: 'response-field',
        name: 'price',
        change: 'changed',
        field: 'type',
        before: 'value',
        after: 'object',
        severity: 'breaking',
      },
      { part: 'response-field', name: 'price.amount', change: 'added', severity: 'safe' },
    ]);
  });

  it('says nothing when either side could not be read', () => {
    expect(diffSignature(sig(['a']), sig())).toEqual([]);
    expect(diffSignature(sig(), sig(['a']))).toEqual([]);
  });
});
