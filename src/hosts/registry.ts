import type { GitHostAdapter } from './types.js';

/** The adapters the hub has, by id. */
export class GitHosts {
  private readonly adapters: ReadonlyMap<string, GitHostAdapter>;

  constructor(adapters: readonly GitHostAdapter[]) {
    this.adapters = new Map(adapters.map((a) => [a.id, a]));
  }

  get(id: string): GitHostAdapter | undefined {
    return this.adapters.get(id);
  }

  /** The ids repos may be registered with. */
  ids(): string[] {
    return [...this.adapters.keys()];
  }
}
