import { z } from 'zod';
import { DOCUMENT_SCHEMA_VERSION } from '../db/collections.js';
import { consumedContractSchema, exposedContractSchema } from '../extractors/contracts/contract.js';
import { repoIdSchema } from '../lib/repo-id.js';

/**
 * Stored documents (architecture: Data model). Every read is validated against these, so a
 * document written by an older or broken writer is rejected rather than half-understood.
 * Unknown top-level fields (such as `_id`) are dropped on read.
 */

const id = z.string().min(1).max(500);
const versionMap = z.record(z.string(), z.string());

/** The id of a git-host adapter. */
export const HOST_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** The host of repos registered without an adapter, by development tooling. */
export const LOCAL_HOST = 'local';

export const stackSchema = z.object({
  packages: z.array(
    z.object({
      path: z.string(),
      languages: z.array(z.string()),
      runtimes: z.array(z.string()),
      frameworks: z.array(z.string()),
      bundler: z.string().optional(),
      federation: z.string().optional(),
      packageManager: z.string().optional(),
      extractors: z.array(z.string()),
    }),
  ),
  unsupported: z.array(z.string()),
});

export const BRAIN_STATES = ['fresh', 'updating', 'stale'] as const;
export type BrainState = (typeof BRAIN_STATES)[number];

/**
 * The control record of one repo's brain (architecture: Brain lock and versioning). It holds the
 * pointer to the current version and the writer lock; the versions themselves are insert-only.
 */
export const brainDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  repoId: repoIdSchema,
  /** The committed version readers use; 0 before the first scan completes. */
  currentVersion: z.number().int().min(0),
  /** The commit the current version was scanned from. */
  commitSha: z.string().nullable(),
  state: z.enum(BRAIN_STATES),
  lockOwner: z.string().nullable(),
  lockExpiresAt: z.date().nullable(),
  /** The commit a running or failed update is working towards. */
  targetSha: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const repoDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  repoId: repoIdSchema,
  /**
   * The git-host adapter that clones and reads this repo (`github`), or `local` for repos
   * registered by development tooling from a path or a URL without an adapter.
   */
  host: z.string().regex(HOST_ID_PATTERN).default(LOCAL_HOST),
  /** A clone URL or, for local scans, a path. */
  gitUrl: z.string().min(1).max(2_000),
  trackedBranch: z.string().min(1).max(500),
  /**
   * Where the repo's review prompt is, when it has one (architecture: Review prompt). Absent
   * means the repo review is skipped.
   */
  reviewPromptUrl: z.string().min(1).max(2_048).optional(),
  /** The stack detected by the latest saved scan. */
  stack: stackSchema.optional(),
  /** Hash of the effective `.cross-repo-ai-review.yml` (M2). */
  configHash: z.string().optional(),
  enabled: z.boolean(),
  /** When true, no code of this repo goes to an external model provider (architecture: Security). */
  localOnly: z.boolean().default(false),
  /**
   * When an admin deleted the repo. It is kept, hidden from every list and every answer, until it
   * is restored or purged (at once, or by the nightly clean-up after `retention.deletedRepoDays`).
   */
  deletedAt: z.date().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

const fileClassCountsSchema = z.object({
  production: z.number().int().min(0),
  test: z.number().int().min(0),
  story: z.number().int().min(0),
  e2e: z.number().int().min(0),
});

const storedExposedSchema = exposedContractSchema.extend({
  contractId: id,
  signatureHash: z.string(),
  packagePath: z.string(),
  producedBy: z.string(),
});

const storedConsumedSchema = consumedContractSchema.extend({
  packagePath: z.string(),
  producedBy: z.string(),
});

const storedProblemSchema = z.object({ path: z.string(), message: z.string() });

/**
 * One immutable snapshot of what a repo's own code proves, as readers see it: the header and
 * its entries put back together (see `brainVersionHeaderSchema`). Links to other repos are not
 * stored: they change when another repo changes, so they live in `reverse_index`.
 */
