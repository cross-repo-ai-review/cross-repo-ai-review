import { describe, expect, it } from 'vitest';
import type { ContractChange, SignatureChange } from '../../src/brain/diff.js';
import type { ReverseIndexConsumer } from '../../src/brain/documents.js';
import { assessImpact, withTransitiveImpact } from '../../src/brain/impact.js';
import type { ContractKind } from '../../src/extractors/contracts/contract.js';
import { defaultRegistry } from '../../src/extractors/core/packs.js';

function change(
  contractId: string,
  kind: ContractKind,
  changes: SignatureChange[],
  type: ContractChange['change'] = 'changed',
): ContractChange {
  const severity =
    changes.some((c) => c.severity === 'breaking') || type === 'removed' ? 'breaking' : 'safe';
  return {
    contractId,
    kind,
    name: contractId.split(':').at(-1) ?? contractId,
    change: type,
    severity,
    changes,
  };
}

function consumer(
  repo: string,
  usages: { line: number; details?: ReverseIndexConsumer['usages'][number]['details'] }[],
  extra: Partial<ReverseIndexConsumer> = {},
): ReverseIndexConsumer {
  return {
    kind: 'component',
    reference: { specifier: 'host/ui', name: 'Button' },
    usages: usages.map((u) => ({
      location: { path: 'src/Page.jsx', line: u.line },
      ...(u.details === undefined ? {} : { details: u.details }),
    })),
    confidence: 'high',
    evidence: 'jsx-usage',
    packagePath: '.',
    producedBy: 'react@1.0.0',
    repo,
    version: 1,
    ...extra,
  };
}

const prop = (
  name: string,
  c: SignatureChange['change'],
  severity: SignatureChange['severity'],
  field?: string,
): SignatureChange => ({
  part: 'prop',
  name,
  change: c,
  ...(field === undefined ? {} : { field }),
  severity,
});

const lines = (report: ReturnType<typeof assessImpact>) =>
  report.changes.flatMap((c) =>
    c.consumers.flatMap((k) =>
      k.usages.map((u) => `${k.repo}:${u.line} ${u.verdict} ${u.reasons.join(' | ')}`),
    ),
  );

