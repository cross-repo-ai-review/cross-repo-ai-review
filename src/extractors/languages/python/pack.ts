import { defineLanguagePack, SDK_VERSION } from '../../contracts/sdk.js';
import { PYTHON_FILE_CLASSES } from './file-classes.js';
import { pythonDetection } from './detection/analyse.js';
import { pythonDbSchema } from './extractors/db-schema/index.js';
import { pythonEvents } from './extractors/events/index.js';
import { pythonGraphql } from './extractors/graphql/index.js';
import { pythonModules } from './extractors/python-modules/index.js';
import { pythonPackage } from './extractors/python-package/index.js';
import { pythonEnvConfig } from './extractors/env-config/index.js';
import { pythonHttpClient } from './extractors/http-client/index.js';
import { httpPython } from './extractors/http-python/index.js';
import { pythonParser } from './parser.js';
import { createPythonSession, type PythonSession } from './session.js';

/**

 * Python: detection, the `ast` parser, which the host runs in a sidecar process (`toolchains/python/`), and the
 * `http-python` extractor. More Python extractors follow.
 */
export const pythonPack = defineLanguagePack<PythonSession>({
  id: 'python',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  languages: ['python'],
  extensions: ['.py'],
  detection: pythonDetection,
  parsers: [pythonParser],
  fileClasses: PYTHON_FILE_CLASSES,
  extractors: [
    httpPython,
    pythonHttpClient,
    pythonEnvConfig,
    pythonDbSchema,
    pythonPackage,
    pythonModules,
    pythonEvents,
    pythonGraphql,
  ],
  createSession: createPythonSession,
});
