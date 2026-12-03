import type { ExposedContract } from '../../../../contracts/contract.js';
import {
  EventCollector,
  isEventFamily,
  PAYLOAD_ONLY_DIALECT,
  type EventFamily,
} from '../../../../contracts/events.js';
import { baseName } from '../../../../contracts/paths.js';
import type { ScanProblem } from '../../../../contracts/problems.js';
import type { RepoFiles } from '../../../../contracts/repo-files.js';
import type { ExtractInput } from '../../../../contracts/sdk.js';
import type { NeutralSession } from '../../session.js';
import { FileResolver, isObject, readData } from './resolver.js';
import { avroFields, jsonSchemaFields, looksLikeAvro } from './schema.js';

/** The dialect of an event a repo declares in its config file by pointing at a schema file. */
export const DECLARED_SCHEMA_DIALECT = 'schema-file';

/**
 * Confluent's topic naming (`TopicNameStrategy`): the value schema of topic `orders` is the subject
 * `orders-value`, and repos name its file the same. `-key` schemas describe the key, not the payload.
 */
const VALUE_SCHEMA = /^(.+)-value(?:\.schema)?\.(?:avsc|json)$/;
const KEY_SCHEMA = /^.+-key(?:\.schema)?\.(?:avsc|json)$/;
const MAX_LISTED_IN_PROBLEM = 10;

interface Listed {
  path: string;
  family: EventFamily;
  name: string;
}

/**
 * Avro and JSON Schema files that no AsyncAPI document points at (plan M5, L5). A file the repo's
 * config lists under `extractors.asyncapi.schemas` declares its event, as an AsyncAPI `send` does.
 * A file named for a Kafka topic only lends its fields to an event the repo sends some other way
 * (`PAYLOAD_ONLY_DIALECT`). An `.avsc` file attached to nothing is reported, once per package. Other
 * JSON files are not reported: most JSON Schemas in a repo describe something else.
 */
export async function readSchemaFiles(params: {
  input: ExtractInput;
  repo: RepoFiles;
  options: Readonly<Record<string, unknown>> | undefined;
  session: NeutralSession;
  signal: AbortSignal;
  /** The files AsyncAPI documents of this package point at. */
  referenced: ReadonlySet<string>;
  problems: ScanProblem[];
}): Promise<ExposedContract[]> {
  const { input, repo, session, signal, problems } = params;
  const resolver = new FileResolver(session, repo.files);
  const listed = listedSchemas(params.options, input.package.path, problems);
  const listedPaths = new Set(listed.map((l) => l.path));
  const exposes: ExposedContract[] = [];

  // The config file sits at the root, so the root package's run reads every file it lists.
  if (input.package.path === '.') {
    const declared = new EventCollector(DECLARED_SCHEMA_DIALECT);
    for (const entry of listed) {
      if (signal.aborted) break;
      if (!repo.files.has(entry.path)) {
        problems.push({
          path: input.package.path,
          message: `The config file lists the schema ${entry.path}, which is not in the repo`,
        });
        continue;
      }
      const fields = await fieldsOf(entry.path, session, resolver);
      if (fields === undefined) {
        problems.push({ path: entry.path, message: `Could not read the schema ${entry.path}` });
        continue;
      }
      declared.produce(
        entry.family,
        entry.name,
        { path: entry.path, line: 1 },
        { payload: fields },
      );
    }
    exposes.push(...declared.exposes());
  }

  const named = new EventCollector(PAYLOAD_ONLY_DIALECT);
  const unattached: string[] = [];
  for (const file of input.files) {
    if (signal.aborted) break;
    if (listedPaths.has(file) || params.referenced.has(file)) continue;
    const base = baseName(file);
    const topic = VALUE_SCHEMA.exec(base)?.[1];
    if (topic === undefined) {
      if (base.endsWith('.avsc') && !KEY_SCHEMA.test(base)) unattached.push(file);
      continue;
    }
    const fields = await fieldsOf(file, session, resolver);
    if (fields === undefined || fields.length === 0) {
      problems.push({
        path: file,
        message: `${file} is named for a topic but no fields were read`,
      });
      continue;
    }
    named.produce(
      'kafka',
      topic,
      { path: file, line: 1 },
      { payload: fields, confidence: 'possible' },
    );
  }
  exposes.push(...named.exposes());

  if (unattached.length > 0) {
    const sorted = [...unattached].sort();
    const shown = sorted.slice(0, MAX_LISTED_IN_PROBLEM).join(', ');
    const more = sorted.length - MAX_LISTED_IN_PROBLEM;
    problems.push({
      path: input.package.path,
      message: `${String(sorted.length)} Avro ${sorted.length === 1 ? 'schema is' : 'schemas are'} not linked to an event: ${shown}${more > 0 ? ` and ${String(more)} more` : ''}. Name the file <topic>-value.avsc or list it under extractors.asyncapi.schemas in .cross-repo-ai-review.yml`,
    });
  }
  return exposes;
}

/** The schemas the config lists, checked again here: the config parser does not know families. */
function listedSchemas(
  options: Readonly<Record<string, unknown>> | undefined,
  packagePath: string,
  problems: ScanProblem[],
): Listed[] {
  const raw = options?.['schemas'];
  if (!Array.isArray(raw)) return [];
  const out: Listed[] = [];
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry['path'] !== 'string' || typeof entry['event'] !== 'string')
      continue;
    const at = entry['event'].indexOf(':');
    const family = entry['event'].slice(0, at);
    const name = entry['event'].slice(at + 1);
    if (at < 1 || name === '') continue;
    if (!isEventFamily(family)) {
      // Said once, by the root package's run, which is the one that reads the list.
      if (packagePath === '.')
        problems.push({
          path: packagePath,
          message: `The config file attaches ${entry['path']} to ${family}, which is not an event family the scan knows`,
        });
      continue;
    }
    out.push({ path: entry['path'], family, name });
  }
  return out;
}

/** The fields of an Avro or JSON Schema file, or `undefined` when it cannot be read. */
async function fieldsOf(
  file: string,
  session: NeutralSession,
  resolver: FileResolver,
): Promise<string[] | undefined> {
  const data = await readData(session, file);
  if (data === undefined || data === null) return undefined;
  if (looksLikeAvro(data, file.endsWith('.avsc') ? 'avro' : undefined)) return avroFields(data);
  return jsonSchemaFields(data, resolver.for(file, data));
}
