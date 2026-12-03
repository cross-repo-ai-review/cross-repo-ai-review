import { LineCounter, parseDocument, type Document } from 'yaml';
import type { Confidence, ExposedContract } from '../../../../contracts/contract.js';
import { dialectForVersion } from '../../../../contracts/dialects.js';
import { baseName } from '../../../../contracts/paths.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION, type VersionSupport } from '../../../../contracts/sdk.js';
import type { NeutralSession } from '../../session.js';
import { isObject, resolvePointer, shapeOf, type Shape, type ShapeContext } from './shape.js';

// Specs for big APIs pass the 2 MB manifest limit; a spec past this is not worth reading whole.
const MAX_SPEC_BYTES = 10 * 1024 * 1024;
const MAX_OPERATIONS_PER_SPEC = 5_000;
const SPEC_NAME = /^(?:.+[.-])?(?:openapi|swagger)\.(?:ya?ml|json)$/;
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'swagger', range: '>=2.0.0 <3.0.0', dialect: 'swagger-2' },
  { framework: 'openapi', range: '>=3.0.0 <3.2.0', dialect: 'openapi-3' },
];

type Json = Record<string, unknown>;

/**
 * `openapi`: the operations of OpenAPI 3.0 and 3.1 and Swagger 2 specs, as `api-operation`
 * contracts named `METHOD /path` (a spec declares an operation, so it never shares a contract id
 * with a route that `http-node` or `http-python` read from code). Which dialect reads a file
 * follows the `openapi` or `swagger` field in it. Only local `$ref`s are followed: the extractor
 * never leaves the spec file. Specs used to build clients (the consumer side) come later.
 */
export const openapi = defineExtractor<NeutralSession>({
  name: 'openapi',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: () => true,
  async extract(input, { session, signal }) {
    const exposes: ExposedContract[] = [];
    const problems: ScanProblem[] = [];
    for (const file of input.files.filter((f) => SPEC_NAME.test(baseName(f)))) {
      if (signal.aborted) break;
      const text = await session.reader.text(file, MAX_SPEC_BYTES);
      if (text === undefined) continue;
      const read = readSpec(file, text);
      if ('problem' in read) {
        problems.push({ path: file, message: read.problem });
        continue;
      }
      if (read.skip) continue;
      problems.push(...extractSpec(file, read, exposes, signal));
    }
    problems.push(...session.reader.problems.filter((p) => input.files.includes(p.path)));
    return { exposes, consumes: [], problems };
  },
});

interface Spec {
  doc: Json;
  document: Document.Parsed | undefined;
  lines: LineCounter;
  skip: false;
}

function readSpec(file: string, text: string): Spec | { problem: string } | { skip: true } {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines });
  if (document.errors.length === 0) {
    const doc = toData(document);
    if (doc === undefined) return { problem: 'Could not read the spec: too many aliases' };
    if (!isSpec(doc)) return { skip: true };
    return { doc, document, lines, skip: false };
  }
  // JSON with tabs or other YAML-hostile whitespace still parses as JSON; only line numbers are lost.
  if (file.endsWith('.json')) {
    try {
      const doc: unknown = JSON.parse(text);
      if (!isSpec(doc)) return { skip: true };
      return { doc, document: undefined, lines, skip: false };
    } catch {
      // fall through to the YAML error below
    }
  }
  return { problem: `Could not parse the spec: ${document.errors[0]?.message ?? 'invalid'}` };
}

function toData(document: Document.Parsed): Json | undefined {
  try {
    const data: unknown = document.toJS({ maxAliasCount: 100 });
    return isObject(data) ? data : {};
  } catch {
    return undefined;
  }
}

// A file called openapi.yaml that holds something else (a Helm values file) is not a spec.
function isSpec(doc: unknown): doc is Json {
  return (
    isObject(doc) &&
    (typeof doc.openapi === 'string' || typeof doc.swagger === 'string' || doc.swagger === 2) &&
    isObject(doc.paths)
  );
}

function extractSpec(
  file: string,
  spec: Spec,
  exposes: ExposedContract[],
  signal: AbortSignal,
): ScanProblem[] {
  const problems: ScanProblem[] = [];
  const { doc } = spec;
  const choice = dialectOf(doc);
  const confidence: Confidence = choice.confidence;
  if (choice.note !== undefined) problems.push({ path: file, message: choice.note });
  const ctx: ShapeContext = { root: doc, unresolved: new Set() };
  const paths = doc.paths as Json;
  let count = 0;

  for (const route of Object.keys(paths).sort()) {
    const item = paths[route];
    if (!isObject(item) || !route.startsWith('/')) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      if (signal.aborted) return problems;
      if (++count > MAX_OPERATIONS_PER_SPEC) {
        problems.push({
          path: file,
          message: `Read only the first ${MAX_OPERATIONS_PER_SPEC} operations of the spec`,
        });
        return problems;
      }
      exposes.push({
        kind: 'api-operation',
        name: `${method.toUpperCase()} ${route}`,
        location: { path: file, line: lineOf(spec, ['paths', route, method]) },
        // A shape only holds values read from a parsed document, so it is always plain JSON.
        signature: signatureOf(
          doc,
          item,
          operation,
          method,
          route,
          choice.dialect,
          ctx,
        ) as ExposedContract['signature'],
        exposedVia: `openapi:${file}`,
        confidence,
        dialect: choice.dialect,
      });
    }
  }
  if (ctx.unresolved.size > 0) {
    problems.push({
      path: file,
      message: `Not followed ($ref outside this file or missing): ${[...ctx.unresolved].sort().slice(0, 5).join(', ')}`,
    });
  }
  return problems;
}

