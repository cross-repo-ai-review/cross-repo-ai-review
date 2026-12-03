import type { Confidence, ExposedContract } from '../../../../contracts/contract.js';
import {
  constantOf,
  dottedName,
  isPyNode,
  type PyNode,
  type PyValue,
} from '../../../../contracts/python-tree.js';
import { collectImports, qualified, type PyImport } from '../../imports.js';
import { moduleFile } from './module-file.js';
import { readHandlerFields } from './handler-fields.js';

/** A view function or method, and which of its parameters is the request. */
interface Handler {
  file: string;
  fn: PyNode;
  requestAt: number;
}

/**
 * Django and Django REST Framework (architecture: Stack detection and extractors, `http-python`).
 * The routes of a Django project are its URL configuration: `urlpatterns` lists of `path()`,
 * `re_path()` and `url()`, joined through `include()`, down from the module `ROOT_URLCONF` names.
 * A view is a function (its methods from `@api_view`, `@require_http_methods` and the like, else any),
 * or a class (`View`, `APIView`, DRF's generic views: its methods from the base classes it has and
 * the ones it defines), and a DRF router turns a `ViewSet` into the routes of its actions.
 * Only the routes are read here: the method, the path with its parameters, and where it is.
 */
const MAX_DEPTH = 10;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];

/** What a class gives a view by being a subclass of it, by the last name of the base class. */
const VIEW_BASES: Readonly<Record<string, readonly string[]>> = {
  // Django
  TemplateView: ['GET'],
  RedirectView: ['GET'],
  ListView: ['GET'],
  DetailView: ['GET'],
  FormView: ['GET', 'POST'],
  CreateView: ['GET', 'POST'],
  UpdateView: ['GET', 'POST'],
  DeleteView: ['GET', 'POST', 'DELETE'],
  // DRF generic views
  ListAPIView: ['GET'],
  RetrieveAPIView: ['GET'],
  CreateAPIView: ['POST'],
  DestroyAPIView: ['DELETE'],
  UpdateAPIView: ['PUT', 'PATCH'],
  ListCreateAPIView: ['GET', 'POST'],
  RetrieveUpdateAPIView: ['GET', 'PUT', 'PATCH'],
  RetrieveDestroyAPIView: ['GET', 'DELETE'],
  RetrieveUpdateDestroyAPIView: ['GET', 'PUT', 'PATCH', 'DELETE'],
  // The views of the common token libraries
  TokenObtainPairView: ['POST'],
  TokenRefreshView: ['POST'],
  TokenVerifyView: ['POST'],
  ObtainAuthToken: ['POST'],
};

/** The actions a viewset has by its bases. */
const VIEWSET_BASES: Readonly<Record<string, readonly string[]>> = {
  ModelViewSet: ['list', 'create', 'retrieve', 'update', 'partial_update', 'destroy'],
  ReadOnlyModelViewSet: ['list', 'retrieve'],
  ListModelMixin: ['list'],
  CreateModelMixin: ['create'],
  RetrieveModelMixin: ['retrieve'],
  UpdateModelMixin: ['update', 'partial_update'],
  DestroyModelMixin: ['destroy'],
};
const ACTION_ROUTES: Readonly<Record<string, { method: string; detail: boolean }>> = {
  list: { method: 'GET', detail: false },
  create: { method: 'POST', detail: false },
  retrieve: { method: 'GET', detail: true },
  update: { method: 'PUT', detail: true },
  partial_update: { method: 'PATCH', detail: true },
  destroy: { method: 'DELETE', detail: true },
};

/** `@require_GET`, `@require_POST`, `@require_safe` and `@require_http_methods([...])`. */
const REQUIRE: Readonly<Record<string, readonly string[]>> = {
  require_GET: ['GET'],
  require_POST: ['POST'],
  require_safe: ['GET', 'HEAD'],
};

type Mount =
  | { kind: 'file'; module: string; level: number }
  | { kind: 'owner'; owner: string }
  | { kind: 'inline'; entries: Entry[] };

