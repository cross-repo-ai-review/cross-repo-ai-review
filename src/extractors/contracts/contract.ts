import { z } from 'zod';

/**
 * What extractors return, and the core validates before anything is stored. Versioned:
 * within a major `CONTRACT_SCHEMA_VERSION` changes only add optional fields, and readers
 * accept the previous version for one release (architecture: Backward compatibility).
 * Additive changes so far: the optional `usages[].details`.
 */
export const CONTRACT_SCHEMA_VERSION = 1;

/** Contract kinds from the architecture's "Contract kinds" table. */
export const CONTRACT_KINDS = [
  'component',
  'function',
  'class',
  'type',
  'value',
  'federation-module',
  'package',
  'http-endpoint',
  'api-operation',
  'event',
  'db-table',
  'db-column',
  'env-var',
  'config-key',
  'deploy-output',
  'browser-state',
  // Appended, not inserted: the order of the kinds breaks ties when one name has several.
  'micro-frontend-app',
] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];

/** `high`: read directly from code. `possible`: inferred, dynamic, or from an untested version. */
export const CONFIDENCE_LEVELS = ['high', 'possible'] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

const text = (max: number) => z.string().min(1).max(max);

export const locationSchema = z
  .object({
    /** Repo-relative POSIX path; the core checks it is a file in the repo. */
    path: text(1_000),
    line: z.number().int().min(1),
    column: z.number().int().min(1).optional(),
  })
  .strict();

/** Something this repo offers to others: an export, a route, a table, a remote module. */
export const exposedContractSchema = z
  .object({
    kind: z.enum(CONTRACT_KINDS),
    name: text(500),
    location: locationSchema,
    /** The shape consumers depend on (props, parameters, fields); any JSON value. */
    signature: z.json().optional(),
    /** How it is reached when that is not a plain import, e.g. `module-federation:./ui`. */
    exposedVia: text(500).optional(),
    confidence: z.enum(CONFIDENCE_LEVELS),
    /** The dialect that read it, for coverage and like-for-like comparison. */
    dialect: text(100).optional(),
  })
  .strict();

/** Something this repo uses from elsewhere, as written, before the linker resolves it. */
export const consumedContractSchema = z
  .object({
    kind: z.enum(CONTRACT_KINDS),
    reference: z
      .object({
        /** Where it comes from as written: a package, remote, URL template, topic or table. */
        specifier: text(1_000),
        /** What is used from it: an export name, `default`, `*`, an HTTP method, a column. */
        name: text(500),
      })
      .strict(),
    usages: z
      .array(
        z
          .object({
            location: locationSchema,
            snippet: z.string().max(500).optional(),
            /** What this use passes or reads, e.g. `{ props: ['rows'], spreadsProps: true }`. */
            details: z.json().optional(),
          })
          .strict(),
      )
      .min(1),
    confidence: z.enum(CONFIDENCE_LEVELS),
    /** How it was found, e.g. `static-import`, `jsx-usage`, `config`. */
    evidence: text(100),
    dialect: text(100).optional(),
  })
  .strict();

export const extractOutputSchema = z
  .object({
    exposes: z.array(exposedContractSchema),
    consumes: z.array(consumedContractSchema),
    problems: z.array(z.object({ path: z.string(), message: z.string() }).strict()),
  })
  .strict();

export type ExposedContract = z.infer<typeof exposedContractSchema>;
export type ConsumedContract = z.infer<typeof consumedContractSchema>;
export type ValidExtractOutput = z.infer<typeof extractOutputSchema>;
