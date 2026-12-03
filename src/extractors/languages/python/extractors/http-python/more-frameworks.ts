import type { Confidence, ExposedContract } from '../../../../contracts/contract.js';
import {
  dottedName,
  isPyNode,
  nodesOfType,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { keyword, positional, stringOf } from '../../call-args.js';
import { statusOf } from './statuses.js';
import { collectImports, qualified, type PyImport } from '../../imports.js';
import { moduleFile } from './module-file.js';
import { readHandlerFields, type HandlerFields } from './handler-fields.js';
import { toTemplate } from './path-template.js';

/**
 * Routes of Starlette, Litestar, aiohttp and Sanic, read into one graph of owners (apps and
 * routers), the routes each has and the owners each mounts with a prefix, then walked from the
 * apps nothing mounts, as FastAPI and Flask are in `analyse.ts`. Routes only: the statuses,
 * headers and fields of a handler are not read for these frameworks.
 *
 * - Starlette: `Starlette(routes=[…])` and `Router(routes=[…])` with `Route`, `Mount(path,
 *   routes=[…])` and `Mount(path, app=…)`, a module-level `routes = […]`, `add_route` and `mount`.
 * - Litestar: `@get`, `@post`, … and `@route(http_method=…)` handlers, `Controller` classes with a
 *   `path`, `Router(path=…, route_handlers=[…])` and `Litestar(route_handlers=[…])`.
 * - aiohttp: `web.Application()`, `app.router.add_get(…)`, `add_route`, `add_view`,
 *   `app.add_routes([web.get(…), …])`, a `web.RouteTableDef()` with its decorators, `add_subapp`.
 * - Sanic: `Sanic(…)` and `Blueprint(…, url_prefix=…)` with `@app.get`, `@bp.route(methods=…)`,
 *   `add_route(handler, path)`, `app.blueprint(bp)` and `Blueprint.group(…, url_prefix=…)`.
 * Class-based endpoints (`HTTPEndpoint`, aiohttp `web.View`, Sanic `HTTPMethodView`) have the
 * methods their class defines.
 */
export type MoreFramework = 'starlette' | 'litestar' | 'aiohttp' | 'sanic';

const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];

interface Owner {
  kind: 'app' | 'router';
  framework: MoreFramework;
  prefix: string;
}
interface Route {
  owner: string;
  method: string;
  path: string;
  line: number;
  /** What the route's handler reads and sends, when the handler is known (`handler-fields.ts`). */
  read?: () => HandlerFields;
}
/** Where a handler's request is: a parameter by position, the one named `request`, or `self.request`. */
type RequestAt = { param: number } | { named: string } | 'self.request';
type Child =
  { file: string; name: string } | { from: string; module: string; level: number; name: string };
interface Mount {
  owner: string;
  child: Child;
  prefix: string;
  /** Sanic's `app.blueprint(bp, url_prefix=…)` replaces the blueprint's own prefix. */
  replaces: boolean;
}

export class MoreFrameworks {
  private readonly owners = new Map<string, Owner>();
  private readonly routes: Route[] = [];
  private readonly mounts: Mount[] = [];

  read(tree: PyNode, file: string): void {
    const imports = collectImports(tree);
    const roots = new Set([...imports.values()].map((i) => i.module.split('.')[0]));
    const has = (m: string) => roots.has(m);
    if (!has('starlette') && !has('litestar') && !has('aiohttp') && !has('sanic')) return;
    const ctx = new FileReader(tree, file, imports, this.owners, this.routes, this.mounts);
    ctx.read();
  }

