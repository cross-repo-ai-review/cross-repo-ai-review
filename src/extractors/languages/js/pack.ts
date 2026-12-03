import { defineLanguagePack, SDK_VERSION } from '../../contracts/sdk.js';
import { JS_LANGUAGE_EXTENSIONS, jsDetection } from './detection/analyse.js';
import { microFrontendRuntime } from './extractors/micro-frontend/index.js';
import { moduleFederation } from './extractors/federation/index.js';
import { browserSharedState } from './extractors/browser-state/index.js';
import { trpc } from './extractors/trpc/index.js';
import { jsGraphql } from './extractors/graphql/index.js';
import { jsEvents } from './extractors/events/index.js';
import { jsDbSchema } from './extractors/db-schema/index.js';
import { jsEnvConfig } from './extractors/env-config/index.js';
import { httpClient } from './extractors/http-client/index.js';
import { httpNode } from './extractors/http-node/index.js';
import { jsModules } from './extractors/modules/index.js';
import { npmPackage } from './extractors/npm-package/index.js';
import { angular } from './extractors/angular/index.js';
import { react } from './extractors/react/index.js';
import { svelte } from './extractors/svelte/index.js';
import { vue } from './extractors/vue/index.js';
import { webComponents } from './extractors/web-components/index.js';
import { typescriptAdapter } from './parse/adapter.js';
import { playwrightTestDirs } from './config/playwright.js';
import { JS_FILE_CLASSES } from './file-classes.js';
import { createJsSession, type JsSession } from './session.js';

/**
 * JavaScript and TypeScript, including JSX and single-file components. Its M1 extractors are
 * `js-modules`, `react`, `module-federation` and `npm-package`; more follow in M2.
 */
export const jsPack = defineLanguagePack<JsSession>({
  id: 'js',
  version: '1.0.0',
  sdkVersion: SDK_VERSION,
  languages: ['javascript', 'typescript'],
  extensions: Object.keys(JS_LANGUAGE_EXTENSIONS),
  detection: jsDetection,
  parsers: [typescriptAdapter],
  fileClasses: JS_FILE_CLASSES,
  e2eDirs: playwrightTestDirs,
  extractors: [
    jsModules,
    react,
    vue,
    svelte,
    angular,
    webComponents,
    moduleFederation,
    microFrontendRuntime,
    npmPackage,
    httpNode,
    httpClient,
    jsEnvConfig,
    jsDbSchema,
    jsEvents,
    jsGraphql,
    trpc,
    browserSharedState,
  ],
  createSession: createJsSession,
});
