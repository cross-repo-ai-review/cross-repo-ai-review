import type { ParserAdapter } from './sdk.js';

// A language pack may not start processes or read files, so a parser that needs a
// process of its own, such as the Python sidecar, is run by the host and the pack only names it.
// The host installs the real parser at start-up; until then a hosted parser answers that it is
// not available, so a scan without it says so and never fails.

const installed = new Map<string, ParserAdapter>();

/** Called by the host at start-up (`installToolchains`), never by a pack. */
export function provideToolchain(adapter: ParserAdapter): void {
  installed.set(adapter.id, adapter);
}

/** Forgets what was installed. For tests. */
export function clearToolchains(): void {
  installed.clear();
}

/**
 * A parser the host provides, for a pack to list in `parsers`. Its version is the installed
 * parser's, or `unavailable` when none is, and `parse` answers with an issue and no tree.
 */
export function hostedParser<Tree>(
  id: string,
  extensions: readonly string[],
): ParserAdapter<Tree | undefined> {
  return {
    id,
    extensions,
    get version() {
      return installed.get(id)?.version ?? 'unavailable';
    },
    parse(file, text) {
      const adapter = installed.get(id);
      if (adapter === undefined)
        return {
          tree: undefined,
          issues: [{ line: 1, column: 0, message: `no ${id} parser is installed in this process` }],
        };
      return adapter.parse(file, text) as ReturnType<ParserAdapter<Tree | undefined>['parse']>;
    },
  };
}
