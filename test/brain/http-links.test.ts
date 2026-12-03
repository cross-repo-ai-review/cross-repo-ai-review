import { describe, expect, it } from 'vitest';
import { linkRepos, type LinkInput } from '../../src/brain/linker.js';
import { methodsMatch, parseUrl, pathsMatch } from '../../src/brain/http-match.js';
import { contractId } from '../../src/extractors/contracts/ids.js';
import type {
  StoredConsumedContract,
  StoredExposedContract,
} from '../../src/extractors/core/pipeline-types.js';

function route(
  repoId: string,
  method: string,
  path: string,
  servers?: string[],
  kind: 'http-endpoint' | 'api-operation' = 'http-endpoint',
): StoredExposedContract {
  const name = `${method} ${path}`;
  return {
    contractId: contractId({ repoId, packagePath: '.', kind, name }),
    kind,
    name,
    location: { path: 'src/routes.js', line: 1 },
    signature: { method, path, ...(servers === undefined ? {} : { servers }) },
    confidence: 'high',
    signatureHash: 'sha256:test',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  };
}

const call = (method: string, specifier: string): StoredConsumedContract => ({
  kind: 'http-endpoint',
  reference: { specifier, name: method },
  usages: [{ location: { path: 'src/api.js', line: 2 } }],
  confidence: 'high',
  evidence: 'http-call',
  packagePath: '.',
  producedBy: 'test@1.0.0',
});

const web = (...consumes: StoredConsumedContract[]): LinkInput => ({
  repoId: 'web',
  exposes: [],
  consumes,
});
const provider = (repoId: string, ...exposes: StoredExposedContract[]): LinkInput => ({
  repoId,
  exposes,
  consumes: [],
});
const linksOf = (inputs: LinkInput[]) =>
  linkRepos(inputs)
    .repos.find((r) => r.repoId === 'web')
    ?.consumes.map((c) => [c.link, c.providerRepo, c.target]);