  /** The routes, walked from the apps nothing mounts; routers nothing mounts are `possible`. */
  exposes(files: ReadonlySet<string>): ExposedContract[] {
    const keyOf = (c: Child): string | undefined => {
      if ('file' in c) return `${c.file}#${c.name}`;
      const target = moduleFile(c.from, c.module, c.level, files);
      return target === undefined ? undefined : `${target}#${c.name}`;
    };
    const mountsOf = new Map<string, { key: string; mount: Mount }[]>();
    const mounted = new Set<string>();
    for (const m of this.mounts) {
      const key = keyOf(m.child);
      if (key === undefined || !this.owners.has(key)) continue;
      mountsOf.set(m.owner, [...(mountsOf.get(m.owner) ?? []), { key, mount: m }]);
      mounted.add(key);
    }
    const out = new Map<string, ExposedContract>();
    const reached = new Set<string>();
    const emit = (
      key: string,
      base: string,
      own: string | undefined,
      confidence: Confidence,
      seen: readonly string[],
    ) => {
      const owner = this.owners.get(key);
      if (owner === undefined || seen.includes(key) || seen.length > 10) return;
      reached.add(key);
      const prefix = `${base}${own ?? owner.prefix}`;
      const file = key.slice(0, key.indexOf('#'));
      for (const r of this.routes.filter((x) => x.owner === key)) {
        const { path, params } = toTemplate(prefix, r.path);
        const name = `${r.method} ${path}`;
        out.set(`${name}\u0000${file}\u0000${String(r.line)}`, {
          kind: 'http-endpoint',
          name,
          location: { path: file, line: r.line },
          signature: { method: r.method, path, params, ...fieldsIn(r.read?.()) },
          confidence,
          dialect: owner.framework,
        });
      }
      for (const { key: child, mount } of mountsOf.get(key) ?? [])
        emit(
          child,
          mount.replaces ? prefix : `${prefix}${mount.prefix}`,
          mount.replaces ? mount.prefix : undefined,
          confidence,
          [...seen, key],
        );
    };
    for (const [key, owner] of this.owners)
      if (owner.kind === 'app' && !mounted.has(key)) emit(key, '', undefined, 'high', []);
    for (const key of this.owners.keys())
      if (!reached.has(key)) emit(key, '', undefined, 'possible', []);
    return [...out.values()];
  }
}

/** The handler's fields as a route's signature holds them, leaving out the empty ones. */
function fieldsIn(read: HandlerFields | undefined): Record<string, string[] | number[]> {
  if (read === undefined) return {};
  return {
    ...(read.statuses.length === 0 ? {} : { statuses: read.statuses }),
    ...(read.headers.length === 0 ? {} : { requestHeaders: read.headers }),
    ...(read.bodyFields.length === 0 ? {} : { requestFields: read.bodyFields }),
    ...(read.responseFields.length === 0 ? {} : { responseFields: read.responseFields }),
  };
}

class FileReader {
  private readonly classes = new Map<string, PyNode>();
  private readonly functions = new Map<string, PyNode>();
  private readonly lists = new Map<string, PyValue>();

  constructor(
    private readonly tree: PyNode,
    private readonly file: string,
    private readonly imports: ReadonlyMap<string, PyImport>,
    private readonly owners: Map<string, Owner>,
    private readonly routes: Route[],
    private readonly mounts: Mount[],
  ) {}

  private q(node: PyValue | undefined): string {
    return qualified(node, this.imports) ?? '';
  }
  private key(name: string): string {
    return `${this.file}#${name}`;
  }
  private line(node: PyNode): number {
    return node.line ?? 1;
  }