function dialectOf(doc: Json): { dialect: string; confidence: Confidence; note?: string } {
  const isSwagger = doc.swagger !== undefined;
  const framework = isSwagger ? 'swagger' : 'openapi';
  const raw = String(isSwagger ? doc.swagger : doc.openapi);
  const choice = dialectForVersion(SUPPORTS, framework, raw);
  if (choice !== undefined) return choice;
  return {
    dialect: isSwagger ? 'swagger-2' : 'openapi-3',
    confidence: 'possible',
    note: `${framework} ${raw}: version not recognised`,
  };
}

function lineOf(spec: Spec, keys: readonly string[]): number {
  const node = spec.document?.getIn(keys, true);
  const offset =
    isObject(node) && 'range' in node ? (node.range as number[] | null)?.[0] : undefined;
  return offset === undefined ? 1 : spec.lines.linePos(offset).line;
}

function signatureOf(
  doc: Json,
  item: Json,
  operation: Json,
  method: string,
  route: string,
  dialect: string,
  ctx: ShapeContext,
): Shape {
  const swagger = dialect === 'swagger-2';
  const consumes = stringList(operation.consumes ?? doc.consumes);
  const produces = stringList(operation.produces ?? doc.produces);
  const all = parameters(item, operation, ctx);

  const signature: Shape = { method: method.toUpperCase(), path: route };
  if (typeof operation.operationId === 'string') signature.operationId = operation.operationId;
  if (operation.deprecated === true) signature.deprecated = true;
  const servers = swagger ? swaggerServers(doc) : openapiServers(doc);
  if (servers.length > 0) signature.servers = servers;

  const request: Shape[] = [];
  let body: Shape | undefined;
  for (const p of all) {
    if (swagger && p.in === 'body') body = swaggerBody(p, consumes, ctx);
    else request.push(parameterShape(p, ctx));
  }
  request.sort((a, b) => key(a).localeCompare(key(b)));
  signature.parameters = request;

  const requestBody = swagger ? body : openapiBody(operation.requestBody, ctx);
  if (requestBody !== undefined) signature.requestBody = requestBody;
  signature.responses = responses(operation.responses, swagger ? produces : undefined, ctx);
  return signature;
}

const key = (p: Shape) => `${String(p.in)}:${String(p.name)}`;

// Operation parameters replace path-level ones with the same name and location.
function parameters(item: Json, operation: Json, ctx: ShapeContext): Json[] {
  const byKey = new Map<string, Json>();
  for (const list of [item.parameters, operation.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const p = deref(entry, ctx);
      if (p === undefined || typeof p.name !== 'string' || typeof p.in !== 'string') continue;
      byKey.set(`${p.in}:${p.name}`, p);
    }
  }
  return [...byKey.values()];
}

function deref(value: unknown, ctx: ShapeContext): Json | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.$ref !== 'string') return value;
  const target = resolvePointer(ctx.root, value.$ref);
  if (isObject(target)) return target;
  ctx.unresolved.add(value.$ref);
  return undefined;
}

function parameterShape(p: Json, ctx: ShapeContext): Shape {
  const out: Shape = { name: p.name, in: p.in, required: p.in === 'path' || p.required === true };
  // OpenAPI 3 nests the type under `schema`; Swagger 2 puts it on the parameter itself.
  const type = isObject(p.schema) ? shapeOf(p.schema, ctx) : shapeOf(p, ctx);
  if (type !== undefined) out.type = type;
  return out;
}

function swaggerBody(p: Json, consumes: string[], ctx: ShapeContext): Shape {
  const out: Shape = { required: p.required === true, contentTypes: consumes };
  const schema = shapeOf(p.schema, ctx);
  if (schema !== undefined) out.schema = schema;
  return out;
}

function openapiBody(value: unknown, ctx: ShapeContext): Shape | undefined {
  const body = deref(value, ctx);
  if (body === undefined) return undefined;
  const out: Shape = { required: body.required === true };
  Object.assign(out, content(body.content, ctx));
  return out;
}

// Content types are listed sorted; the schema is the first one's, as bodies rarely differ by type.
function content(value: unknown, ctx: ShapeContext): Shape {
  if (!isObject(value)) return { contentTypes: [] };
  const types = Object.keys(value).sort();
  const first = types[0] === undefined ? undefined : value[types[0]];
  const schema = isObject(first) ? shapeOf(first.schema, ctx) : undefined;
  return schema === undefined ? { contentTypes: types } : { contentTypes: types, schema };
}

function responses(
  value: unknown,
  produces: string[] | undefined,
  ctx: ShapeContext,
): Record<string, Shape> {
  const out: Record<string, Shape> = {};
  if (!isObject(value)) return out;
  for (const status of Object.keys(value).sort()) {
    const response = deref(value[status], ctx);
    if (response === undefined) continue;
    if (produces === undefined) {
      out[status] = content(response.content, ctx);
      continue;
    }
    const schema = shapeOf(response.schema, ctx);
    out[status] =
      schema === undefined ? { contentTypes: produces } : { contentTypes: produces, schema };
  }
  return out;
}

function openapiServers(doc: Json): string[] {
  if (!Array.isArray(doc.servers)) return [];
  return doc.servers.flatMap((s) => (isObject(s) && typeof s.url === 'string' ? [s.url] : []));
}

function swaggerServers(doc: Json): string[] {
  const host = typeof doc.host === 'string' ? doc.host : '';
  const basePath = typeof doc.basePath === 'string' ? doc.basePath : '';
  if (host === '' && basePath === '') return [];
  const schemes = stringList(doc.schemes);
  if (host === '') return [basePath];
  return (schemes.length > 0 ? schemes : ['https']).map((s) => `${s}://${host}${basePath}`);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}