describe('HTTP links', () => {
  it('links an unknown-base call to the route with the same method and path', () => {
    const catalog = provider('catalog', route('catalog', 'GET', '/products/{id}'));
    const result = linksOf([web(call('GET', '{env:CATALOG_URL}/products/{productId}')), catalog]);
    expect(result).toEqual([['linked', 'catalog', 'catalog:http-endpoint:GET /products/{id}']]);
  });

  it('links a call whose base the extractor could not read (`{?}`), and still drops a real query', () => {
    expect(parseUrl('{?}/auth/verify')).toEqual({ path: '/auth/verify' });
    expect(parseUrl('{?}/users/{id}?full=1#top')).toEqual({ path: '/users/{id}' });
    expect(parseUrl('https://a.example/x?y={?}')).toEqual({ host: 'a.example', path: '/x' });
    const catalog = provider('catalog', route('catalog', 'GET', '/products/{id}'));
    expect(linksOf([web(call('GET', '{?}/products/{id}')), catalog])).toEqual([
      ['linked', 'catalog', 'catalog:http-endpoint:GET /products/{id}'],
    ]);
  });

  it('does not link another method, and leaves the call external', () => {
    const catalog = provider('catalog', route('catalog', 'GET', '/products'));
    expect(linksOf([web(call('POST', '/products')), catalog])?.[0]?.[0]).toBe('external');
  });

  it('lets an ALL route and an ANY call match', () => {
    const catalog = provider('catalog', route('catalog', 'ALL', '/reindex'));
    expect(linksOf([web(call('DELETE', '/reindex')), catalog])?.[0]?.[0]).toBe('linked');
    const posts = provider('posts', route('posts', 'PUT', '/p'));
    expect(linksOf([web(call('ANY', '/p')), posts])?.[0]?.[0]).toBe('linked');
  });

  it('matches a spec operation under the base path of its server', () => {
    const orders = provider(
      'orders',
      route('orders', 'POST', '/orders', ['https://orders.example.com/api'], 'api-operation'),
    );
    expect(
      linksOf([web(call('POST', 'https://orders.example.com/api/orders')), orders])?.[0]?.[0],
    ).toBe('linked');
    expect(linksOf([web(call('POST', '{env:ORDERS}/api/orders')), orders])?.[0]?.[0]).toBe(
      'linked',
    );
  });

  it('never links an absolute URL to a route whose host is unknown', () => {
    const catalog = provider('catalog', route('catalog', 'GET', '/v1/charges'));
    expect(
      linksOf([web(call('GET', 'https://api.stripe.com/v1/charges')), catalog])?.[0]?.[0],
    ).toBe('external');
  });

  it('says missing when the host names a tracked spec that no longer has the route', () => {
    const orders = provider(
      'orders',
      route('orders', 'GET', '/orders', ['https://orders.example.com'], 'api-operation'),
    );
    expect(linksOf([web(call('GET', 'https://orders.example.com/orders/{id}')), orders])).toEqual([
      ['missing', 'orders', undefined],
    ]);
  });

  it('reports several providers and takes the first by repo id', () => {
    const inputs = [
      web(call('GET', '/health')),
      provider('b-svc', route('b-svc', 'GET', '/health')),
      provider('a-svc', route('a-svc', 'GET', '/health')),
    ];
    const result = linkRepos(inputs);
    expect(result.repos.find((r) => r.repoId === 'web')?.consumes[0]?.providerRepo).toBe('a-svc');
    expect(result.problems.map((p) => p.message)).toEqual([
      '/health is provided by several tracked repos (a-svc, b-svc); linked to a-svc',
    ]);
  });

  it('does not link a repo to its own routes', () => {
    const self: LinkInput = {
      repoId: 'web',
      exposes: [route('web', 'GET', '/ping')],
      consumes: [call('GET', '/ping')],
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });

  it('is the same in any input order', () => {
    const inputs = [
      web(call('GET', '/health')),
      provider('b-svc', route('b-svc', 'GET', '/health')),
      provider('a-svc', route('a-svc', 'GET', '/health')),
    ];
    expect(linkRepos([...inputs].reverse())).toEqual(linkRepos(inputs));
  });
});

describe('HTTP links by identity', () => {
  const identity = (urls: string[], envVars: string[] = []) => ({ urls, envVars, databases: [] });
  const service = (
    repoId: string,
    who: ReturnType<typeof identity>,
    ...exposes: StoredExposedContract[]
  ): LinkInput => ({ repoId, exposes, consumes: [], identity: who });
  const envVar = (name: string, value: string): StoredExposedContract => ({
    ...route('web', 'GET', '/unused'),
    kind: 'env-var',
    name,
    contractId: contractId({ repoId: 'web', packagePath: '.', kind: 'env-var', name }),
    signature: { definitions: [{ source: 'dotenv', file: '.env', line: 1, value }] },
  });
  const webWith = (
    exposes: StoredExposedContract[],
    ...consumes: StoredConsumedContract[]
  ): LinkInput => ({
    repoId: 'web',
    exposes,
    consumes,
  });
  const resultOf = (inputs: LinkInput[]) => {
    const link = linkRepos(inputs).repos.find((r) => r.repoId === 'web')?.consumes[0];
    return [link?.link, link?.providerRepo];
  };

  it('links a call to the repo whose identity lists its base variable, code routes included', () => {
    const catalog = service(
      'catalog',
      identity([], ['CATALOG_BASE_URL']),
      route('catalog', 'GET', '/products/{id}'),
    );
    const decoy = provider('a-decoy', route('a-decoy', 'GET', '/products/{id}'));
    expect(
      resultOf([web(call('GET', '{env:CATALOG_BASE_URL}/products/{id}')), decoy, catalog]),
    ).toEqual(['linked', 'catalog']);
  });

  it('says missing when the variable names a repo that has no such route', () => {
    const catalog = service(
      'catalog',
      identity([], ['CATALOG_BASE_URL']),
      route('catalog', 'GET', '/products'),
    );
    const decoy = provider('decoy', route('decoy', 'GET', '/orders'));
    expect(resultOf([web(call('GET', '{env:CATALOG_BASE_URL}/orders')), decoy, catalog])).toEqual([
      'missing',
      'catalog',
    ]);
  });

  it('reads the host from the value this repo gives the variable', () => {
    const catalog = service(
      'catalog',
      identity(['http://catalog:4002']),
      route('catalog', 'POST', '/products'),
    );
    const other = service(
      'other',
      identity(['http://other:4003']),
      route('other', 'POST', '/products'),
    );
    const web1 = webWith(
      [envVar('CATALOG_URL', 'http://catalog:4002')],
      call('POST', '{env:CATALOG_URL}/products'),
    );
    expect(resultOf([web1, other, catalog])).toEqual(['linked', 'catalog']);
    // A host:port value works too.
    const web2 = webWith(
      [envVar('CATALOG_URL', 'catalog:4002')],
      call('POST', '{env:CATALOG_URL}/products'),
    );
    expect(resultOf([web2, other, catalog])).toEqual(['linked', 'catalog']);
  });

  it('links an absolute URL whose host a repo declares, which a code route alone never would', () => {
    const catalog = service(
      'catalog',
      identity(['https://catalog.internal.example.com']),
      route('catalog', 'GET', '/v1/items'),
    );
    expect(
      resultOf([web(call('GET', 'https://catalog.internal.example.com/v1/items')), catalog]),
    ).toEqual(['linked', 'catalog']);
    expect(resultOf([web(call('GET', 'https://api.stripe.com/v1/items')), catalog])).toEqual([
      'external',
      undefined,
    ]);
  });

  it('matches a declared host without a port against one with a port, not another host', () => {
    const catalog = service('catalog', identity(['http://catalog']), route('catalog', 'GET', '/x'));
    expect(resultOf([web(call('GET', 'http://catalog:4002/x')), catalog])[0]).toBe('linked');
    expect(resultOf([web(call('GET', 'http://catalogue:4002/x')), catalog])[0]).toBe('external');
  });

  it('lets the variable name win over the host its value gives', () => {
    const a = service('a-svc', identity([], ['SVC_URL']), route('a-svc', 'GET', '/ping'));
    const b = service('b-svc', identity(['http://b:1']), route('b-svc', 'GET', '/ping'));
    const web1 = webWith([envVar('SVC_URL', 'http://b:1')], call('GET', '{env:SVC_URL}/ping'));
    expect(resultOf([web1, b, a])).toEqual(['linked', 'a-svc']);
  });

  it('falls back to the earlier rules when nothing declares the call', () => {
    const catalog = service(
      'catalog',
      identity(['http://catalog:4002']),
      route('catalog', 'GET', '/health'),
    );
    expect(resultOf([web(call('GET', '{env:UNKNOWN}/health')), catalog])).toEqual([
      'linked',
      'catalog',
    ]);
  });

  it('never links a repo to itself through its own identity', () => {
    const self: LinkInput = {
      repoId: 'web',
      exposes: [route('web', 'GET', '/ping')],
      consumes: [call('GET', '{env:WEB_URL}/ping')],
      identity: identity([], ['WEB_URL']),
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });
});

describe('env-var uses', () => {
  it('are not looked up as packages, even when a tracked package is called env', () => {
    const envPackage: StoredExposedContract = {
      ...route('env-lib', 'GET', '/x'),
      kind: 'package',
      name: 'env',
      exposedVia: 'npm:env',
      contractId: contractId({ repoId: 'env-lib', packagePath: '.', kind: 'package', name: 'env' }),
    };
    const read: StoredConsumedContract = {
      kind: 'env-var',
      reference: { specifier: 'env', name: 'CATALOG_URL' },
      usages: [{ location: { path: 'src/a.js', line: 1 } }],
      confidence: 'high',
      evidence: 'env-read',
      packagePath: '.',
      producedBy: 'test@1.0.0',
    };
    const result = linkRepos([
      web(read),
      { repoId: 'env-lib', exposes: [envPackage], consumes: [] },
    ]);
    expect(result.repos.find((r) => r.repoId === 'web')?.consumes[0]?.link).toBe('external');
  });
});

describe('database uses', () => {
  const dbUse = (kind: 'db-table' | 'db-column', name: string): StoredConsumedContract => ({
    kind,
    reference: { specifier: 'db', name },
    usages: [{ location: { path: 'src/a.js', line: 1 } }],
    confidence: 'high',
    evidence: 'sql-string',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const table = (repoId: string, name: string, columns: string[] = []): StoredExposedContract[] => [
    {
      ...route(repoId, 'GET', '/x'),
      kind: 'db-table',
      name,
      signature: { primaryKey: [] },
      contractId: contractId({ repoId, packagePath: '.', kind: 'db-table', name }),
    },
    ...columns.map((column) => ({
      ...route(repoId, 'GET', '/x'),
      kind: 'db-column' as const,
      name: `${name}.${column}`,
      signature: { table: name, type: 'text' },
      contractId: contractId({
        repoId,
        packagePath: '.',
        kind: 'db-column',
        name: `${name}.${column}`,
      }),
    })),
  ];
  const owner = (
    repoId: string,
    databases: string[],
    exposes: StoredExposedContract[],
  ): LinkInput => ({
    repoId,
    exposes,
    consumes: [],
    identity: { urls: [], envVars: [], databases },
  });
  const envVar = (name: string, value: string): StoredExposedContract => ({
    ...route('web', 'GET', '/unused'),
    kind: 'env-var',
    name,
    contractId: contractId({ repoId: 'web', packagePath: '.', kind: 'env-var', name }),
    signature: { definitions: [{ source: 'dotenv', file: '.env', line: 1, value }] },
  });
  const result = (inputs: LinkInput[]) =>
    linkRepos(inputs)
      .repos.find((r) => r.repoId === 'web')
      ?.consumes.map((c) => [c.link, c.providerRepo, c.target?.split(':').slice(-1)[0]]);

  it('links a table and a column to the only repo that defines them', () => {
    const users = owner('accounts', [], table('accounts', 'users', ['email']));
    expect(
      result([
        web(
          dbUse('db-table', 'users'),
          dbUse('db-column', 'users.email'),
          dbUse('db-column', 'users.gone'),
        ),
        users,
      ]),
    ).toEqual([
      ['linked', 'accounts', 'users'],
      ['linked', 'accounts', 'users.email'],
      ['missing', 'accounts', undefined],
    ]);
  });

  it('leaves a table nobody defines external', () => {
    expect(
      result([web(dbUse('db-table', 'users')), owner('accounts', [], table('accounts', 'other'))]),
    ).toEqual([['external', undefined, undefined]]);
  });

  it('reports a table defined by several repos, once, and links the first by repo id', () => {
    const inputs = [
      web(dbUse('db-table', 'users'), dbUse('db-table', 'orders')),
      owner('b-svc', [], [...table('b-svc', 'users'), ...table('b-svc', 'orders')]),
      owner('a-svc', [], [...table('a-svc', 'users'), ...table('a-svc', 'orders')]),
    ];
    const linked = linkRepos(inputs);
    expect(
      linked.repos.find((r) => r.repoId === 'web')?.consumes.map((c) => c.providerRepo),
    ).toEqual(['a-svc', 'a-svc']);
    expect(linked.problems.map((p) => p.message)).toEqual([
      'users is provided by several tracked repos (a-svc, b-svc); linked to a-svc',
      'orders is provided by several tracked repos (a-svc, b-svc); linked to a-svc',
    ]);
  });

  it('uses the database name in a connection URL to pick between repos, and to say missing', () => {
    const web1 = (...uses: StoredConsumedContract[]): LinkInput => ({
      repoId: 'web',
      exposes: [envVar('DATABASE_URL', 'postgres://db.internal:5432/shop')],
      consumes: uses,
    });
    const shop = owner('b-shop', ['shop'], table('b-shop', 'users', ['email']));
    const crm = owner('a-crm', ['crm'], table('a-crm', 'users', ['email', 'phone']));
    expect(result([web1(dbUse('db-column', 'users.email')), crm, shop])).toEqual([
      ['linked', 'b-shop', 'users.email'],
    ]);
    // A column the owning database no longer has is missing, even if another database has it.
    expect(result([web1(dbUse('db-column', 'users.phone')), crm, shop])).toEqual([
      ['missing', 'b-shop', undefined],
    ]);
    // A table the owning database does not have is missing, not borrowed from another database.
    expect(
      result([
        web1(dbUse('db-table', 'invoices')),
        crm,
        owner('b-shop', ['shop'], table('b-shop', 'users')),
        owner('c', [], table('c', 'invoices')),
      ]),
    ).toEqual([['missing', 'b-shop', undefined]]);
  });

  it('does not link a table the repo defines itself to another repo that defines the same name', () => {
    const self: LinkInput = {
      repoId: 'web',
      exposes: table('web', 'processed_events', ['event_id']),
      consumes: [
        dbUse('db-table', 'processed_events'),
        dbUse('db-column', 'processed_events.event_id'),
      ],
    };
    const other = owner('accounts', [], table('accounts', 'processed_events', ['event_id']));
    expect(result([self, other])).toEqual([
      ['external', undefined, undefined],
      ['external', undefined, undefined],
    ]);
  });

  it('never links a repo to its own tables, and not through a package called db', () => {
    const dbPackage: StoredExposedContract = {
      ...route('db-lib', 'GET', '/x'),
      kind: 'package',
      name: 'db',
      exposedVia: 'npm:db',
      contractId: contractId({ repoId: 'db-lib', packagePath: '.', kind: 'package', name: 'db' }),
    };
    const self: LinkInput = {
      repoId: 'web',
      exposes: table('web', 'users'),
      consumes: [dbUse('db-table', 'users')],
    };
    expect(
      linkRepos([self, { repoId: 'db-lib', exposes: [dbPackage], consumes: [] }]).repos.find(
        (r) => r.repoId === 'web',
      )?.consumes[0]?.link,
    ).toBe('external');
  });
});

describe('Python package links', () => {
  const pkg = (repoId: string, name: string, version: string): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'package',
    name,
    signature: { version },
    exposedVia: `pypi:${name}`,
    contractId: contractId({ repoId, packagePath: '.', kind: 'package', name }),
  });
  const dep = (name: string, range: string): StoredConsumedContract => ({
    kind: 'package',
    reference: { specifier: `pypi:${name}`, name: '*' },
    usages: [
      { location: { path: 'pyproject.toml', line: 1 }, details: { group: 'dependencies', range } },
    ],
    confidence: 'high',
    evidence: 'manifest',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const linkOf = (consumer: StoredConsumedContract, ...providers: LinkInput[]) => {
    const c = linkRepos([web(consumer), ...providers]).repos.find((r) => r.repoId === 'web')
      ?.consumes[0];
    return [c?.link, c?.providerRepo, c?.inRange];
  };

  it('links a dependency to the tracked repo that publishes it, and judges its range with PEP 440', () => {
    const lib = {
      repoId: 'core-lib',
      exposes: [pkg('core-lib', 'acme-core', '2.1.0')],
      consumes: [],
    };
    expect(linkOf(dep('acme-core', '>=2,<3'), lib)).toEqual(['linked', 'core-lib', true]);
    expect(linkOf(dep('acme-core', '~=1.9'), lib)).toEqual(['linked', 'core-lib', false]);
    expect(linkOf(dep('acme-core', '^2.0'), lib)).toEqual(['linked', 'core-lib', true]);
  });

  it('keeps Python and npm names apart, and leaves a third-party package external', () => {
    const npm = {
      repoId: 'js-lib',
      exposes: [{ ...pkg('js-lib', 'acme-core', '1.0.0'), exposedVia: 'npm:acme-core' }],
      consumes: [],
    };
    expect(linkOf(dep('acme-core', '>=1'), npm)[0]).toBe('external');
    expect(linkOf(dep('requests', '>=2'))[0]).toBe('external');
  });
});

describe('Python module links', () => {
  const offer = (
    repoId: string,
    module: string,
    name: string,
    packagePath = '.',
  ): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'function',
    name,
    signature: { params: [] },
    exposedVia: `python:${module}`,
    packagePath,
    contractId: contractId({ repoId, packagePath, kind: 'function', name }),
  });
  const imp = (module: string, name: string): StoredConsumedContract => ({
    kind: 'value',
    reference: { specifier: module, name },
    usages: [{ location: { path: 'a.py', line: 1 } }],
    confidence: 'high',
    evidence: 'python-import',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const lib = (...exposes: StoredExposedContract[]): LinkInput => ({
    repoId: 'acme-lib',
    exposes,
    consumes: [],
  });
  const resultOf = (use: StoredConsumedContract, ...providers: LinkInput[]) => {
    const c = linkRepos([web(use), ...providers]).repos.find((r) => r.repoId === 'web')
      ?.consumes[0];
    return [c?.link, c?.providerRepo, c?.target === undefined ? undefined : 'target'];
  };

  it('links an import to the repo that offers the name through that module', () => {
    expect(
      resultOf(imp('acme.utils', 'parse'), lib(offer('acme-lib', 'acme.utils', 'parse'))),
    ).toEqual(['linked', 'acme-lib', 'target']);
  });

  it("says missing when the module is the repo's but no longer offers the name", () => {
    expect(
      resultOf(imp('acme.utils', 'gone'), lib(offer('acme-lib', 'acme.utils', 'parse'))),
    ).toEqual(['missing', 'acme-lib', undefined]);
  });

  it('knows the repo, without a target, for a submodule imported by name', () => {
    const inputs = lib(
      offer('acme-lib', 'acme.utils', 'parse'),
      offer('acme-lib', 'acme', 'other'),
    );
    expect(resultOf(imp('acme', 'utils'), inputs)).toEqual(['linked', 'acme-lib', undefined]);
  });

  it('leaves a module nobody tracked external, and never links a package to itself', () => {
    expect(resultOf(imp('requests', 'get'), lib(offer('acme-lib', 'acme.utils', 'parse')))).toEqual(
      ['external', undefined, undefined],
    );
    const self: LinkInput = {
      repoId: 'web',
      exposes: [offer('web', 'acme.utils', 'parse')],
      consumes: [imp('acme.utils', 'parse')],
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });
});

describe('Python imports judged by the distribution the consumer declares', () => {
  const offer = (repoId: string, module: string, name: string): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'function',
    name,
    signature: { params: [] },
    exposedVia: `python:${module}`,
    contractId: contractId({ repoId, packagePath: '.', kind: 'function', name }),
  });
  const dist = (repoId: string, name: string, version: string): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'package',
    name,
    signature: { version },
    exposedVia: `pypi:${name}`,
    contractId: contractId({ repoId, packagePath: '.', kind: 'package', name }),
  });
  const imp: StoredConsumedContract = {
    kind: 'value',
    reference: { specifier: 'acme_utils', name: 'parse' },
    usages: [{ location: { path: 'a.py', line: 1 } }],
    confidence: 'high',
    evidence: 'python-import',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  };
  const dep = (name: string, range: string): StoredConsumedContract => ({
    kind: 'package',
    reference: { specifier: `pypi:${name}`, name: '*' },
    usages: [
      { location: { path: 'pyproject.toml', line: 1 }, details: { group: 'dependencies', range } },
    ],
    confidence: 'high',
    evidence: 'manifest',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const lib = (repoId: string, distribution: string, version: string): LinkInput => ({
    repoId,
    exposes: [offer(repoId, 'acme_utils', 'parse'), dist(repoId, distribution, version)],
    consumes: [],
  });
  const importOf = (...inputs: LinkInput[]) => {
    const found = linkRepos(inputs)
      .repos.find((r) => r.repoId === 'web')
      ?.consumes.find((c) => c.evidence === 'python-import');
    return [found?.link, found?.providerRepo, found?.inRange, found?.range];
  };

  it('says whether the version of the module is in the range of the distribution that offers it', () => {
    expect(
      importOf(web(imp, dep('acme-utils', '>=2,<3')), lib('utils-lib', 'acme-utils', '2.4.0')),
    ).toEqual(['linked', 'utils-lib', true, '>=2,<3']);
    expect(
      importOf(web(imp, dep('acme-utils', '~=1.4')), lib('utils-lib', 'acme-utils', '2.4.0')),
    ).toEqual(['linked', 'utils-lib', false, '~=1.4']);
    // No dependency declared: the link stands, the range cannot be judged.
    expect(importOf(web(imp), lib('utils-lib', 'acme-utils', '2.4.0'))).toEqual([
      'linked',
      'utils-lib',
      undefined,
      undefined,
    ]);
  });

  it('picks, of two repos offering the same module, the one whose distribution is declared', () => {
    expect(
      importOf(
        web(imp, dep('zeta-utils', '>=1')),
        lib('alpha', 'acme-utils', '1.0.0'),
        lib('zeta', 'zeta-utils', '1.2.0'),
      ),
    ).toEqual(['linked', 'zeta', true, '>=1']);
    expect(
      importOf(
        web(imp),
        lib('alpha', 'acme-utils', '1.0.0'),
        lib('zeta', 'zeta-utils', '1.2.0'),
      )[1],
    ).toBe('alpha');
  });
});

describe('event links', () => {
  const sends = (
    repoId: string,
    family: string,
    name: string,
    packagePath = '.',
  ): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'event',
    name: `${family}:${name}`,
    signature: { family },
    exposedVia: `event:${family}`,
    packagePath,
    contractId: contractId({ repoId, packagePath, kind: 'event', name: `${family}:${name}` }),
  });
  const listens = (family: string, name: string): StoredConsumedContract => ({
    kind: 'event',
    reference: { specifier: family, name },
    usages: [{ location: { path: 'a.ts', line: 1 } }],
    confidence: 'high',
    evidence: 'event-subscription',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const result = (use: StoredConsumedContract, ...providers: LinkInput[]) => {
    const c = linkRepos([web(use), ...providers]).repos.find((r) => r.repoId === 'web')
      ?.consumes[0];
    return [c?.link, c?.providerRepo, c?.target === undefined ? undefined : 'target'];
  };
  const orders: LinkInput = {
    repoId: 'orders-svc',
    exposes: [sends('orders-svc', 'kafka', 'orders.created')],
    consumes: [],
  };

  it('links a subscriber to the repo that sends the same name over the same kind of broker', () => {
    expect(result(listens('kafka', 'orders.created'), orders)).toEqual([
      'linked',
      'orders-svc',
      'target',
    ]);
  });

  it('does not link a queue to a topic of the same name on another broker, and leaves unsent names external', () => {
    expect(result(listens('sqs', 'orders.created'), orders)[0]).toBe('external');
    expect(result(listens('kafka', 'nobody.sends'), orders)[0]).toBe('external');
  });

  it('reports several senders of one name once and links the first by repo id', () => {
    const other: LinkInput = {
      repoId: 'a-svc',
      exposes: [sends('a-svc', 'kafka', 'orders.created')],
      consumes: [],
    };
    const linked = linkRepos([web(listens('kafka', 'orders.created')), orders, other]);
    expect(linked.repos.find((r) => r.repoId === 'web')?.consumes[0]?.providerRepo).toBe('a-svc');
    expect(linked.problems.map((p) => p.message)).toEqual([
      'kafka:orders.created is provided by several tracked repos (a-svc, orders-svc); linked to a-svc',
    ]);
  });

  it('never links a repo to its own events', () => {
    const self: LinkInput = {
      repoId: 'web',
      exposes: [sends('web', 'kafka', 'x')],
      consumes: [listens('kafka', 'x')],
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });
});

describe('GraphQL links', () => {
  const type = (repoId: string, name: string): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'type',
    name,
    signature: { kind: 'object', fields: [] },
    exposedVia: 'graphql',
    contractId: contractId({ repoId, packagePath: '.', kind: 'type', name }),
  });
  const useOf = (name: string): StoredConsumedContract => ({
    kind: 'type',
    reference: { specifier: 'graphql', name },
    usages: [{ location: { path: 'a.ts', line: 1 }, details: { fieldsRead: ['user'] } }],
    confidence: 'high',
    evidence: 'graphql-operation',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const api: LinkInput = {
    repoId: 'api',
    exposes: [type('api', 'Query'), type('api', 'NewUser')],
    consumes: [],
  };
  const result = (use: StoredConsumedContract, ...providers: LinkInput[]) => {
    const c = linkRepos([web(use), ...providers]).repos.find((r) => r.repoId === 'web')
      ?.consumes[0];
    return [c?.link, c?.providerRepo, c?.target === undefined ? undefined : 'target'];
  };

  it('links a use of a root or input type to the tracked schema that defines it', () => {
    expect(result(useOf('Query'), api)).toEqual(['linked', 'api', 'target']);
    expect(result(useOf('NewUser'), api)).toEqual(['linked', 'api', 'target']);
  });

  it('leaves a type no tracked schema defines external, as for a third party API', () => {
    expect(result(useOf('Repository'), api)[0]).toBe('external');
  });

  it('reports several schemas that define one type, and never links a repo to its own schema', () => {
    const other: LinkInput = { repoId: 'a-api', exposes: [type('a-api', 'Query')], consumes: [] };
    const linked = linkRepos([web(useOf('Query')), api, other]);
    expect(linked.repos.find((r) => r.repoId === 'web')?.consumes[0]?.providerRepo).toBe('a-api');
    expect(linked.problems.map((p) => p.message)).toEqual([
      'GraphQL type Query is provided by several tracked repos (a-api, api); linked to a-api',
    ]);
    const self: LinkInput = {
      repoId: 'web',
      exposes: [type('web', 'Query')],
      consumes: [useOf('Query')],
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });
});

describe('tRPC links', () => {
  const proc = (repoId: string, name: string): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'api-operation',
    name,
    signature: { type: 'query' },
    exposedVia: 'trpc',
    contractId: contractId({ repoId, packagePath: '.', kind: 'api-operation', name }),
  });
  const call = (name: string): StoredConsumedContract => ({
    kind: 'api-operation',
    reference: { specifier: 'trpc', name },
    usages: [{ location: { path: 'a.tsx', line: 1 } }],
    confidence: 'high',
    evidence: 'trpc-call',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const server: LinkInput = {
    repoId: 'server',
    exposes: [proc('server', 'user.get')],
    consumes: [],
  };
  const result = (use: StoredConsumedContract, ...providers: LinkInput[]) => {
    const c = linkRepos([web(use), ...providers]).repos.find((r) => r.repoId === 'web')
      ?.consumes[0];
    return [c?.link, c?.providerRepo, c?.target === undefined ? undefined : 'target'];
  };

  it('links a client call to the tracked router that offers the procedure, by its full path', () => {
    expect(result(call('user.get'), server)).toEqual(['linked', 'server', 'target']);
    expect(result(call('user.delete'), server)[0]).toBe('external');
  });

  it('is not confused with an OpenAPI operation of the same name, and never links a repo to itself', () => {
    const openapi: LinkInput = {
      repoId: 'spec',
      exposes: [{ ...proc('spec', 'user.get'), exposedVia: 'openapi:openapi.yaml' }],
      consumes: [],
    };
    expect(result(call('user.get'), openapi)[0]).toBe('external');
    const self: LinkInput = {
      repoId: 'web',
      exposes: [proc('web', 'user.get')],
      consumes: [call('user.get')],
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });
});

describe('browser state links', () => {
  const written = (repoId: string, family: string, name: string): StoredExposedContract => ({
    ...route(repoId, 'GET', '/x'),
    kind: 'browser-state',
    name: `${family}:${name}`,
    signature: { family },
    exposedVia: `browser:${family}`,
    contractId: contractId({
      repoId,
      packagePath: '.',
      kind: 'browser-state',
      name: `${family}:${name}`,
    }),
  });
  const reads = (family: string, name: string): StoredConsumedContract => ({
    kind: 'browser-state',
    reference: { specifier: family, name },
    usages: [{ location: { path: 'a.ts', line: 1 } }],
    confidence: 'high',
    evidence: 'browser-state-use',
    packagePath: '.',
    producedBy: 'test@1.0.0',
  });
  const shell: LinkInput = {
    repoId: 'shell',
    exposes: [written('shell', 'window', 'appConfig')],
    consumes: [],
  };
  const result = (use: StoredConsumedContract, ...providers: LinkInput[]) => {
    const c = linkRepos([web(use), ...providers]).repos.find((r) => r.repoId === 'web')
      ?.consumes[0];
    return [c?.link, c?.providerRepo, c?.target === undefined ? undefined : 'target'];
  };

  it('links a read to the repo that writes the same name in the same family', () => {
    expect(result(reads('window', 'appConfig'), shell)).toEqual(['linked', 'shell', 'target']);
    expect(result(reads('localStorage', 'appConfig'), shell)[0]).toBe('external');
    expect(result(reads('window', 'unknown'), shell)[0]).toBe('external');
  });

  it('reports several writers, and never links a repo to itself', () => {
    const other: LinkInput = {
      repoId: 'a-host',
      exposes: [written('a-host', 'window', 'appConfig')],
      consumes: [],
    };
    const linked = linkRepos([web(reads('window', 'appConfig')), shell, other]);
    expect(linked.repos.find((r) => r.repoId === 'web')?.consumes[0]?.providerRepo).toBe('a-host');
    expect(linked.problems).toHaveLength(1);
    const self: LinkInput = {
      repoId: 'web',
      exposes: [written('web', 'window', 'appConfig')],
      consumes: [reads('window', 'appConfig')],
    };
    expect(linkRepos([self]).repos[0]?.consumes[0]?.link).toBe('external');
  });
});

describe('http-match', () => {
  it('splits host and path, and ignores the query', () => {
    expect(parseUrl('HTTPS://Api.Example.com:8080/v1//x/?a=1')).toEqual({
      host: 'api.example.com:8080',
      path: '/v1/x',
    });
    expect(parseUrl('{env:BASE}/v1/x')).toEqual({ path: '/v1/x' });
    expect(parseUrl('https://{host}/v1')).toEqual({ path: '/v1' });
    expect(parseUrl('{env:BASE}')).toEqual({ path: '/' });
  });

  it('matches parameters on either side and mixed segments', () => {
    expect(pathsMatch('/a/{id}', '/a/42')).toBe(true);
    expect(pathsMatch('/a/user-{id}', '/a/user-{n}')).toBe(true);
    expect(pathsMatch('/a/user-{id}', '/a/team-{n}')).toBe(false);
    expect(pathsMatch('/a', '/a/b')).toBe(false);
    expect(methodsMatch('GET', 'GET')).toBe(true);
    expect(methodsMatch('GET', 'POST')).toBe(false);
  });
});
