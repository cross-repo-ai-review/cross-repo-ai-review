import { AppError } from '../../lib/errors.js';

// Packs may import only from `contracts/`, so the shared error base is re-exported here.
export { AppError } from '../../lib/errors.js';

/** A language pack or extractor manifest that breaks the SDK's rules. */
export class PluginDefinitionError extends AppError {
  readonly issues: readonly string[];

  constructor(plugin: string, issues: readonly string[]) {
    super('PLUGIN_INVALID', `Invalid plugin ${plugin}: ${issues.join('; ')}`);
    this.issues = issues;
  }
}