export const brainVersionDocSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  repoId: repoIdSchema,
  version: z.number().int().min(1),
  commitSha: z.string().min(1).max(100),
  stack: stackSchema,
  exposes: z.array(storedExposedSchema),
  consumes: z.array(storedConsumedSchema),
  problems: z.array(storedProblemSchema),
  extractorVersions: versionMap,
  parserVersions: versionMap,
  /**
   * When the scan of this commit was first asked for (its `scan_jobs` record). It orders commits by
   * push: a scan asked for before the current version's is not made current. Absent on versions
   * saved before it was recorded, and for scans with no job (`pnpm scan:local`).
   */
  requestedAt: z.date().optional(),
  /**
   * How many of the repo's files are production code, tests, stories and end-to-end suites.
   * Absent on versions saved before it was recorded; readers must not assume it.
   */
  fileClasses: fileClassCountsSchema.optional(),
  /**
   * Directories the repo's own configuration names for end-to-end tests (Playwright's
   * `testDir`), repo-relative. Files under them count as end-to-end. Absent when there are none,
   * so a repo without such a config keeps the content hash it had.
   */
  e2eDirs: z.array(z.string().min(1).max(500)).max(50).optional(),
  /**
   * How the repo says others reach it (`identity` in its config file at the scanned commit):
   * base URLs, base URL environment variables, databases, a federation name. Absent when it
   * declares none, so a repo without one keeps the content hash it had.
   */
  identity: z
    .object({
      federationName: z.string().min(1).max(200).optional(),
      urls: z.array(z.string().min(1).max(500)).max(100),
      envVars: z.array(z.string().min(1).max(200)).max(100),
      databases: z.array(z.string().min(1).max(200)).max(100),
    })
    .optional(),
  /**
   * How many of the code files the scan was given it read fully (see `ScanCoverage`). Absent on
   * versions saved before it was recorded; readers must not assume it.
   */
  scanCoverage: z
    .object({ files: z.number().int().min(0), notFullyRead: z.number().int().min(0) })
    .optional(),
  /**
   * The name index of this version (`name_index`) stopped at its cap, so a name
   * search in it may miss places. Absent when it did not, and on versions saved before it.
   */
  namesCut: z.literal(true).optional(),
  /** Hash of everything above but the version, so saving the same scan twice is a no-op. */
  contentHash: z.string(),
  scannedAt: z.date(),
});

/** The parts of a brain version that can be large; each is stored as a series of batches. */
export const BRAIN_SECTIONS = ['exposes', 'consumes', 'problems'] as const;
export type BrainSection = (typeof BRAIN_SECTIONS)[number];

const sectionCountSchema = z.object({
  /** How many items the section holds in all, to detect a lost or short batch on read. */
  items: z.number().int().min(0),
  batches: z.number().int().min(0),
});

/**
 * What `brain_versions` stores (architecture: Data model): everything about a version except
 * the large lists, which live in `brain_entries`. Inserting the header is the commit point of
 * a save, so a header always points at a complete set of entries; the header and its entries
 * are insert-only.
 */
export const brainVersionHeaderSchema = brainVersionDocSchema
  .omit({ exposes: true, consumes: true, problems: true })
  .extend({
    /** Which write the entries belong to; entries of a crashed or losing writer are ignored. */
    writeId: z.string().min(1),
    sections: z.object({
      exposes: sectionCountSchema,
      consumes: sectionCountSchema,
      problems: sectionCountSchema,
    }),
  });

const entryBase = {
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  repoId: repoIdSchema,
  version: z.number().int().min(1),
  writeId: z.string().min(1),
  /** Position of the batch within its section, from 0. */
  seq: z.number().int().min(0),
};

/** One batch of items of a brain version, small enough to sit well under the 16 MB limit. */
export const brainEntryDocSchema = z.discriminatedUnion('section', [
  z.object({
    ...entryBase,
    section: z.literal('exposes'),
    items: z.array(storedExposedSchema),
  }),
  z.object({
    ...entryBase,
    section: z.literal('consumes'),
    items: z.array(storedConsumedSchema),
  }),
  z.object({
    ...entryBase,
    section: z.literal('problems'),
    items: z.array(storedProblemSchema),
  }),
]);

