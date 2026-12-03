import { LineCounter, parseDocument, type Document } from 'yaml';
import type { EventFamily } from '../../../../contracts/events.js';
import { EventCollector } from '../../../../contracts/events.js';
import { dialectForVersion } from '../../../../contracts/dialects.js';
import { baseName } from '../../../../contracts/paths.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import { defineExtractor, SDK_VERSION, type VersionSupport } from '../../../../contracts/sdk.js';
import type { NeutralSession } from '../../session.js';
import { FileResolver, isObject, MAX_SPEC_BYTES, pointer } from './resolver.js';
import { avroFields, jsonSchemaFields, looksLikeAvro } from './schema.js';
import { readSchemaFiles } from './schema-files.js';

export const ASYNCAPI_FILE = /^(?:.+[.-])?asyncapi\.(?:ya?ml|json)$/;

const SUPPORTS: readonly VersionSupport[] = [
  { framework: 'asyncapi', range: '>=2.0.0 <3.0.0', dialect: 'asyncapi-2' },
  { framework: 'asyncapi', range: '>=3.0.0 <4.0.0', dialect: 'asyncapi-3' },
];

/** The broker family an AsyncAPI protocol (or binding name) stands for. */
const FAMILIES: Readonly<Record<string, EventFamily>> = {
  kafka: 'kafka',
  'kafka-secure': 'kafka',
  amqp: 'amqp',
  amqps: 'amqp',
  mqtt: 'mqtt',
  mqtts: 'mqtt',
  nats: 'nats',
  sns: 'sns',
  sqs: 'sqs',
  redis: 'redis',
  googlepubsub: 'pubsub',
};

type Json = Record<string, unknown>;

/**
 * `asyncapi`: the events an AsyncAPI 2 or 3 document says its application sends and receives, as
 * `event` contracts `family:name` (what is sent, with the fields of its payload) and uses of the
 * same (what is received), the same as the broker clients in code give, so the linker matches them.
 * The family is the protocol of the server a channel is on (or its binding), and the name is the
 * channel's address (the `kafka` binding's `topic`, else the channel). A payload is a JSON Schema
 * or an Avro schema, written in the document, in `components`, or in a file of the repo it points
 * at. In AsyncAPI 2 the words are the other way round, as the specification has it: `subscribe` is
 * what the application sends and `publish` what it receives. Avro and JSON Schema files that no
 * document points at are attached to an event by their name or by the repo's config file
 * (`schema-files.ts`).
 */
export const asyncapi = defineExtractor<NeutralSession>({
  name: 'asyncapi',
  version: '1.1.0',
  sdkVersion: SDK_VERSION,
  supports: SUPPORTS,
  detect: () => true,
  async extract(input, { repo, session, signal, options }) {
    const problems: ScanProblem[] = [];
    const exposes: ReturnType<EventCollector['exposes']> = [];
    const consumes: ReturnType<EventCollector['consumes']> = [];
    const repoFiles = new Set(input.files);
    const referenced = new Set<string>();
    for (const file of input.files.filter((f) => ASYNCAPI_FILE.test(baseName(f)))) {
      if (signal.aborted) break;
      const text = await session.reader.text(file, MAX_SPEC_BYTES);
      if (text === undefined) continue;
      const lines = new LineCounter();
      const document = parseDocument(text, { lineCounter: lines });
      if (document.errors.length > 0) {
        problems.push({
          path: file,
          message: `Could not parse the AsyncAPI file: ${document.errors[0]?.message ?? 'invalid'}`,
        });
        continue;
      }
      let data: unknown;
      try {
        data = document.toJS({ maxAliasCount: 100 });
      } catch {
        problems.push({
          path: file,
          message: 'Could not read the AsyncAPI file: too many aliases',
        });
        continue;
      }
      if (!isObject(data) || typeof data['asyncapi'] !== 'string') continue;
      const choice = dialectForVersion(SUPPORTS, 'asyncapi', data['asyncapi']);
      if (choice === undefined) continue;
      if (choice.note !== undefined) problems.push({ path: file, message: choice.note });
      const events = new EventCollector(choice.dialect);
      await readSpec({
        file,
        data,
        document,
        lines,
        events,
        problems,
        session,
        repoFiles,
        referenced,
        version: choice.dialect === 'asyncapi-3' ? 3 : 2,
      });
      exposes.push(
        ...events
          .exposes()
          .map((e) =>
            choice.confidence === 'possible' ? { ...e, confidence: 'possible' as const } : e,
          ),
      );
      consumes.push(...events.consumes());
    }
    const schemas = await readSchemaFiles({
      input,
      repo,
      options,
      session,
      signal,
      referenced,
      problems,
    });
    exposes.push(...schemas);
    problems.push(...session.reader.problems.filter((p) => input.files.includes(p.path)));
    return { exposes, consumes, problems };
  },
});