interface Entry {
  route: string;
  regex: boolean;
  line: number;
  /** A view, or another URL configuration that this one includes. */
  view?: PyNode;
  include?: Mount;
}

interface RouterInfo {
  trailingSlash: boolean;
  registrations: { prefix: string; viewset: PyNode; line: number }[];
}

interface UrlFile {
  imports: ReadonlyMap<string, PyImport>;
  defs: ReadonlyMap<string, PyNode>;
  entries: Entry[];
  /** DRF routers made in the file, by the variable that holds them. */
  routers: Map<string, RouterInfo>;
  /** `urlpatterns += router.urls`: routers whose URLs sit at this file's own level. */
  merged: string[];
  rootUrlconf?: string;
}

const bodyOf = (node: PyNode): PyNode[] =>
  (Array.isArray(node['body']) ? node['body'] : []).filter(isPyNode);
const list = (value: PyValue | undefined): PyValue[] => (Array.isArray(value) ? value : []);
const firstArg = (call: PyNode) => list(call['args'])[0];
function keyword(call: PyNode, name: string): PyValue | undefined {
  const found = list(call['keywords']).find((k) => isPyNode(k) && k['arg'] === name);
  return isPyNode(found) ? found['value'] : undefined;
}
const stringOf = (node: PyValue | undefined): string | undefined => {
  const v = constantOf(node);
  return typeof v === 'string' ? v : undefined;
};
const lastName = (node: PyValue | undefined): string | undefined =>
  dottedName(node)?.split('.').pop();

/** What a call to a Django URL helper is: `django.urls.path` and the others, by the name it ends in. */
function helperOf(call: PyNode, imports: ReadonlyMap<string, PyImport>): string | undefined {
  const full = qualified(call['func'], imports);
  if (full === undefined || !/^(django|rest_framework)\./.test(full)) return undefined;
  return full.split('.').pop();
}

