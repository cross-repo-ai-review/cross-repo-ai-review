import ts from 'typescript';
import type { Constants } from '../shapes/constants.js';
import { collectImports } from '../modules/imports.js';
import { literal, paths, type ExpressFile, type Handlers } from './express.js';

/**
 * NestJS (8 to 11): a controller is a class marked `@Controller('prefix')`, and each of its
 * methods marked `@Get(':id')`, `@Post()` and so on is a route. Each controller is read as an app
 * of its own, so its routes are roots. What no file of the class can say is added by the caller:
 * the global prefix (`app.setGlobalPrefix('api')`) and URI versioning (`app.enableVersioning`),
 * which are set once in `main.ts`.
 */
export interface NestSettings {
  /** From `app.setGlobalPrefix('api')`. */
  globalPrefix?: string;
  /** From `app.enableVersioning({ type: VersioningType.URI })`: the prefix before the version (`v` by default). */
  uriVersionPrefix?: string;
}

const VERBS: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Delete: 'DELETE',
  Patch: 'PATCH',
  Options: 'OPTIONS',
  Head: 'HEAD',
  All: 'ALL',
};

const NO_HANDLERS: Handlers = {
  validators: [],
  reads: { statuses: [], headers: [], bodyFields: [], responseFields: [], requiredFields: [] },
  functions: [],
  imported: [],
};

/** The settings `main.ts` gives the whole app, read from any file of the package. */
export function nestSettingsOf(sf: ts.SourceFile, consts?: Constants): NestSettings {
  const settings: NestSettings = {};
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      if (name === 'setGlobalPrefix') {
        const prefix = literal(node.arguments[0], consts);
        if (prefix !== undefined) settings.globalPrefix = prefix;
      }
      if (name === 'enableVersioning') {
        const options = node.arguments[0];
        if (options !== undefined && ts.isObjectLiteralExpression(options)) {
          const type = options.properties.find(
            (p): p is ts.PropertyAssignment =>
              ts.isPropertyAssignment(p) && p.name.getText() === 'type',
          );
          if (type !== undefined && /\bURI\b/.test(type.initializer.getText())) {
            const prefix = options.properties.find(
              (p): p is ts.PropertyAssignment =>
                ts.isPropertyAssignment(p) && p.name.getText() === 'prefix',
            );
            settings.uriVersionPrefix =
              prefix === undefined
                ? 'v'
                : prefix.initializer.kind === ts.SyntaxKind.FalseKeyword
                  ? ''
                  : (literal(prefix.initializer) ?? 'v');
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return settings;
}

export function analyseNestFile(
  sf: ts.SourceFile,
  settings: NestSettings,
  consts?: Constants,
): ExpressFile {
  const file: ExpressFile = {
    framework: 'nestjs',
    owners: new Map(),
    routes: [],
    mounts: [],
    middleware: [],
    namedExports: new Map(),
  };
  const { bindings } = collectImports(sf);
  const fromNest = bindings.filter((b) => b.specifier === '@nestjs/common');
  const local = (name: string): Set<string> =>
    new Set(fromNest.filter((b) => b.name === name).map((b) => b.local));
  const controller = local('Controller');
  const version = local('Version');
  const bodyDecorator = local('Body');
  const verbs = new Map<string, string>();
  for (const [name, verb] of Object.entries(VERBS)) for (const l of local(name)) verbs.set(l, verb);
  if (controller.size === 0) return file;

  const decoratorsOf = (node: ts.Node) =>
    (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : []).flatMap((d) =>
      ts.isCallExpression(d.expression) && ts.isIdentifier(d.expression.expression)
        ? [{ name: d.expression.expression.text, args: d.expression.arguments, node: d }]
        : [],
    );

  const versionPath = (v: string | undefined): string =>
    settings.uriVersionPrefix === undefined || v === undefined
      ? ''
      : `${settings.uriVersionPrefix}${v}`;

  for (const cls of sf.statements.filter(ts.isClassDeclaration)) {
    const name = cls.name?.text;
    const head = decoratorsOf(cls).find((d) => controller.has(d.name));
    if (name === undefined || head === undefined) continue;
    // `@Controller('users')`, `@Controller(['a', 'b'])`, `@Controller({ path: 'users', version: '1' })`
    const first = head.args[0];
    let prefixes: string[] = [''];
    let controllerVersion: string | undefined;
    if (first !== undefined && ts.isObjectLiteralExpression(first)) {
      const prop = (key: string) =>
        first.properties.find(
          (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === key,
        )?.initializer;
      const found = paths(prop('path'), consts);
      if (found.length > 0) prefixes = found;
      controllerVersion = literal(prop('version'));
    } else if (first !== undefined) {
      const found = paths(first, consts);
      if (found.length > 0) prefixes = found;
    }
    file.owners.set(name, 'app');
    for (const member of cls.members.filter(ts.isMethodDeclaration)) {
      const decorators = decoratorsOf(member);
      const verb = decorators.find((d) => verbs.has(d.name));
      if (verb === undefined) continue;
      const methodVersion = decorators.find((d) => version.has(d.name));
      const v = literal(methodVersion?.args[0]) ?? controllerVersion;
      const routePaths = verb.args.length === 0 ? [''] : paths(verb.args[0], consts);
      const line = sf.getLineAndCharacterOfPosition(verb.node.getStart(sf)).line + 1;
      // `@Body() dto: CreateDto`: the type the body is declared as. `@Body('field')` is one field, not the whole body.
      const bodyTypes = member.parameters.flatMap((param) =>
        param.type !== undefined &&
        decoratorsOf(param).some((d) => bodyDecorator.has(d.name) && d.args.length === 0)
          ? [param.type]
          : [],
      );
      for (const prefix of prefixes)
        for (const routePath of routePaths)
          file.routes.push({
            owner: name,
            method: verbs.get(verb.name) ?? 'GET',
            path: [versionPath(v), prefix, routePath]
              .map((part) => part.replace(/^\/+|\/+$/g, ''))
              .filter((part) => part !== '')
              .join('/'),
            line,
            handlers: NO_HANDLERS,
            ...(bodyTypes.length > 0 && { bodyTypes }),
          });
    }
  }
  return file;
}