interface Context {
  file: string;
  data: Json;
  document: Document.Parsed;
  lines: LineCounter;
  events: EventCollector;
  problems: ScanProblem[];
  session: NeutralSession;
  repoFiles: ReadonlySet<string>;
  /** Filled with the repo files the document's payloads point at. */
  referenced: Set<string>;
  version: 2 | 3;
}

async function readSpec(ctx: Context): Promise<void> {
  const { data } = ctx;
  const channels = isObject(data['channels']) ? data['channels'] : {};
  const servers = isObject(data['servers']) ? data['servers'] : {};
  const unsupported = new Set<string>();
  const protocolOf = (server: unknown): EventFamily | undefined => {
    const protocol =
      isObject(server) && typeof server['protocol'] === 'string'
        ? server['protocol'].toLowerCase()
        : undefined;
    if (protocol === undefined) return undefined;
    const family = FAMILIES[protocol];
    if (family === undefined) unsupported.add(protocol);
    return family;
  };
  const lineOf = (path: (string | number)[]): number => {
    const node = ctx.document.getIn(path, true);
    const range = isObject(node) && 'range' in node ? (node.range as number[] | null) : null;
    return range?.[0] === undefined ? 1 : ctx.lines.linePos(range[0]).line;
  };

  /** The families a channel is on: its bindings, else its servers, else every server of the document. */
  const familiesOf = (channel: Json): EventFamily[] => {
    const bound = isObject(channel['bindings'])
      ? Object.keys(channel['bindings']).flatMap((k) => FAMILIES[k.toLowerCase()] ?? [])
      : [];
    if (bound.length > 0) return [...new Set(bound)];
    const named = Array.isArray(channel['servers'])
      ? channel['servers'].flatMap((s) => {
          const name =
            typeof s === 'string'
              ? s
              : isObject(s) && typeof s['$ref'] === 'string'
                ? s['$ref'].split('/').pop()
                : undefined;
          return name === undefined ? [] : [servers[name]];
        })
      : Object.values(servers);
    return [...new Set(named.flatMap((s) => protocolOf(s) ?? []))];
  };
  const nameOf = (key: string, channel: Json): string => {
    const kafka =
      isObject(channel['bindings']) && isObject(channel['bindings']['kafka'])
        ? channel['bindings']['kafka']['topic']
        : undefined;
    if (typeof kafka === 'string' && kafka !== '') return kafka;
    if (ctx.version === 3 && typeof channel['address'] === 'string' && channel['address'] !== '')
      return channel['address'];
    return key;
  };

  // The files a payload points at, read once each.
  const files = new FileResolver(ctx.session, ctx.repoFiles);
  const root = files.for(ctx.file, data);

  /** The fields of a message, through `$ref`, `oneOf`, a payload in JSON Schema or Avro. */
  const messageFields = async (message: unknown, depth = 0): Promise<string[]> => {
    if (depth > 4 || !isObject(message)) return [];
    if (typeof message['$ref'] === 'string') {
      const target = await root.resolve(message['$ref']);
      return target === undefined ? [] : messageFields(target.schema, depth + 1);
    }
    if (Array.isArray(message['oneOf']))
      return (await Promise.all(message['oneOf'].map((m) => messageFields(m, depth + 1)))).flat();
    const format =
      typeof message['schemaFormat'] === 'string' ? message['schemaFormat'] : undefined;
    let payload: unknown = message['payload'];
    // A payload may itself be a reference to a file of Avro or JSON Schema.
    let resolver = root;
    if (isObject(payload) && typeof payload['$ref'] === 'string') {
      const target = await root.resolve(payload['$ref']);
      if (target === undefined) return [];
      payload = target.schema;
      resolver = target.resolver;
    }
    if (payload === undefined) return [];
    return looksLikeAvro(payload, format)
      ? avroFields(payload)
      : jsonSchemaFields(payload, resolver);
  };

  const sort = (list: string[]) => [...new Set(list)].sort();
  for (const [key, raw] of Object.entries(channels)) {
    if (!isObject(raw)) continue;
    let channel = raw;
    if (typeof raw['$ref'] === 'string') {
      const target = pointer(data, raw['$ref']);
      if (!isObject(target)) continue;
      channel = target;
    }
    const families = familiesOf(channel);
    const name = nameOf(key, channel);
    if (families.length === 0) {
      ctx.problems.push({
        path: ctx.file,
        message: `${ctx.file}:${String(lineOf(['channels', key]))}: channel ${key} has no protocol the scan knows, so its events are not read`,
      });
      continue;
    }
    if (ctx.version === 2) {
      // `subscribe`: the application sends. `publish`: the application receives.
      for (const [operation, sends] of [
        ['subscribe', true],
        ['publish', false],
      ] as const) {
        const op = channel[operation];
        if (!isObject(op)) continue;
        const where = { path: ctx.file, line: lineOf(['channels', key, operation]) };
        const fields = sends ? sort(await messageFields(op['message'])) : [];
        for (const family of families)
          if (sends) ctx.events.produce(family, name, where, { payload: fields });
          else ctx.events.consume(family, name, where);
      }
    }
  }

  if (ctx.version === 3) {
    const operations = isObject(data['operations']) ? data['operations'] : {};
    for (const [id, raw] of Object.entries(operations)) {
      if (!isObject(raw) || (raw['action'] !== 'send' && raw['action'] !== 'receive')) continue;
      const channelRef =
        isObject(raw['channel']) && typeof raw['channel']['$ref'] === 'string'
          ? raw['channel']['$ref']
          : undefined;
      const key = channelRef?.split('/').pop();
      const channel = key === undefined ? undefined : channels[key];
      if (key === undefined || !isObject(channel)) continue;
      const families = familiesOf(channel);
      const name = nameOf(key, channel);
      if (families.length === 0) {
        ctx.problems.push({
          path: ctx.file,
          message: `${ctx.file}:${String(lineOf(['operations', id]))}: channel ${key} has no protocol the scan knows, so its events are not read`,
        });
        continue;
      }
      const where = { path: ctx.file, line: lineOf(['operations', id]) };
      let fields: string[] = [];
      if (raw['action'] === 'send') {
        // The messages the operation lists, else every message of the channel.
        const listed =
          Array.isArray(raw['messages']) && raw['messages'].length > 0
            ? raw['messages']
            : Object.values(isObject(channel['messages']) ? channel['messages'] : {});
        fields = sort((await Promise.all(listed.map((m) => messageFields(m)))).flat());
      }
      for (const family of families)
        if (raw['action'] === 'send') ctx.events.produce(family, name, where, { payload: fields });
        else ctx.events.consume(family, name, where);
    }
  }
  for (const [file, content] of files.read) if (content !== null) ctx.referenced.add(file);
  for (const protocol of [...unsupported].sort())
    ctx.problems.push({
      path: ctx.file,
      message: `The protocol ${protocol} is not one the scan reads events for`,
    });
}
