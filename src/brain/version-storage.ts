import { randomUUID } from 'node:crypto';
import { BSON, MongoServerError, type Db, type Document } from 'mongodb';
import { COLLECTIONS, DOCUMENT_SCHEMA_VERSION, MAX_DOCUMENT_BYTES } from '../db/collections.js';
import {
  BRAIN_SECTIONS,
  brainEntryDocSchema,
  brainVersionDocSchema,
  brainVersionHeaderSchema,
  type BrainSection,
  type BrainVersionDoc,
  type BrainVersionHeader,
} from './documents.js';
import { BrainTooLargeError, BrainVersionIncompleteError } from './errors.js';

/** About how much a batch holds; far below the 16 MB limit so a batch is quick to read and write. */
export const BATCH_BYTES = 4 * 1024 * 1024;
/** Room kept free in a batch document for its own fields. */
const ENTRY_OVERHEAD_BYTES = 64 * 1024;
const MAX_ITEM_BYTES = MAX_DOCUMENT_BYTES - ENTRY_OVERHEAD_BYTES;
const DUPLICATE_KEY = 11000;
/** Clauses per `$or` when reading many versions at once. */
const READ_CHUNK = 100;
const WRITE_OPTIONS = { ignoreUndefined: true } as const;

/** The items of one section, cut into batches in order. Nothing is stored yet. */
export interface Batch {
  section: BrainSection;
  seq: number;
  items: object[];
}

type Content = Pick<BrainVersionDoc, BrainSection>;
type HeaderFields = Omit<BrainVersionHeader, 'writeId' | 'sections'>;

/**
 * Stores brain versions as a header in `brain_versions` plus batches of their large lists in
 * `brain_entries` (architecture: Data model), so a brain's size is not limited by one document.
 *
 * A save inserts the batches first and the header last. The header is the commit point: a
 * version is read only through a header, and a header names the `writeId` of its batches. A
 * crashed writer leaves batches no header points at, and two writers racing for one version
 * number cannot mix their batches, because each reads only its own `writeId`.
 */
export class VersionStorage {
  constructor(
    private readonly db: Db,
    private readonly batchBytes = BATCH_BYTES,
  ) {}

  /** Cuts the lists into batches. Throws `BRAIN_TOO_LARGE`, before any write, for an item that cannot fit. */
  split(content: Content): Batch[] {
    return BRAIN_SECTIONS.flatMap((section) =>
      packItems(content[section], this.batchBytes, (item) => describe(section, item)).map(
        (items, seq) => ({ section, seq, items }),
      ),
    );
  }

  /** The highest stored header of a repo, including a proposed one; the lists are not read. */
  async latestHeader(repoId: string): Promise<BrainVersionHeader | undefined> {
    const doc = await this.versions().findOne({ repoId }, { sort: { version: -1 } });
    return doc === null ? undefined : brainVersionHeaderSchema.parse(doc);
  }

  /** Headers newest first; `before` continues after the lowest version of the previous page. */
  async headers(
    repoId: string,
    options: { before?: number; limit: number },
  ): Promise<BrainVersionHeader[]> {
    const docs = await this.versions()
      .find({ repoId, ...(options.before !== undefined && { version: { $lt: options.before } }) })
      .sort({ version: -1 })
      .limit(options.limit)
      .toArray();
    return docs.map((doc) => brainVersionHeaderSchema.parse(doc));
  }

  /** The highest stored header of a commit with exactly this content, if any. */
  async headerOf(
    repoId: string,
    commitSha: string,
    contentHash: string,
  ): Promise<BrainVersionHeader | undefined> {
    const doc = await this.versions().findOne(
      { repoId, commitSha, contentHash },
      { sort: { version: -1 } },
    );
    return doc === null ? undefined : brainVersionHeaderSchema.parse(doc);
  }

  async count(repoId: string): Promise<number> {
    return this.versions().countDocuments({ repoId });
  }

