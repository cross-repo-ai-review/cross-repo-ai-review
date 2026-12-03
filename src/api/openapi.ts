import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { registerAuthPaths } from './auth/openapi.js';
import { registerPlatformSettingsPaths } from './platform-settings/openapi.js';
import { registerRepoConfigPaths } from './repo-config/openapi.js';
import { registerSystemPaths } from './system/openapi.js';
import { registerGitHubAppPaths } from './settings/github-app-openapi.js';
import { registerSettingsPaths } from './settings/openapi.js';
import { registerUsersPaths } from './users/openapi.js';
import { registerConsumersPaths } from './consumers/openapi.js';
import { registerHealthPaths } from './health/openapi.js';
import { registerHubPaths } from './hub/openapi.js';
import { registerAnalyticsPaths } from './analytics/openapi.js';
import { registerProvidersPaths } from './providers/openapi.js';
import { registerNoticesPaths } from './notices/openapi.js';
import { registerReposPaths } from './repos/openapi.js';
import { errorResponseSchema } from './schemas/error.js';

// The UI's client is generated from this spec. Bump on every API change; a breaking
// change needs a major bump and a changelog entry (CLAUDE.md: API rules).
export const API_VERSION = '0.56.0';

export function buildOpenApiDocument(): ReturnType<OpenApiGeneratorV31['generateDocument']> {
  const registry = new OpenAPIRegistry();
  registry.register('ErrorResponse', errorResponseSchema);
  registerHealthPaths(registry);
  registerConsumersPaths(registry);
  registerReposPaths(registry);
  registerHubPaths(registry);
  registerAuthPaths(registry);
  registerSettingsPaths(registry);
  registerGitHubAppPaths(registry);
  registerPlatformSettingsPaths(registry);
  registerRepoConfigPaths(registry);
  registerSystemPaths(registry);
  registerUsersPaths(registry);
  registerProvidersPaths(registry);
  registerNoticesPaths(registry);
  registerAnalyticsPaths(registry);

  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Cross-Repo AI Review hub API',
      version: API_VERSION,
      license: { name: 'MIT', identifier: 'MIT' },
    },
  });
}