function readUrlFile(tree: PyNode): UrlFile {
  const imports = collectImports(tree);
  const defs = new Map<string, PyNode>();
  const file: UrlFile = { imports, defs, entries: [], routers: new Map(), merged: [] };
  for (const item of bodyOf(tree))
    if (
      ['FunctionDef', 'AsyncFunctionDef', 'ClassDef'].includes(item._) &&
      typeof item['name'] === 'string'
    )
      defs.set(item['name'], item);

  const entryOf = (call: PyNode): Entry | undefined => {
    const helper = helperOf(call, imports);
    if (helper === undefined || !['path', 're_path', 'url'].includes(helper)) return undefined;
    const route = stringOf(firstArg(call));
    const second = list(call['args'])[1];
    if (route === undefined || !isPyNode(second)) return undefined;
    const line = call.line ?? 1;
    const base = { route, regex: helper !== 'path', line };
    if (second._ === 'Call' && helperOf(second, imports) === 'include') {
      const mount = mountOf(second);
      return mount === undefined ? undefined : { ...base, include: mount };
    }
    // `admin.site.urls` and the like are whole URL configurations that are not read here.
    if (second._ === 'Attribute' && second['attr'] === 'urls') return undefined;
    return { ...base, view: second };
  };

  const mountOf = (include: PyNode): Mount | undefined => {
    let target = firstArg(include);
    // `include(('app.urls', 'app_name'))`
    if (isPyNode(target) && target._ === 'Tuple') target = list(target['elts'])[0];
    const module = stringOf(target);
    if (module !== undefined) return { kind: 'file', module, level: 0 };
    // `include(router.urls)`
    if (isPyNode(target) && target._ === 'Attribute' && target['attr'] === 'urls') {
      const name = dottedName(target['value']);
      return name === undefined ? undefined : { kind: 'owner', owner: name };
    }
    // `include([path(...), ...])`
    if (isPyNode(target) && target._ === 'List')
      return { kind: 'inline', entries: entriesOf(target) };
    // `include(urlpatterns_from_somewhere)`: a list in this file
    const name = dottedName(target);
    return name === undefined ? undefined : { kind: 'owner', owner: name };
  };

  const entriesOf = (value: PyValue | undefined): Entry[] => {
    if (!isPyNode(value)) return [];
    if (value._ === 'List' || value._ === 'Tuple')
      return list(value['elts']).flatMap((e) =>
        isPyNode(e) && e._ === 'Call' ? (entryOf(e) ?? []) : [],
      );
    // `[path(...)] + [path(...)]`
    if (value._ === 'BinOp') return [...entriesOf(value['left']), ...entriesOf(value['right'])];
    return [];
  };

  for (const item of bodyOf(tree)) {
    // `urlpatterns = [...]`, `urlpatterns += [...]`, `urlpatterns += router.urls`, `urlpatterns = router.urls`
    const isAssign = item._ === 'Assign' || item._ === 'AnnAssign';
    const isAug = item._ === 'AugAssign';
    if (isAssign || isAug) {
      const target = isAssign
        ? item._ === 'Assign'
          ? list(item['targets'])[0]
          : item['target']
        : item['target'];
      const value = item['value'];
      const name = dottedName(target);
      if (name === 'urlpatterns') {
        file.entries.push(...entriesOf(value));
        for (const router of routerUrls(value)) file.merged.push(router);
      }
      if (name === 'ROOT_URLCONF') {
        const root = stringOf(value);
        if (root !== undefined) file.rootUrlconf = root;
      }
      // `router = routers.DefaultRouter()`
      if (isAssign && name !== undefined && isPyNode(value) && value._ === 'Call') {
        const kind = qualified(value['func'], imports) ?? '';
        if (/^rest_framework\.routers\.(Default|Simple)Router$/.test(kind)) {
          const slash = constantOf(keyword(value, 'trailing_slash'));
          file.routers.set(name, { trailingSlash: slash !== false, registrations: [] });
        }
      }
    }
  }
  // `router.register(r'users', UserViewSet)`
  for (const item of bodyOf(tree)) {
    const call = isPyNode(item['value']) && item['value']._ === 'Call' ? item['value'] : undefined;
    if (item._ !== 'Expr' || call === undefined) continue;
    const func = call['func'];
    if (!isPyNode(func) || func._ !== 'Attribute' || func['attr'] !== 'register') continue;
    const router = file.routers.get(dottedName(func['value']) ?? '');
    const prefix = stringOf(firstArg(call));
    const viewset = list(call['args'])[1];
    if (router !== undefined && prefix !== undefined && isPyNode(viewset))
      router.registrations.push({ prefix, viewset, line: call.line ?? 1 });
  }
  return file;
}

/** The routers whose `.urls` a value adds to the list: `router.urls`, or `[...] + router.urls`. */
function routerUrls(value: PyValue | undefined): string[] {
  if (!isPyNode(value)) return [];
  if (value._ === 'Attribute' && value['attr'] === 'urls') {
    const name = dottedName(value['value']);
    return name === undefined ? [] : [name];
  }
  if (value._ === 'BinOp') return [...routerUrls(value['left']), ...routerUrls(value['right'])];
  return [];
}

/** A Django route in the form the linker matches: `<int:pk>` and `(?P<pk>\d+)` as `{pk}`. */
export function djangoPath(route: string, regex: boolean): string | undefined {
  let text = route;
  if (regex) {
    text = text.replace(/^\^/, '').replace(/\$$/, '');
    text = text.replace(/\(\?P<(\w+)>(?:[^()\\]|\\.)*\)/g, '{$1}');
    text = text.replace(/\((?:[^()\\]|\\.)*\)/g, '{arg}');
    text = text.replace(/\\([./-])/g, '$1');
    // What is left must be plain text: anything else is a pattern this does not read.
    if (/[\\[\]()+*?|^$]/.test(text.replace(/\{\w+\}/g, ''))) return undefined;
  } else {
    text = text.replace(/<(?:\w+:)?(\w+)>/g, '{$1}');
  }
  return text;
}

const join = (a: string, b: string) => `${a}${b}`.replace(/\/{2,}/g, '/');