  async header(repoId: string, version: number): Promise<BrainVersionHeader | undefined> {
    const doc = await this.versions().findOne({ repoId, version });
    return doc === null ? undefined : brainVersionHeaderSchema.parse(doc);
  }

  /**
   * Stores the batches and then commits the header. Returns the header, or undefined when
   * another writer got this version number first (the caller claims the next one).
   */
  async insert(
    fields: HeaderFields,
    batches: readonly Batch[],
    beforeHeader?: () => Promise<void>,
  ): Promise<BrainVersionHeader | undefined> {
    const { repoId, version } = fields;
    const writeId = randomUUID();
    const entries = batches.map((b) => ({
      schemaVersion: DOCUMENT_SCHEMA_VERSION,
      repoId,
      version,
      writeId,
      ...b,
    }));
    for (const entry of entries) assertFits(`A batch of ${entry.section} of ${repoId}`, entry);
    const header = brainVersionHeaderSchema.parse({
      ...fields,
      writeId,
      sections: Object.fromEntries(
        BRAIN_SECTIONS.map((section) => {
          const own = batches.filter((b) => b.section === section);
          return [
            section,
            { items: own.reduce((n, b) => n + b.items.length, 0), batches: own.length },
          ];
        }),
      ),
    });
    assertFits(`Version ${version} of ${repoId}`, header);

    try {
      if (entries.length > 0) await this.entries().insertMany(entries, WRITE_OPTIONS);
      await beforeHeader?.();
      await this.versions().insertOne({ ...header }, WRITE_OPTIONS);
    } catch (error) {
      // Best effort: batches nobody points at are harmless, and the next save of this version
      // number removes them.
      await this.entries()
        .deleteMany({ repoId, version, writeId })
        .catch(() => undefined);
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY && isHeaderKey(error))
        return undefined;
      throw error;
    }
    // The header exists, so every other batch of this version number belongs to a writer that
    // crashed or lost the race.
    await this.entries()
      .deleteMany({ repoId, version, writeId: { $ne: writeId } })
      .catch(() => undefined);
    return header;
  }

  /** Whether every batch the header counts is stored; a damaged version is never reused as a no-op save. */
  async isComplete(header: BrainVersionHeader): Promise<boolean> {
    const expected = BRAIN_SECTIONS.reduce((n, s) => n + header.sections[s].batches, 0);
    const stored = await this.entries().countDocuments({
      repoId: header.repoId,
      version: header.version,
      writeId: header.writeId,
    });
    return stored === expected;
  }

  /** Puts a version back together: its header with every batch. Throws `BRAIN_VERSION_INCOMPLETE` if one is missing. */
  async load(header: BrainVersionHeader): Promise<BrainVersionDoc> {
    const [doc] = await this.loadMany([header]);
    if (doc === undefined) throw new Error('unreachable: one header gives one version');
    return doc;
  }

  /** Several versions with one query per chunk of headers, in the order of `headers`. */
  async loadMany(headers: readonly BrainVersionHeader[]): Promise<BrainVersionDoc[]> {
    const docs = new Map<string, Document[]>();
    for (let i = 0; i < headers.length; i += READ_CHUNK) {
      const chunk = headers.slice(i, i + READ_CHUNK);
      const found = await this.entries()
        .find({
          $or: chunk.map((h) => ({ repoId: h.repoId, version: h.version, writeId: h.writeId })),
        })
        .toArray();
      for (const doc of found) {
        const key = versionKey(doc.repoId as string, doc.version as number);
        docs.set(key, [...(docs.get(key) ?? []), doc]);
      }
    }
    return headers.map((h) => assemble(h, docs.get(versionKey(h.repoId, h.version)) ?? []));
  }

  /**
   * Only some sections of several versions, for readers that need a part of a brain (who
   * exposes what, or what some repos consume) and not the rest. Checked like `loadMany`, for
   * the sections asked for. The result is not a whole version: it has the header's repo and
   * version and just those sections.
   */
  async loadSections<S extends BrainSection>(
    headers: readonly BrainVersionHeader[],
    sections: readonly S[],
  ): Promise<{ header: BrainVersionHeader; content: Pick<BrainVersionDoc, S> }[]> {
    const docs = new Map<string, Document[]>();
    for (let i = 0; i < headers.length; i += READ_CHUNK) {
      const chunk = headers.slice(i, i + READ_CHUNK);
      const found = await this.entries()
        .find({
          $or: chunk.map((h) => ({ repoId: h.repoId, version: h.version, writeId: h.writeId })),
          section: { $in: [...sections] },
        })
        .toArray();
      for (const doc of found) {
        const key = versionKey(doc.repoId as string, doc.version as number);
        docs.set(key, [...(docs.get(key) ?? []), doc]);
      }
    }
    return headers.map((header) => ({
      header,
      content: collect(header, docs.get(versionKey(header.repoId, header.version)) ?? [], sections),
    }));
  }

  private versions() {
    return this.db.collection(COLLECTIONS.brainVersions);
  }

  private entries() {
    return this.db.collection(COLLECTIONS.brainEntries);
  }
}