  read(): void {
    for (const s of body(this.tree)) {
      if (s._ === 'ClassDef' && typeof s['name'] === 'string') this.classes.set(s['name'], s);
      if ((s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef') && typeof s['name'] === 'string')
        this.functions.set(s['name'], s);
      if (s._ === 'Assign') {
        const name = targetName(s);
        if (name !== undefined && isPyNode(s['value']) && s['value']._ === 'List')
          this.lists.set(name, s['value']);
      }
    }
    // Owners first, so the decorators and calls below know them.
    for (const s of nodesOfType(this.tree, 'Assign', 'AnnAssign')) this.readOwner(s);
    for (const cls of this.classes.values()) this.readController(cls);
    for (const fn of nodesOfType(this.tree, 'FunctionDef', 'AsyncFunctionDef', 'ClassDef'))
      this.readDecorated(fn);
    for (const call of nodesOfType(this.tree, 'Call')) this.readCall(call);
  }

  private readOwner(s: PyNode): void {
    const name = targetName(s);
    const value = s['value'];
    if (name === undefined || !isPyNode(value) || value._ !== 'Call') return;
    const q = this.q(value['func']);
    const key = this.key(name);
    const add = (o: Owner) => this.owners.set(key, o);
    if (q === 'starlette.applications.Starlette' || q === 'starlette.Starlette') {
      add({ kind: 'app', framework: 'starlette', prefix: '' });
      this.routeList(keyword(value, 'routes'), key, '');
    } else if (q === 'starlette.routing.Router') {
      add({ kind: 'router', framework: 'starlette', prefix: '' });
      this.routeList(keyword(value, 'routes') ?? positional(value)[0], key, '');
    } else if (/^litestar(?:\.app)?\.Litestar$/.test(q)) {
      add({ kind: 'app', framework: 'litestar', prefix: '' });
      this.handlers(keyword(value, 'route_handlers') ?? positional(value)[0], key);
    } else if (/^litestar(?:\.router)?\.Router$/.test(q)) {
      add({
        kind: 'router',
        framework: 'litestar',
        prefix: stringOf(keyword(value, 'path')) ?? '',
      });
      this.handlers(keyword(value, 'route_handlers'), key);
    } else if (q === 'aiohttp.web.Application') {
      add({ kind: 'app', framework: 'aiohttp', prefix: '' });
    } else if (q === 'aiohttp.web.RouteTableDef') {
      add({ kind: 'router', framework: 'aiohttp', prefix: '' });
    } else if (/^sanic(?:\.app)?\.Sanic$/.test(q)) {
      add({ kind: 'app', framework: 'sanic', prefix: '' });
    } else if (/^sanic(?:\.blueprints)?\.Blueprint$/.test(q)) {
      add({
        kind: 'router',
        framework: 'sanic',
        prefix: sanicPath(stringOf(keyword(value, 'url_prefix')) ?? ''),
      });
    } else if (/^sanic(?:\.blueprints)?\.Blueprint\.group$/.test(q)) {
      add({
        kind: 'router',
        framework: 'sanic',
        prefix: sanicPath(stringOf(keyword(value, 'url_prefix')) ?? ''),
      });
      for (const arg of positional(value)) this.mount(key, arg, '', false);
    }
  }

  /** Starlette's `[Route(…), Mount(…)]`, also a module-level list by name. */
  private routeList(node: PyValue | undefined, owner: string, prefix: string): void {
    if (isPyNode(node) && node._ === 'Name' && typeof node['id'] === 'string') {
      this.routeList(this.lists.get(node['id']), owner, prefix);
      return;
    }
    if (!isPyNode(node) || node._ !== 'List') return;
    for (const item of nodes(node['elts'])) {
      if (item._ !== 'Call') continue;
      const q = this.q(item['func']);
      const path = stringOf(positional(item)[0] ?? keyword(item, 'path'));
      if (path === undefined) continue;
      if (/\.Route$/.test(q)) {
        const endpoint = positional(item)[1] ?? keyword(item, 'endpoint');
        const methods = stringList(keyword(item, 'methods'));
        const list = methods.length > 0 ? methods : (this.classMethods(endpoint) ?? ['GET']);
        for (const m of list)
          this.routes.push({
            owner,
            method: m.toUpperCase(),
            path: `${prefix}${path}`,
            line: this.line(item),
            ...this.readOf(endpoint, m, 'starlette', { param: 0 }, { param: 1 }),
          });
      } else if (/\.Mount$/.test(q)) {
        const app = keyword(item, 'app') ?? positional(item)[1];
        if (keyword(item, 'routes') !== undefined)
          this.routeList(keyword(item, 'routes'), owner, `${prefix}${path}`);
        else if (app !== undefined) this.mount(owner, app, `${prefix}${path}`, false);
      }
    }
  }

  /** Litestar's `route_handlers=[…]`: handlers, controllers and routers, each a child owner. */
  private handlers(node: PyValue | undefined, owner: string): void {
    for (const item of isPyNode(node) && node._ === 'List' ? nodes(node['elts']) : [])
      this.mount(owner, item, '', false);
  }

  private mount(owner: string, node: PyValue | undefined, prefix: string, replaces: boolean): void {
    const child = this.childOf(node);
    if (child !== undefined) this.mounts.push({ owner, child, prefix, replaces });
  }

  private childOf(node: PyValue | undefined): Child | undefined {
    if (!isPyNode(node)) return undefined;
    if (node._ === 'Name' && typeof node['id'] === 'string') {
      const imported = this.imports.get(node['id']);
      if (imported?.name !== undefined)
        return {
          from: this.file,
          module: imported.module,
          level: imported.level,
          name: imported.name,
        };
      return { file: this.file, name: node['id'] };
    }
    if (node._ === 'Attribute' && typeof node['attr'] === 'string') {
      const base = dottedName(node['value']);
      const imported = base === undefined ? undefined : this.imports.get(base.split('.')[0] ?? '');
      if (imported === undefined) return undefined;
      const module =
        imported.name === undefined
          ? imported.module
          : `${imported.module}.${imported.name}`.replace(/^\./, '');
      return { from: this.file, module, level: imported.level, name: node['attr'] };
    }
    return undefined;
  }

  /** A Litestar `Controller`: an owner with the controller's `path`. */
  private readController(cls: PyNode): void {
    const name = typeof cls['name'] === 'string' ? cls['name'] : undefined;
    if (
      name === undefined ||
      !nodes(cls['bases']).some((b) => /^litestar(?:\.controller)?\.Controller$/.test(this.q(b)))
    )
      return;
    const pathAssign = body(cls).find((s) => s._ === 'Assign' && targetName(s) === 'path');
    this.owners.set(this.key(name), {
      kind: 'router',
      framework: 'litestar',
      prefix: stringOf(pathAssign?.['value']) ?? '',
    });
    for (const fn of body(cls))
      if (fn._ === 'FunctionDef' || fn._ === 'AsyncFunctionDef')
        this.litestarHandler(fn, this.key(name));
  }

  private readDecorated(fn: PyNode): void {
    const name = typeof fn['name'] === 'string' ? fn['name'] : undefined;
    if (name === undefined) return;
    // A Litestar handler outside a controller is a child of whatever lists it.
    if (fn._ !== 'ClassDef' && !this.isMethod(fn) && this.litestarVerbs(fn).length > 0) {
      const key = this.key(name);
      this.owners.set(key, { kind: 'router', framework: 'litestar', prefix: '' });
      this.litestarHandler(fn, key);
    }
    for (const d of nodes(fn['decorator_list'])) {
      if (d._ !== 'Call' || !isPyNode(d['func']) || d['func']._ !== 'Attribute') continue;
      const attr = d['func']['attr'];
      const ownerName = dottedName(d['func']['value']);
      const owner = ownerName === undefined ? undefined : this.owners.get(this.key(ownerName));
      if (owner === undefined || ownerName === undefined || typeof attr !== 'string') continue;
      const key = this.key(ownerName);
      const line = this.line(d);
      if (owner.framework === 'aiohttp') {
        // `@routes.get('/x')`, `@routes.route('GET', '/x')`, `@routes.view('/x')` on a class.
        const asFunction = { read: this.fieldsFor(fn, 'aiohttp', { param: 0 }) };
        if (VERBS.includes(attr))
          this.push(key, attr.toUpperCase(), stringOf(positional(d)[0]), line, asFunction);
        else if (attr === 'route')
          this.push(
            key,
            (stringOf(positional(d)[0]) ?? 'GET').replace('*', 'ALL'),
            stringOf(positional(d)[1]),
            line,
            asFunction,
          );
        else if (attr === 'view')
          // A `web.View` reads the request as `self.request`.
          for (const m of this.ownMethods(fn)) {
            const method = this.methodNamed(fn, m.toLowerCase());
            this.push(
              key,
              m,
              stringOf(positional(d)[0]),
              line,
              method === undefined
                ? {}
                : { read: this.fieldsFor(method, 'aiohttp', 'self.request') },
            );
          }
      } else if (owner.framework === 'sanic') {
        const path = stringOf(positional(d)[0] ?? keyword(d, 'uri'));
        const asFunction = { read: this.fieldsFor(fn, 'sanic', { param: 0 }) };
        if (VERBS.includes(attr))
          this.push(key, attr.toUpperCase(), sanicPath(path), line, asFunction);
        else if (attr === 'route') {
          const methods = stringList(keyword(d, 'methods'));
          for (const m of methods.length > 0 ? methods : ['GET'])
            this.push(key, m, sanicPath(path), line, asFunction);
        }
      }
    }
  }

  private isMethod(fn: PyNode): boolean {
    return [...this.classes.values()].some((c) => body(c).includes(fn));
  }

  private litestarVerbs(
    fn: PyNode,
  ): { methods: string[]; paths: string[]; line: number; status?: number }[] {
    return nodes(fn['decorator_list']).flatMap((d) => {
      const call = d._ === 'Call' ? d : undefined;
      const q = this.q(call?.['func'] ?? d);
      const m =
        /^litestar(?:\.handlers(?:\.http_handlers)?)?\.(get|post|put|patch|delete|head|route)$/.exec(
          q,
        );
      if (m === null) return [];
      const pathArg =
        call === undefined ? undefined : (positional(call)[0] ?? keyword(call, 'path'));
      const paths =
        pathArg === undefined
          ? ['/']
          : stringList(pathArg).length > 0
            ? stringList(pathArg)
            : [stringOf(pathArg) ?? '/'];
      const verb = m[1] ?? 'get';
      const methods =
        verb === 'route'
          ? methodNames(call === undefined ? undefined : keyword(call, 'http_method'))
          : [verb.toUpperCase()];
      const given = call === undefined ? undefined : statusOf(keyword(call, 'status_code'));
      return [
        { methods, paths, line: this.line(d), ...(given === undefined ? {} : { status: given }) },
      ];
    });
  }

  private litestarHandler(fn: PyNode, owner: string): void {
    for (const { methods, paths, line, status } of this.litestarVerbs(fn))
      for (const m of methods) {
        // Litestar's default status: 201 for POST, 204 for DELETE, 200 for the rest.
        const fallback = status ?? (m === 'POST' ? 201 : m === 'DELETE' ? 204 : 200);
        // A handler takes the request as a parameter named `request`, and the body as `data`.
        const read = this.fieldsFor(fn, 'litestar', { named: 'request' }, fallback);
        for (const p of paths) this.routes.push({ owner, method: m, path: p, line, read });
      }
  }

  private readCall(call: PyNode): void {
    const func = call['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || typeof func['attr'] !== 'string') return;
    const attr = func['attr'];
    const target = dottedName(func['value']);
    if (target === undefined) return;
    // aiohttp's `app.router.add_get(…)` is the app's.
    const ownerName = target.replace(/\.router$/, '');
    const owner = this.owners.get(this.key(ownerName));
    if (owner === undefined) return;
    const key = this.key(ownerName);
    const line = this.line(call);
    const args = positional(call);
    switch (owner.framework) {
      case 'starlette':
        if (attr === 'add_route') {
          const methods = stringList(keyword(call, 'methods'));
          for (const m of methods.length > 0 ? methods : (this.classMethods(args[1]) ?? ['GET']))
            this.push(
              key,
              m,
              stringOf(args[0]),
              line,
              this.readOf(args[1], m, 'starlette', { param: 0 }, { param: 1 }),
            );
        } else if (attr === 'mount')
          this.mount(key, args[1] ?? keyword(call, 'app'), stringOf(args[0]) ?? '', false);
        break;
      case 'aiohttp': {
        const verb = /^add_(get|post|put|patch|delete|head|options)$/.exec(attr)?.[1];
        const aio = (handler: PyValue | undefined, verbName: string) =>
          this.readOf(handler, verbName, 'aiohttp', { param: 0 }, 'self.request');
        if (verb !== undefined)
          this.push(key, verb.toUpperCase(), stringOf(args[0]), line, aio(args[1], verb));
        else if (attr === 'add_route') {
          const m = (stringOf(args[0]) ?? 'GET').replace('*', 'ALL');
          this.push(key, m, stringOf(args[1]), line, aio(args[2], m));
        } else if (attr === 'add_view')
          for (const m of this.classMethods(args[1]) ?? [])
            this.push(key, m, stringOf(args[0]), line, aio(args[1], m));
        else if (attr === 'add_subapp') this.mount(key, args[1], stringOf(args[0]) ?? '', false);
        else if (attr === 'add_routes') {
          const list = args[0];
          if (isPyNode(list) && list._ === 'List') {
            for (const item of nodes(list['elts'])) {
              if (item._ !== 'Call') continue;
              const fn = /^aiohttp\.web\.(\w+)$/.exec(this.q(item['func']))?.[1];
              const a = positional(item);
              if (fn !== undefined && VERBS.includes(fn))
                this.push(key, fn.toUpperCase(), stringOf(a[0]), this.line(item), aio(a[1], fn));
              else if (fn === 'route') {
                const m = (stringOf(a[0]) ?? 'GET').replace('*', 'ALL');
                this.push(key, m, stringOf(a[1]), this.line(item), aio(a[2], m));
              } else if (fn === 'view')
                for (const m of this.classMethods(a[1]) ?? [])
                  this.push(key, m, stringOf(a[0]), this.line(item), aio(a[1], m));
            }
          } else this.mount(key, list, '', false);
        }
        break;
      }
      case 'sanic':
        if (attr === 'add_route') {
          const methods = stringList(keyword(call, 'methods'));
          const handler = args[0];
          const view =
            isPyNode(handler) &&
            handler._ === 'Call' &&
            isPyNode(handler['func']) &&
            handler['func']['attr'] === 'as_view'
              ? handler['func']['value']
              : undefined;
          const list =
            methods.length > 0
              ? methods
              : view !== undefined
                ? (this.classMethods(view) ?? ['GET'])
                : ['GET'];
          for (const m of list)
            this.push(
              key,
              m,
              sanicPath(stringOf(args[1] ?? keyword(call, 'uri'))),
              line,
              // A function takes the request first; an `HTTPMethodView`'s method after `self`.
              this.readOf(handler, m, 'sanic', { param: 0 }, { param: 1 }),
            );
        } else if (attr === 'blueprint') {
          const prefix = stringOf(keyword(call, 'url_prefix'));
          const items =
            isPyNode(args[0]) && (args[0]._ === 'List' || args[0]._ === 'Tuple')
              ? nodes(args[0]['elts'])
              : [args[0]];
          for (const item of items)
            this.mount(key, item, sanicPath(prefix ?? ''), prefix !== undefined);
        }
        break;
      default:
        break;
    }
  }

  /**
   * The reader of the handler a route names: a function of this file (its request at `fnRequest`),
   * or a class of this file, whose method for the verb is the handler (`classRequest`). A
   * `View.as_view()` is its class. Nothing when the handler is not one of this file's.
   */
  private readOf(
    node: PyValue | undefined,
    verb: string,
    framework: MoreFramework,
    fnRequest: RequestAt,
    classRequest: RequestAt,
    defaultStatus?: number,
  ): { read?: () => HandlerFields } {
    let target = node;
    if (isPyNode(target) && target._ === 'Call') {
      const func = target['func'];
      if (isPyNode(func) && func._ === 'Attribute' && func['attr'] === 'as_view')
        target = func['value'];
    }
    const name =
      isPyNode(target) && target._ === 'Name' && typeof target['id'] === 'string'
        ? target['id']
        : undefined;
    if (name === undefined) return {};
    const fn = this.functions.get(name);
    if (fn !== undefined) return { read: this.fieldsFor(fn, framework, fnRequest, defaultStatus) };
    const cls = this.classes.get(name);
    const method = cls === undefined ? undefined : this.methodNamed(cls, verb.toLowerCase());
    return method === undefined
      ? {}
      : { read: this.fieldsFor(method, framework, classRequest, defaultStatus) };
  }

  private methodNamed(cls: PyNode, name: string): PyNode | undefined {
    return body(cls).find(
      (s) => (s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef') && s['name'] === name,
    );
  }

  /** What `fn` reads and sends, read when the route is emitted. */
  private fieldsFor(
    fn: PyNode,
    framework: MoreFramework,
    request: RequestAt,
    defaultStatus?: number,
  ): () => HandlerFields {
    const params = nodes(isPyNode(fn['args']) ? fn['args']['args'] : undefined);
    const named =
      request === 'self.request'
        ? undefined
        : 'named' in request
          ? request.named
          : (() => {
              const p = params[request.param];
              return typeof p?.['arg'] === 'string' ? p['arg'] : undefined;
            })();
    const isRequest = (n: PyValue | undefined): boolean =>
      request === 'self.request'
        ? isPyNode(n) &&
          n._ === 'Attribute' &&
          n['attr'] === 'request' &&
          isPyNode(n['value']) &&
          n['value']['id'] === 'self'
        : named !== undefined && isPyNode(n) && n._ === 'Name' && n['id'] === named;
    return () =>
      readHandlerFields({
        fn,
        framework,
        isRequest,
        imports: this.imports,
        functions: this.functions,
        ...(defaultStatus === undefined ? {} : { defaultStatus }),
      });
  }

  private push(
    owner: string,
    method: string,
    path: string | undefined,
    line: number,
    reader: { read?: () => HandlerFields } = {},
  ): void {
    if (path !== undefined)
      this.routes.push({ owner, method: method.toUpperCase(), path, line, ...reader });
  }

  /** The HTTP methods a class-based endpoint defines (`async def get(…)`), if the name is a class of this file. */
  private classMethods(node: PyValue | undefined): string[] | undefined {
    const name =
      isPyNode(node) && node._ === 'Name' && typeof node['id'] === 'string'
        ? node['id']
        : undefined;
    const cls = name === undefined ? undefined : this.classes.get(name);
    return cls === undefined ? undefined : this.ownMethods(cls);
  }

  private ownMethods(cls: PyNode): string[] {
    return body(cls).flatMap((s) =>
      (s._ === 'FunctionDef' || s._ === 'AsyncFunctionDef') &&
      typeof s['name'] === 'string' &&
      VERBS.includes(s['name'])
        ? [s['name'].toUpperCase()]
        : [],
    );
  }
}

/** Sanic's `<id:int>` and `<id>` as the `{id}` the template reads. */
function sanicPath(path: string | undefined): string {
  return path === undefined ? '' : path.replace(/<(\w+)(?::[^>]*)?>/g, '{$1}');
}

/** `[HttpMethod.GET, "POST"]`, `"GET"` or `HttpMethod.GET`. */
function methodNames(node: PyValue | undefined): string[] {
  const one = (n: PyValue): string[] => {
    const s = stringOf(n);
    if (s !== undefined) return [s.toUpperCase()];
    return isPyNode(n) && n._ === 'Attribute' && typeof n['attr'] === 'string'
      ? [n['attr'].toUpperCase()]
      : [];
  };
  if (isPyNode(node) && (node._ === 'List' || node._ === 'Tuple'))
    return nodes(node['elts']).flatMap(one);
  return node === undefined ? ['GET'] : one(node);
}

function stringList(node: PyValue | undefined): string[] {
  if (!isPyNode(node) || (node._ !== 'List' && node._ !== 'Tuple' && node._ !== 'Set')) return [];
  return nodes(node['elts']).flatMap((e) => {
    const s = stringOf(e);
    return s === undefined ? [] : [s];
  });
}

function targetName(s: PyNode): string | undefined {
  const targets = s._ === 'Assign' ? s['targets'] : [s['target']];
  const t = Array.isArray(targets) ? targets[0] : undefined;
  return isPyNode(t) && t._ === 'Name' && typeof t['id'] === 'string' ? t['id'] : undefined;
}

const nodes = (v: PyValue | undefined): PyNode[] => (Array.isArray(v) ? v.filter(isPyNode) : []);
const body = (n: PyNode): PyNode[] => nodes(n['body']);
