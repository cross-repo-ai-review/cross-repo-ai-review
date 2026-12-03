import type { Fetch } from './http.js';
import { createAgentCliProvider } from './agent-cli.js';
import { createAnthropicProvider } from './anthropic.js';
import { createOpenAiCompatibleProvider } from './openai-compatible.js';
import type { ModelProvider, ProviderConfig } from './types.js';

export * from './types.js';
export { completeStructured } from './structured.js';

/** Builds the adapter for a validated config. */
export function createProvider(config: ProviderConfig, doFetch?: Fetch): ModelProvider {
  switch (config.type) {
    case 'openai-compatible':
      return createOpenAiCompatibleProvider(config, doFetch);
    case 'anthropic':
      return createAnthropicProvider(config, doFetch);
    case 'agent-cli':
      return createAgentCliProvider(config);
  }
}