/** The key of `brain_versions` is the only unique key a header insert can break. */
function isHeaderKey(error: MongoServerError): boolean {
  return error.message.includes(COLLECTIONS.brainVersions);
}

/** Cuts a list into runs of about `maxBytes`, keeping the order; an item larger than that is alone. */
function packItems(
  items: readonly object[],
  maxBytes: number,
  label: (item: object) => string,
): object[][] {
  const batches: object[][] = [];
  let current: object[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = BSON.calculateObjectSize({ item }, WRITE_OPTIONS);
    if (size > MAX_ITEM_BYTES) throw new BrainTooLargeError(label(item), size);
    if (current.length > 0 && bytes + size > maxBytes) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function describe(section: BrainSection, item: object): string {
  const name = 'contractId' in item ? item.contractId : 'name' in item ? item.name : undefined;
  return typeof name === 'string' ? `The ${section} entry ${name}` : `An item of ${section}`;
}

function assertFits(what: string, doc: object): void {
  const bytes = BSON.calculateObjectSize(doc, WRITE_OPTIONS);
  if (bytes > MAX_DOCUMENT_BYTES) throw new BrainTooLargeError(what, bytes);
}

const versionKey = (repoId: string, version: number) => `${repoId}\u0000${String(version)}`;

/** The requested sections of a version, after checking they are exactly what the header counts. */
function collect<S extends BrainSection>(
  header: BrainVersionHeader,
  stored: readonly Document[],
  sections: readonly S[],
): Pick<BrainVersionDoc, S> {
  const { repoId, version } = header;
  const damaged = (detail: string) => new BrainVersionIncompleteError(repoId, version, detail);
  const batches = stored.map((d) => brainEntryDocSchema.parse(d));
  const content: Partial<Record<BrainSection, object[]>> = {};
  for (const section of sections) {
    const own = batches.filter((b) => b.section === section).sort((a, b) => a.seq - b.seq);
    const expected = header.sections[section];
    if (own.length !== expected.batches || own.some((b, i) => b.seq !== i))
      throw damaged(`${section} has ${own.length} of ${expected.batches} batches`);
    const items = own.flatMap((b): object[] => b.items);
    if (items.length !== expected.items)
      throw damaged(`${section} has ${items.length} of ${expected.items} items`);
    content[section] = items;
  }
  // Each batch was parsed by `brainEntryDocSchema`, so its items are the section's stored type.
  return content as Pick<BrainVersionDoc, S>;
}

/** The header and its batches as one version, after checking they are exactly what the header counts. */
function assemble(header: BrainVersionHeader, stored: readonly Document[]): BrainVersionDoc {
  const content = collect(header, stored, BRAIN_SECTIONS);
  // The schema drops what readers do not see: the write id and the section counts.
  return brainVersionDocSchema.parse({ ...header, ...content });
}