describe('assessImpact', () => {
  it('breaks the uses that pass a removed prop, flags spreads, and spares the rest', () => {
    const report = assessImpact(
      [
        change('host:component:./ui#Button', 'component', [
          prop('loading', 'removed', 'breaking'),
          prop('isLoading', 'added', 'safe'),
        ]),
      ],
      () => [
        consumer('cart', [
          { line: 10, details: { props: ['loading', 'onClick'] } },
          { line: 20, details: { props: ['onClick'] } },
          { line: 30, details: { props: [], spreadsProps: true } },
        ]),
        // The import line, seen by js-modules: a prop change does not touch it.
        consumer('cart', [{ line: 2 }], {
          producedBy: 'js-modules@1.0.0',
          evidence: 'static-import',
        }),
      ],
    );
    expect(lines(report)).toEqual([
      'cart:10 breaks-now passes prop loading, which was removed',
      'cart:30 at-risk spreads props, which may include the removed prop loading',
    ]);
    expect(report.verdict).toBe('breaks-now');
    expect(report.counts).toEqual({
      'breaks-now': 1,
      'breaks-on-upgrade': 0,
      'at-risk': 1,
      'breaks-tests': 0,
    });
  });

  it('breaks uses that do not pass a new required prop, and flags a changed default', () => {
    const report = assessImpact(
      [
        change('c:component:Page', 'component', [
          prop('customerId', 'added', 'breaking'),
          prop('tone', 'changed', 'risky', 'default'),
        ]),
      ],
      () => [
        consumer('host', [
          { line: 5, details: { props: ['userId'] } },
          { line: 6, details: { props: ['customerId', 'tone'] } },
        ]),
      ],
    );
    expect(lines(report)).toEqual([
      'host:5 breaks-now does not pass prop customerId, which is now required | relies on the default of tone, which changed',
    ]);
  });

  it('breaks hook uses that read a removed field, and flags uses the scan cannot follow', () => {
    const removed: SignatureChange = {
      part: 'return-field',
      name: 'items',
      change: 'removed',
      severity: 'breaking',
    };
    const hook = {
      kind: 'function' as const,
      evidence: 'hook-call',
      reference: { specifier: 'host/ui', name: 'useCart' },
    };
    const report = assessImpact(
      [change('host:function:./ui#useCart', 'function', [removed])],
      () => [
        consumer('cart', [{ line: 43, details: { fieldsRead: ['items', 'total'] } }], hook),
        consumer('catalog', [{ line: 30, details: { fieldsRead: ['add'] } }], hook),
        consumer('account', [{ line: 7, details: {} }], hook),
      ],
    );
    expect(lines(report)).toEqual([
      'account:7 at-risk uses the result in a way the scan cannot follow; items is no longer returned',
      'cart:43 breaks-now reads items, which is no longer returned',
    ]);
  });

  it('breaks the lines that read a field removed from the items of a hook result', () => {
    const removed: SignatureChange = {
      part: 'return-element-field',
      name: 'items[].title',
      change: 'removed',
      severity: 'breaking',
    };
    const hook = {
      kind: 'function' as const,
      evidence: 'hook-call',
      reference: { specifier: 'host/ui', name: 'useCart' },
    };
    const report = assessImpact(
      [change('host:function:./ui#useCart', 'function', [removed])],
      () => [
        consumer(
          'cart',
          [{ line: 43, details: { elementReads: { items: { title: [84, 87], price: [90] } } } }],
          hook,
        ),
        consumer('catalog', [{ line: 30, details: { fieldsRead: ['items'] } }], hook),
      ],
    );
    // Reported where the field is read, not at the hook call, and only for the field removed.
    expect(lines(report)).toEqual([
      'cart:84 breaks-now reads title from each of items, which no longer have it',
      'cart:87 breaks-now reads title from each of items, which no longer have it',
    ]);
    expect(report.counts['breaks-now']).toBe(2);
  });

  it('flags, at the comparison, a consumer that tells apart a status code the endpoint no longer sends', () => {
    const removed: SignatureChange = {
      part: 'status',
      name: '409',
      change: 'removed',
      severity: 'risky',
    };
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '{?}/products/{id}/reserve', name: 'POST' },
    };
    const report = assessImpact(
      [
        {
          ...change('catalog:http-endpoint:POST /products/{id}/reserve', 'http-endpoint', [
            removed,
          ]),
          severity: 'risky',
        },
      ],
      () => [
        consumer(
          'cart',
          [{ line: 15, details: { statusChecks: { '409': [21], '404': [23] } } }],
          call,
        ),
        consumer('other', [{ line: 3, details: { statusChecks: { '404': [9] } } }], call),
        consumer('plain', [{ line: 4, details: {} }], call),
      ],
    );
    expect(lines(report)).toEqual([
      'cart:21 at-risk tells apart status 409, which POST /products/{id}/reserve no longer sends',
    ]);
  });

  it('breaks, at the header, a consumer that sends a header the endpoint replaced by another', () => {
    const rename: SignatureChange[] = [
      { part: 'request-header', name: 'x-internal-key', change: 'removed', severity: 'risky' },
      { part: 'request-header', name: 'x-service-key', change: 'added', severity: 'safe' },
    ];
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '{?}/invoices', name: 'POST' },
    };
    const send = (headers: Record<string, number[]>) => ({
      line: 7,
      details: { sendsHeaders: headers },
    });
    const report = assessImpact(
      [
        {
          ...change('invoices:http-endpoint:POST /invoices', 'http-endpoint', rename),
          severity: 'risky',
        },
      ],
      () => [
        consumer('cart', [send({ 'x-internal-key': [9] })], call),
        consumer('new', [send({ 'x-service-key': [9] })], call),
        consumer('none', [{ line: 3, details: {} }], call),
      ],
    );
    expect(lines(report)).toEqual([
      'cart:9 breaks-now sends header x-internal-key, which POST /invoices no longer reads (it reads x-service-key now)',
    ]);
  });

  it('says nothing about a header that is dropped and not replaced', () => {
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '/x', name: 'GET' },
    };
    const report = assessImpact(
      [
        {
          ...change('svc:http-endpoint:GET /x', 'http-endpoint', [
            { part: 'request-header', name: 'x-old', change: 'removed', severity: 'risky' },
          ]),
          severity: 'risky',
        },
      ],
      () => [consumer('web', [{ line: 1, details: { sendsHeaders: { 'x-old': [2] } } }], call)],
    );
    expect(lines(report)).toEqual([]);
  });

  it('breaks, at the field, a consumer that sends a body field the endpoint replaced by another', () => {
    const rename: SignatureChange[] = [
      { part: 'request-field', name: 'lines[].unitPrice', change: 'removed', severity: 'risky' },
      { part: 'request-field', name: 'lines[].unitPriceCents', change: 'added', severity: 'safe' },
    ];
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '{?}/invoices', name: 'POST' },
    };
    const send = (fields: Record<string, number[]>) => ({
      line: 7,
      details: { sendsFields: fields },
    });
    const report = assessImpact(
      [
        {
          ...change('invoices:http-endpoint:POST /invoices', 'http-endpoint', rename),
          severity: 'risky',
        },
      ],
      () => [
        consumer('cart', [send({ 'lines[].unitPrice': [108], 'lines[].sku': [107] })], call),
        consumer('new', [send({ 'lines[].unitPriceCents': [3] })], call),
        consumer('both', [send({ 'lines[].unitPrice': [5], 'lines[].unitPriceCents': [6] })], call),
        consumer('none', [{ line: 3, details: {} }], call),
      ],
    );
    expect(lines(report)).toEqual([
      'cart:108 breaks-now sends lines[].unitPrice, which POST /invoices no longer reads (it reads lines[].unitPriceCents now)',
    ]);
  });

  it('breaks a consumer that does not send a field the endpoint now requires, and doubts one it cannot read', () => {
    const changes: SignatureChange[] = [
      { part: 'request-field', name: 'currency', change: 'added', severity: 'breaking' },
    ];
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '{?}/invoices', name: 'POST' },
    };
    const report = assessImpact(
      [
        {
          ...change('invoices:http-endpoint:POST /invoices', 'http-endpoint', changes),
          severity: 'breaking',
        },
      ],
      () => [
        consumer('lacks', [{ line: 7, details: { sendsFields: { sku: [8] } } }], call),
        consumer('sends', [{ line: 7, details: { sendsFields: { currency: [8] } } }], call),
        consumer('blind', [{ line: 3, details: {} }], call),
      ],
    );
    expect(lines(report)).toEqual([
      'blind:3 at-risk calls POST /invoices, which now requires currency; the scan cannot see what it sends',
      'lacks:7 breaks-now does not send currency, which POST /invoices now requires',
    ]);
  });

  it('breaks a caller that does not send a query parameter the route now requires, and doubts one it cannot read', () => {
    const changes: SignatureChange[] = [
      { part: 'query-param', name: 'tenant', change: 'added', severity: 'breaking' },
      { part: 'query-param', name: 'page', change: 'removed', severity: 'safe' },
    ];
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '{?}/orders', name: 'GET' },
    };
    const report = assessImpact(
      [{ ...change('orders:http-endpoint:GET /orders', 'http-endpoint', changes) }],
      () => [
        consumer('lacks', [{ line: 7, details: { sendsQuery: { page: [7] } } }], call),
        consumer('sends', [{ line: 7, details: { sendsQuery: { tenant: [7] } } }], call),
        consumer('built', [{ line: 4, details: { sendsQuery: {}, spreadsQuery: true } }], call),
        consumer('blind', [{ line: 3, details: {} }], call),
      ],
    );
    expect(lines(report)).toEqual([
      'blind:3 at-risk calls GET /orders, which now requires query parameter tenant; the scan cannot see that it sends it',
      'built:4 at-risk calls GET /orders, which now requires query parameter tenant; the scan cannot see that it sends it',
      'lacks:7 breaks-now does not send query parameter tenant, which GET /orders now requires',
    ]);
  });

  it('breaks, at the read, a consumer that reads a response field that is gone or changed', () => {
    const changes: SignatureChange[] = [
      { part: 'response-field', name: 'fullName', change: 'removed', severity: 'breaking' },
      {
        part: 'response-field',
        name: 'price',
        change: 'changed',
        field: 'type',
        after: 'object',
        severity: 'breaking',
      },
      { part: 'response-field', name: 'meta', change: 'removed', severity: 'breaking' },
    ];
    const call = {
      kind: 'http-endpoint' as const,
      evidence: 'http-call',
      reference: { specifier: '{?}/users/{id}', name: 'GET' },
    };
    const reads = (r: Record<string, number[]>) => ({ line: 7, details: { readsFields: r } });
    const report = assessImpact(
      [
        {
          ...change('iam:http-endpoint:GET /users/{id}', 'http-endpoint', changes),
          severity: 'breaking',
        },
      ],
      () => [
        consumer(
          'cart',
          [reads({ fullName: [26], email: [27], price: [30], 'price.amount': [31] })],
          call,
        ),
        consumer('deep', [reads({ 'meta.k': [4] })], call),
        consumer('quiet', [reads({ email: [1] })], call),
      ],
    );
    expect(lines(report)).toEqual([
      'cart:26 breaks-now reads fullName from the response of GET /users/{id}, which no longer returns it',
      'cart:30 breaks-now reads price from the response of GET /users/{id}, which is now object',
      'deep:4 breaks-now reads meta from the response of GET /users/{id}, which no longer returns it',
    ]);
  });

  it('breaks only the uses of an export removed from a federation module', () => {
    const removed: SignatureChange = {
      part: 'export',
      name: 'formatPrice',
      change: 'removed',
      severity: 'breaking',
    };
    const module = {
      kind: 'federation-module' as const,
      reference: { specifier: 'host', name: './ui' },
    };
    const report = assessImpact(
      [change('host:federation-module:./ui', 'federation-module', [removed])],
      () => [
        consumer('cart', [{ line: 2, details: { members: ['Button', 'formatPrice'] } }], module),
        consumer('account', [{ line: 2, details: { members: ['Button'] } }], module),
        consumer('cart', [{ line: 90 }], {
          kind: 'function',
          reference: { specifier: 'host/ui', name: 'formatPrice' },
        }),
      ],
    );
    expect(lines(report)).toEqual([
      'cart:2 breaks-now uses formatPrice, which ./ui no longer exports',
      'cart:90 breaks-now uses formatPrice, which ./ui no longer exports',
    ]);
  });

  it('breaks every use of a removed contract, merging extractors that saw the same line', () => {
    const report = assessImpact(
      [change('cart:component:./Cart#Page', 'component', [], 'removed')],
      () => [
        consumer('host', [{ line: 14 }, { line: 40, details: { props: [] } }]),
        consumer('host', [{ line: 14 }], { producedBy: 'js-modules@1.0.0' }),
      ],
    );
    expect(lines(report)).toEqual([
      'host:14 breaks-now ./Cart#Page was removed',
      'host:40 breaks-now ./Cart#Page was removed',
    ]);

    // Two changes hitting one call site count it once.
    const both = assessImpact(
      [
        change('cart:component:./Cart#Page', 'component', [], 'removed'),
        change('cart:federation-module:./Cart', 'federation-module', [
          { part: 'export', name: 'Page', change: 'removed', severity: 'breaking' },
        ]),
      ],
      (id) =>
        id.includes('federation')
          ? [consumer('host', [{ line: 14, details: { members: ['Page'] } }])]
          : [consumer('host', [{ line: 14 }, { line: 40 }])],
    );
    expect(both.counts).toEqual({
      'breaks-now': 2,
      'breaks-on-upgrade': 0,
      'at-risk': 0,
      'breaks-tests': 0,
    });
  });

  it('marks npm consumers pinned below the provider version as breaks-on-upgrade', () => {
    const report = assessImpact([change('ui:component:Button', 'component', [], 'removed')], () => [
      consumer('legacy', [{ line: 3 }], {
        reference: { specifier: '@acme/ui', name: 'Button' },
        inRange: false,
      }),
      consumer('current', [{ line: 3 }], {
        reference: { specifier: '@acme/ui', name: 'Button' },
        inRange: true,
      }),
    ]);
    expect(report.changes[0]?.consumers.map((c) => [c.repo, c.verdict])).toEqual([
      ['current', 'breaks-now'],
      ['legacy', 'breaks-on-upgrade'],
    ]);
  });

  it('does not look up consumers of safe changes, and is safe when nothing is hit', () => {
    const report = assessImpact(
      [
        change('host:component:./ui#Tooltip', 'component', [], 'added'),
        change('host:component:./ui#Button', 'component', [prop('fullWidth', 'added', 'safe')]),
      ],
      () => {
        throw new Error('safe changes need no consumers');
      },
    );
    expect(report).toMatchObject({
      verdict: 'safe',
      counts: { 'breaks-now': 0, 'breaks-on-upgrade': 0, 'at-risk': 0, 'breaks-tests': 0 },
    });
    expect(report.changes.every((c) => c.consumers.length === 0)).toBe(true);
  });

  it('flags calls it cannot check when parameters change', () => {
    const param: SignatureChange = {
      part: 'param',
      name: 'opts',
      change: 'now-required',
      severity: 'breaking',
    };
    const report = assessImpact([change('lib:function:format', 'function', [param])], () => [
      consumer('app', [{ line: 9 }], {
        kind: 'function',
        producedBy: 'js-modules@1.0.0',
        evidence: 'static-import',
      }),
    ]);
    expect(lines(report)).toEqual(['app:9 at-risk uses format; its param opts now-required']);
  });

  it('reports a changed signature at the references, not at the import beside them', () => {
    const param: SignatureChange = {
      part: 'param',
      name: 'locale',
      change: 'changed',
      field: 'default',
      severity: 'breaking',
    };
    const fn = (usages: Parameters<typeof consumer>[1]) =>
      consumer('app', usages, {
        kind: 'function',
        producedBy: 'js-modules@1.4.0',
        evidence: 'static-import',
      });
    const imported = { line: 1, details: { importStatement: true } };
    const changed = [change('lib:function:format', 'function', [param])];
    expect(lines(assessImpact(changed, () => [fn([imported, { line: 9 }])]))).toEqual([
      'app:9 at-risk uses format; its param locale changed (default)',
    ]);
    // With no reference seen (passed on, say), the import is the only place to report.
    expect(lines(assessImpact(changed, () => [fn([imported])]))).toEqual([
      'app:1 at-risk uses format; its param locale changed (default)',
    ]);
    // A function no longer exported breaks at the import itself.
    const report = assessImpact([change('lib:function:format', 'function', [], 'removed')], () => [
      fn([imported, { line: 9 }]),
    ]);
    expect(lines(report).map((l) => l.split(' ')[0])).toEqual(['app:1', 'app:9']);
  });

  describe('code that does not ship', () => {
    const registry = defaultRegistry();
    const classify = (_repo: string, path: string) => registry.classify(path);
    const inFile = (path: string, line: number, props: string[]): ReverseIndexConsumer => {
      const base = consumer('cart', [{ line, details: { props } }]);
      return { ...base, usages: base.usages.map((u) => ({ ...u, location: { path, line } })) };
    };
    const removed = [
      change('host:component:./ui#Button', 'component', [prop('loading', 'removed', 'breaking')]),
    ];

    it.each([
      ['src/Button.test.tsx', 'test'],
      ['src/Button.stories.tsx', 'story'],
      ['cypress/e2e/cart.cy.ts', 'e2e'],
      ['e2e/cart.spec.ts', 'e2e'],
    ] as const)('reports a break in %s as breaks-tests with scope %s', (path, scope) => {
      const report = assessImpact(removed, () => [inFile(path, 5, ['loading'])], classify);
      const usage = report.changes[0]?.consumers[0]?.usages[0];
      expect(usage).toMatchObject({ verdict: 'breaks-tests', scope });
      // The reason is kept, so the finding still says what broke.
      expect(usage?.reasons).toEqual(['passes prop loading, which was removed']);
      expect(report.verdict).toBe('breaks-tests');
      expect(report.counts).toEqual({
        'breaks-now': 0,
        'breaks-on-upgrade': 0,
        'at-risk': 0,
        'breaks-tests': 1,
      });
    });

    it('ranks a production break above a break in a story of the same consumer', () => {
      const report = assessImpact(
        removed,
        () => [
          inFile('src/Button.stories.tsx', 5, ['loading']),
          inFile('src/Page.jsx', 9, ['loading']),
        ],
        classify,
      );
      const consumers = report.changes[0]?.consumers ?? [];
      const usages = consumers.flatMap((c) => c.usages);
      expect(usages.map((u) => `${u.path}:${u.verdict}`).sort()).toEqual([
        'src/Button.stories.tsx:breaks-tests',
        'src/Page.jsx:breaks-now',
      ]);
      expect(usages.find((u) => u.path === 'src/Page.jsx')).not.toHaveProperty('scope');
      expect(consumers[0]?.verdict).toBe('breaks-now');
      expect(report.verdict).toBe('breaks-now');
    });

    it('ranks an at-risk production use above a test break', () => {
      const at = consumer('cart', [{ line: 3, details: { props: [], spreadsProps: true } }]);
      const report = assessImpact(
        removed,
        () => [at, inFile('src/Button.test.tsx', 5, ['loading'])],
        classify,
      );
      expect(report.verdict).toBe('at-risk');
    });

    it('grades a risky use in a test as breaks-tests too, not at-risk', () => {
      const spread = consumer('cart', [{ line: 3, details: { props: [], spreadsProps: true } }]);
      const inTest = {
        ...spread,
        usages: spread.usages.map((u) => ({
          ...u,
          location: { path: 'src/Button.test.tsx', line: 3 },
        })),
      };
      const report = assessImpact(removed, () => [inTest], classify);
      expect(report.verdict).toBe('breaks-tests');
    });

    it('treats every path as production when no classifier is given', () => {
      const report = assessImpact(removed, () => [inFile('src/Button.test.tsx', 5, ['loading'])]);
      expect(report.verdict).toBe('breaks-now');
    });
  });

  describe('consumers of consumers', () => {
    const removed = change('host:component:./ui#Button', 'component', [
      prop('loading', 'removed', 'breaking'),
    ]);
    const hop = (path: string) => ({
      depth: 2,
      via: ['host:component:./ui#Button', 'cart:component:./App#App'],
      entry: {
        schemaVersion: 1 as const,
        contractId: 'cart:component:./App#App',
        providerRepo: 'cart',
        providerVersion: 1,
        kind: 'component' as const,
        consumers: [
          {
            ...consumer('account', [{ line: 4 }]),
            usages: [{ location: { path, line: 4 } }],
          },
        ],
        builtFromVersions: {},
      },
    });
    const direct = () =>
      assessImpact([removed], () => [
        consumer('cart', [{ line: 9, details: { props: ['loading'] } }]),
      ]);

    it('are at risk, never breaks-now, and count as call sites', () => {
      const report = withTransitiveImpact(
        direct(),
        new Map([[removed.contractId, { hops: [hop('src/Shell.jsx')], truncated: false }]]),
        3,
      );
      const [only] = report.changes[0]?.transitive ?? [];
      expect(only).toMatchObject({ repo: 'account', depth: 2, verdict: 'at-risk' });
      expect(only?.usages[0]?.reasons).toEqual([
        'uses cart:component:./App#App, which is built on host:component:./ui#Button, and that changed',
      ]);
      expect(report.verdict).toBe('breaks-now');
      expect(report.counts).toEqual({
        'breaks-now': 1,
        'breaks-on-upgrade': 0,
        'at-risk': 1,
        'breaks-tests': 0,
      });
      expect(report.transitive).toEqual({ maxDepth: 3, truncated: false });
    });

    it('are breaks-tests with their scope when the use is in a file that does not ship', () => {
      const registry = defaultRegistry();
      const report = withTransitiveImpact(
        direct(),
        new Map([[removed.contractId, { hops: [hop('src/Shell.stories.jsx')], truncated: true }]]),
        3,
        (_repo, p) => registry.classify(p),
      );
      expect(report.changes[0]?.transitive?.[0]?.usages[0]).toMatchObject({
        verdict: 'breaks-tests',
        scope: 'story',
      });
      expect(report.counts['breaks-tests']).toBe(1);
      expect(report.transitive?.truncated).toBe(true);
    });

    it('can make a change that hits nobody directly no worse than safe, and an empty walk adds nothing', () => {
      const none = assessImpact([removed], () => []);
      const report = withTransitiveImpact(none, new Map(), 3);
      expect(report.verdict).toBe('safe');
      expect(report.changes[0]?.transitive).toEqual([]);
    });
  });
});