export const reverseIndexConsumerSchema = storedConsumedSchema.extend({
  repo: repoIdSchema,
  /** The consumer's brain version the link was built from. */
  version: z.number().int().min(1),
  inRange: z.boolean().optional(),
  range: z.string().optional(),
  /**
   * Contracts of this consumer repo (same package) that are exposed from a file where these
   * uses are, so a change to what is used may reach whoever uses them: the edges of the
   * transitive index. Absent when there are none. Only files that ship count.
   */
  wraps: z.array(id).optional(),
});

/**
 * One bucket of "who uses me": the uses of one contract by one consumer repo. A popular
 * contract has a bucket per repo that uses it, so no document grows with the number of repos,
 * and a repo changing rewrites only its own buckets (architecture: Data model).
 */
export const reverseIndexDocSchema = z
  .object({
    schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
    contractId: id,
    /** The repo whose uses this bucket holds; with `contractId` it is the key. */
    consumerRepo: repoIdSchema,
    providerRepo: repoIdSchema,
    /** The provider's brain version the contract was read from. */
    providerVersion: z.number().int().min(1),
    kind: exposedContractSchema.shape.kind,
    /** Only `consumerRepo`'s uses of the contract. */
    consumers: z.array(reverseIndexConsumerSchema).min(1),
    /**
     * The brain versions this bucket was built from: the provider's and the consumer's. Narrower
     * than the whole index on purpose, so an unrelated repo changing never rewrites it.
     */
    builtFromVersions: z.record(z.string(), z.number().int().min(1)),
    /** Hash of everything above but `builtAt`; the updater rewrites a bucket only when it moves. */
    entryHash: z.string().optional(),
    /** When this bucket was last written. */
    builtAt: z.date(),
  })
  .refine((doc) => doc.consumers.every((c) => c.repo === doc.consumerRepo), {
    message: 'a bucket holds the uses of one consumer repo only',
  });

/** What the index knows about one repo after the pass that last changed it (the Setup link report). */
export const linkReportSchema = z.object({
  repoId: repoIdSchema,
  version: z.number().int().min(1),
  /** Tracked repos this repo uses something from. */
  uses: z.array(z.string()),
  /** Tracked repos that use something this repo provides. */
  usedBy: z.array(z.string()),
  /** This repo's references by outcome. `external` ones are third-party or in untracked repos. */
  references: z.object({
    linked: z.number().int().min(0),
    missing: z.number().int().min(0),
    external: z.number().int().min(0),
  }),
  /** Federation remotes this repo loads that no tracked repo provides. */
  unresolvedRemotes: z.array(z.string()),
});

/**
 * Where the reverse index stands, and the lock of the one updater allowed to change it. Pending
 * work is `requested > served`: a request is counted before the updater reads anything, so a
 * change that lands while a pass runs is never lost.
 */
export const indexStateSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  requested: z.number().int().min(0),
  served: z.number().int().min(0),
  /** The brain version of every repo the index entries were last computed from. */
  builtFromVersions: z.record(z.string(), z.number().int().min(1)),
  lockOwner: z.string().nullable(),
  lockExpiresAt: z.date().nullable(),
  /** The link report of every tracked repo, as of the last pass that computed entries. */
  reports: z.record(z.string(), linkReportSchema),
  updatedAt: z.date(),
});

export type BrainDoc = z.infer<typeof brainDocSchema>;
export type RepoDoc = z.infer<typeof repoDocSchema>;
export type BrainVersionDoc = z.infer<typeof brainVersionDocSchema>;
export type BrainVersionHeader = z.infer<typeof brainVersionHeaderSchema>;
export type BrainEntryDoc = z.infer<typeof brainEntryDocSchema>;
export type ReverseIndexConsumer = z.infer<typeof reverseIndexConsumerSchema>;
export type ReverseIndexDoc = z.infer<typeof reverseIndexDocSchema>;
/** Every consumer of one contract, the buckets of the contract put back together for readers. */
export type ReverseIndexEntry = Omit<ReverseIndexDoc, 'consumerRepo' | 'entryHash' | 'builtAt'>;
export type LinkReport = z.infer<typeof linkReportSchema>;
export type IndexState = z.infer<typeof indexStateSchema>;