export interface DjangoInput {
  /** The syntax tree of every Python file, by path. */
  trees: ReadonlyMap<string, PyNode>;
  files: readonly string[];
}

export interface DjangoResult {
  exposes: ExposedContract[];
  problems: { path: string; message: string }[];
}

/** The routes of the Django projects in these files. */
export function djangoRoutes(input: DjangoInput): DjangoResult {
  const files = new Set(input.files);
  const urlFiles = new Map<string, UrlFile>();
  const isUrlconf = (path: string) => /(^|\/)urls\.py$/.test(path);
  const rootNames: { file: string; module: string }[] = [];
  for (const [path, tree] of input.trees) {
    const read = readUrlFile(tree);
    if (read.rootUrlconf !== undefined) rootNames.push({ file: path, module: read.rootUrlconf });
    if (read.entries.length > 0 || read.routers.size > 0 || isUrlconf(path))
      urlFiles.set(path, read);
  }
  const out = new Map<string, ExposedContract>();
  const problems: DjangoResult['problems'] = [];

  /** The imports and top-level definitions of any file, read once. */
  const infos = new Map<
    string,
    { imports: ReadonlyMap<string, PyImport>; defs: ReadonlyMap<string, PyNode> }
  >();
  const infoOf = (file: string) => {
    let found = infos.get(file);
    if (found === undefined) {
      const tree = input.trees.get(file);
      const defs = new Map<string, PyNode>();
      for (const item of tree === undefined ? [] : bodyOf(tree))
        if (
          ['FunctionDef', 'AsyncFunctionDef', 'ClassDef'].includes(item._) &&
          typeof item['name'] === 'string'
        )
          defs.set(item['name'], item);
      found = { imports: tree === undefined ? new Map() : collectImports(tree), defs };
      infos.set(file, found);
    }
    return found;
  };

  const find = (
    file: string,
    ref: PyValue | undefined,
  ): { file: string; def: PyNode } | undefined => {
    const name = dottedName(ref);
    if (name === undefined) return undefined;
    const imports = infoOf(file).imports;
    const [head, ...rest] = name.split('.');
    const bound = head === undefined ? undefined : imports.get(head);
    const localDef = infoOf(file).defs.get(name);
    if (localDef !== undefined) return { file, def: localDef };
    if (bound === undefined || head === undefined) return undefined;
    // `from .views import UserList` or `from . import views` then `views.UserList`.
    const submodule =
      bound.name === undefined ? bound.module : `${bound.module}.${bound.name}`.replace(/^\./, '');
    const attempts =
      rest.length === 0
        ? [{ module: bound.module, level: bound.level, symbol: bound.name }]
        : [{ module: submodule, level: bound.level, symbol: rest.join('.') }];
    for (const a of attempts) {
      const target = moduleFile(file, a.module, a.level, files);
      const tree = target === undefined ? undefined : input.trees.get(target);
      const symbol = a.symbol?.split('.')[0];
      if (target === undefined || tree === undefined || symbol === undefined) continue;
      const def = bodyOf(tree).find((n) => n['name'] === symbol);
      if (def !== undefined) return { file: target, def };
    }
    return undefined;
  };

  /** The methods a view serves; `ALL` when it cannot be told. */
  const methodsOf = (file: string, view: PyNode): string[] => {
    let ref: PyValue | undefined = view;
    // Wrappers: `csrf_exempt(view)`, `login_required(views.v)`.
    for (let i = 0; i < 4 && isPyNode(ref) && ref._ === 'Call'; i += 1) {
      const func = ref['func'];
      if (isPyNode(func) && func._ === 'Attribute' && func['attr'] === 'as_view') {
        ref = func['value'];
        break;
      }
      ref = firstArg(ref);
    }
    const found = find(file, ref);
    if (found === undefined) {
      // A view from a library (`TokenObtainPairView`): its methods are known by its name.
      const known = VIEW_BASES[lastName(ref) ?? ''];
      return known === undefined ? ['ALL'] : [...known];
    }
    if (found.def._ === 'ClassDef') return classMethods(found.file, found.def, 0);
    return functionMethods(found.file, found.def);
  };

  const functionMethods = (file: string, fn: PyNode): string[] => {
    const imports = infoOf(file).imports;
    for (const d of list(fn['decorator_list'])) {
      const call = isPyNode(d) && d._ === 'Call' ? d : undefined;
      const name = lastName(call === undefined ? d : call['func']);
      if (
        name === undefined ||
        qualified(call === undefined ? d : call['func'], imports) === undefined
      )
        continue;
      if (name === 'api_view' && call !== undefined) {
        const given = firstArg(call);
        const verbs = isPyNode(given) ? list(given['elts']).flatMap((e) => stringOf(e) ?? []) : [];
        return verbs.length > 0 ? verbs.map((v) => v.toUpperCase()) : ['GET'];
      }
      if (name === 'require_http_methods' && call !== undefined) {
        const given = firstArg(call);
        const verbs = isPyNode(given) ? list(given['elts']).flatMap((e) => stringOf(e) ?? []) : [];
        if (verbs.length > 0) return verbs.map((v) => v.toUpperCase());
      }
      const fixed = REQUIRE[name];
      if (fixed !== undefined) return [...fixed];
    }
    return ['ALL'];
  };

  const classMethods = (file: string, cls: PyNode, depth: number): string[] => {
    const methods = new Set<string>();
    let known = false;
    for (const item of bodyOf(cls))
      if (
        (item._ === 'FunctionDef' || item._ === 'AsyncFunctionDef') &&
        typeof item['name'] === 'string' &&
        HTTP_METHODS.includes(item['name'])
      ) {
        methods.add(item['name'].toUpperCase());
        known = true;
      }
    for (const base of list(cls['bases'])) {
      const name = lastName(base);
      const given = name === undefined ? undefined : VIEW_BASES[name];
      if (given !== undefined) {
        for (const m of given) methods.add(m);
        known = true;
        continue;
      }
      // A base class of this project: its methods too.
      const parent = depth < 5 ? find(file, base) : undefined;
      if (parent?.def._ === 'ClassDef')
        for (const m of classMethods(parent.file, parent.def, depth + 1)) {
          if (m === 'ALL') continue;
          methods.add(m);
          known = true;
        }
    }
    return known ? [...methods].sort() : ['ALL'];
  };

  const actionsOf = (file: string, cls: PyNode, depth: number): Set<string> => {
    const found = new Set<string>();
    for (const item of bodyOf(cls))
      if (
        (item._ === 'FunctionDef' || item._ === 'AsyncFunctionDef') &&
        typeof item['name'] === 'string' &&
        item['name'] in ACTION_ROUTES
      )
        found.add(item['name']);
    for (const base of list(cls['bases'])) {
      const name = lastName(base);
      const given = name === undefined ? undefined : VIEWSET_BASES[name];
      if (given !== undefined) for (const a of given) found.add(a);
      else if (depth < 5) {
        const parent = find(file, base);
        if (parent?.def._ === 'ClassDef')
          for (const a of actionsOf(parent.file, parent.def, depth + 1)) found.add(a);
      }
    }
    return found;
  };

  const lookupOf = (cls: PyNode): string => {
    for (const item of bodyOf(cls))
      if (item._ === 'Assign' && dottedName(list(item['targets'])[0]) === 'lookup_field')
        return stringOf(item['value']) ?? 'pk';
    return 'pk';
  };

  const add = (
    file: string,
    line: number,
    method: string,
    path: string,
    confidence: Confidence,
    handler?: Handler,
  ): void => {
    const params = [...path.matchAll(/\{(\w+)\}/g)].flatMap((m) => m[1] ?? []);
    const name = `${method} ${path}`;
    const read = handler === undefined ? undefined : fieldsOf(handler);
    out.set(`${name}\u0000${file}\u0000${String(line)}`, {
      kind: 'http-endpoint',
      name,
      location: { path: file, line },
      signature: {
        method,
        path,
        params,
        ...(read === undefined || read.statuses.length === 0 ? {} : { statuses: read.statuses }),
        ...(read === undefined || read.headers.length === 0
          ? {}
          : { requestHeaders: read.headers }),
        ...(read === undefined || read.bodyFields.length === 0
          ? {}
          : { requestFields: read.bodyFields }),
        ...(read === undefined || read.responseFields.length === 0
          ? {}
          : { responseFields: read.responseFields }),
      },
      confidence,
      dialect: 'django',
    });
  };

  /** What a view function or method reads and sends; the request is its parameter at `requestAt`. */
  const fieldsOf = (handler: Handler) => {
    const params = list(isPyNode(handler.fn['args']) ? handler.fn['args']['args'] : undefined);
    const request = params[handler.requestAt];
    const name =
      isPyNode(request) && typeof request['arg'] === 'string' ? request['arg'] : undefined;
    if (name === undefined) return undefined;
    const info = infoOf(handler.file);
    const functions = new Map(
      [...info.defs].filter(([, d]) => d._ === 'FunctionDef' || d._ === 'AsyncFunctionDef'),
    );
    return readHandlerFields({
      fn: handler.fn,
      framework: 'django',
      isRequest: (n) => isPyNode(n) && n._ === 'Name' && n['id'] === name,
      imports: info.imports,
      functions,
    });
  };

  /** A method of a class view by its name (`get`, `create`), written in the class itself. */
  const methodOf = (file: string, cls: PyNode, name: string): Handler | undefined => {
    const fn = bodyOf(cls).find(
      (item) =>
        (item._ === 'FunctionDef' || item._ === 'AsyncFunctionDef') && item['name'] === name,
    );
    return fn === undefined ? undefined : { file, fn, requestAt: 1 };
  };

  /** The view a URL entry names, past wrappers such as `csrf_exempt(view)` and `View.as_view()`. */
  const viewOf = (file: string, view: PyNode): { file: string; def: PyNode } | undefined => {
    let ref: PyValue | undefined = view;
    for (let i = 0; i < 4 && isPyNode(ref) && ref._ === 'Call'; i += 1) {
      const func = ref['func'];
      if (isPyNode(func) && func._ === 'Attribute' && func['attr'] === 'as_view') {
        ref = func['value'];
        break;
      }
      ref = firstArg(ref);
    }
    return find(file, ref);
  };

  const emitRouter = (
    file: string,
    router: RouterInfo,
    prefix: string,
    confidence: Confidence,
  ): void => {
    const suffix = router.trailingSlash ? '/' : '';
    for (const reg of router.registrations) {
      const found = find(file, reg.viewset);
      if (found === undefined || found.def._ !== 'ClassDef') continue;
      const base = join(prefix, `/${reg.prefix.replace(/^\^|\$$/g, '').replace(/^\/+|\/+$/g, '')}`);
      const lookup = `{${lookupOf(found.def)}}`;
      for (const action of actionsOf(found.file, found.def, 0)) {
        const route = ACTION_ROUTES[action];
        if (route === undefined) continue;
        add(
          file,
          reg.line,
          route.method,
          `${route.detail ? `${base}/${lookup}` : base}${suffix}`,
          confidence,
          methodOf(found.file, found.def, action),
        );
      }
      // `@action(detail=True, methods=['post'], url_path='x')`
      const imports = infoOf(found.file).imports;
      for (const item of bodyOf(found.def)) {
        if (item._ !== 'FunctionDef' && item._ !== 'AsyncFunctionDef') continue;
        for (const d of list(item['decorator_list'])) {
          if (!isPyNode(d) || d._ !== 'Call' || lastName(d['func']) !== 'action') continue;
          if (!(qualified(d['func'], imports) ?? '').startsWith('rest_framework.')) continue;
          const detail = constantOf(keyword(d, 'detail')) === true;
          const verbs = (() => {
            const given = keyword(d, 'methods');
            const v = isPyNode(given) ? list(given['elts']).flatMap((e) => stringOf(e) ?? []) : [];
            return v.length > 0 ? v : ['get'];
          })();
          const slug =
            stringOf(keyword(d, 'url_path')) ??
            (typeof item['name'] === 'string' ? item['name'] : 'action');
          for (const verb of verbs)
            add(
              found.file,
              item.line ?? reg.line,
              verb.toUpperCase(),
              `${detail ? `${base}/${lookup}` : base}/${slug}${suffix}`,
              confidence,
              { file: found.file, fn: item, requestAt: 1 },
            );
        }
      }
    }
  };

  const emit = (
    file: string,
    entries: Entry[],
    prefix: string,
    confidence: Confidence,
    depth: number,
    seen: readonly string[],
  ): void => {
    const url = urlFiles.get(file);
    if (url === undefined || depth > MAX_DEPTH) return;
    for (const entry of entries) {
      const path = djangoPath(entry.route, entry.regex);
      if (path === undefined) {
        problems.push({
          path: file,
          message: `${file}:${String(entry.line)}: a route pattern that is not plain text was not read`,
        });
        continue;
      }
      const full = join(prefix, `/${path}`);
      if (entry.view !== undefined) {
        const view = viewOf(file, entry.view);
        for (const method of methodsOf(file, entry.view)) {
          // A function view takes the request first; a class view's `get` takes it after `self`.
          const handler =
            view === undefined
              ? undefined
              : view.def._ === 'ClassDef'
                ? methodOf(view.file, view.def, method.toLowerCase())
                : { file: view.file, fn: view.def, requestAt: 0 };
          add(file, entry.line, method, full, confidence, handler);
        }
        continue;
      }
      const mount = entry.include;
      if (mount === undefined) continue;
      if (mount.kind === 'inline') emit(file, mount.entries, full, confidence, depth + 1, seen);
      else if (mount.kind === 'owner') {
        const router = url.routers.get(mount.owner);
        if (router !== undefined) emitRouter(file, router, full, confidence);
      } else {
        const child = moduleFile(file, mount.module, mount.level, files);
        if (child === undefined || seen.includes(child)) continue;
        const childFile = urlFiles.get(child);
        if (childFile !== undefined) {
          emit(child, childFile.entries, full, confidence, depth + 1, [...seen, child]);
          for (const name of childFile.merged) {
            const router = childFile.routers.get(name);
            if (router !== undefined) emitRouter(child, router, full, confidence);
          }
        }
      }
    }
  };

  // Which URL configurations another one includes, so the ones nothing includes are the roots.
  const includes = (entries: readonly Entry[], from: string): string[] =>
    entries.flatMap((e) =>
      e.include?.kind === 'file'
        ? (moduleFile(from, e.include.module, e.include.level, files) ?? [])
        : e.include?.kind === 'inline'
          ? includes(e.include.entries, from)
          : [],
    );
  const included = new Set<string>();
  for (const [file, url] of urlFiles)
    for (const child of includes(url.entries, file)) included.add(child);

  // The roots: the module `ROOT_URLCONF` names; without one, a `urls.py` nothing includes.
  const named = new Set<string>();
  for (const r of rootNames) {
    const target = moduleFile(r.file, r.module, 0, files);
    if (target !== undefined) named.add(target);
  }
  const unmounted = [...urlFiles.keys()].sort().filter((file) => {
    const url = urlFiles.get(file);
    return (
      url !== undefined &&
      isUrlconf(file) &&
      !included.has(file) &&
      (url.entries.length > 0 || url.merged.length > 0)
    );
  });
  const run = (file: string, confidence: Confidence) => {
    const url = urlFiles.get(file);
    if (url === undefined) return;
    emit(file, url.entries, '', confidence, 0, [file]);
    for (const name of url.merged) {
      const router = url.routers.get(name);
      if (router !== undefined) emitRouter(file, router, '', confidence);
    }
  };
  for (const file of named) run(file, 'high');
  for (const file of unmounted) {
    if (named.has(file)) continue;
    // With no `ROOT_URLCONF` found, a single URL configuration nothing includes is the root.
    run(file, named.size === 0 && unmounted.length === 1 ? 'high' : 'possible');
  }
  return { exposes: [...out.values()], problems };
}
