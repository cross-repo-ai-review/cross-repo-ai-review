import {
  matchFileRules,
  type PackageAnalysis,
  type RepoPackage,
} from '../../contracts/detection.js';
import type { FileClassRule } from '../../contracts/file-class.js';
import { defineLanguagePack, SDK_VERSION } from '../../contracts/sdk.js';
import { asyncapi } from './extractors/asyncapi/index.js';
import { graphqlFiles } from './extractors/graphql/index.js';
import { dbSchemaSql } from './extractors/db-schema/index.js';
import { envConfig } from './extractors/env-config/index.js';
import { openapi } from './extractors/openapi/index.js';
import { NEUTRAL_FILE_RULES } from './rules.js';
import { createNeutralSession, type NeutralSession } from './session.js';

// `tests/` is shared by every language, so it belongs to no language pack.
const NEUTRAL_FILE_CLASSES: readonly FileClassRule[] = [
  { fileClass: 'test', pattern: /(?:^|\/)tests\// },
];

/**
 * File formats that belong to no language: OpenAPI specs, deployment files, Terraform.
 * `openapi` is the first extractor, and sql, env-config and graphql follow in M5.
 */
export const neutralPack = defineLanguagePack<NeutralSession>({
  id: 'neutral',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  languages: [],
  extensions: [],
  parsers: [],
  fileClasses: NEUTRAL_FILE_CLASSES,
  extractors: [openapi, asyncapi, envConfig, dbSchemaSql, graphqlFiles],
  createSession: createNeutralSession,
  detection: {
    analyse(pkg: RepoPackage): Promise<PackageAnalysis | undefined> {
      const detections = matchFileRules(NEUTRAL_FILE_RULES, pkg.files);
      if (detections.length === 0) return Promise.resolve(undefined);
      return Promise.resolve({
        languages: [],
        detections,
        applicable: [...new Set(detections.flatMap((d) => d.extractors))],
        runtimes: [],
      });
    },
  },
});
