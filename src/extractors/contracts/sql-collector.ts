import type { Confidence, ConsumedContract } from './contract.js';
import type { SqlAction, SqlUses } from './sql-uses.js';
import type { UsageDetails } from './usage-details.js';

const MAX_USAGES_PER_CONTRACT = 50;
// Database names come with the linker (identity.databases and connection URLs); until then one placeholder.
export const DATABASE_SPECIFIER = 'db';

/** Merges the SQL uses found across a package's files into one `db-table` / `db-column` use each. */
export class SqlUseCollector {
  /** `evidence` and `dialect` name how the uses were found, e.g. `sql-string` or `prisma-client`. */
  constructor(
    private readonly evidence = 'sql-string',
    private readonly dialect = 'sql-strings',
  ) {}

  private readonly byKey = new Map<string, ConsumedContract>();

  add(
    uses: SqlUses,
    where: { path: string; line: number; snippet: string },
    confidence: Confidence,
  ): void {
    for (const [name, actions] of uses.tables)
      this.addOne('db-table', name, actions, where, confidence);
    for (const [name, actions] of uses.columns)
      this.addOne('db-column', name, actions, where, confidence);
  }

  private addOne(
    kind: 'db-table' | 'db-column',
    name: string,
    actions: ReadonlySet<SqlAction>,
    where: { path: string; line: number; snippet: string },
    confidence: Confidence,
  ): void {
    const key = `${kind}\u0000${name}`;
    const usage = {
      location: { path: where.path, line: where.line },
      snippet: where.snippet.replace(/\s+/g, ' ').trim().slice(0, 200),
      details: { actions: [...actions].sort() } satisfies UsageDetails,
    };
    const existing = this.byKey.get(key);
    if (existing === undefined) {
      this.byKey.set(key, {
        kind,
        reference: { specifier: DATABASE_SPECIFIER, name },
        usages: [usage],
        confidence,
        evidence: this.evidence,
        dialect: this.dialect,
      });
    } else {
      if (existing.usages.length < MAX_USAGES_PER_CONTRACT) existing.usages.push(usage);
      // One sure use is enough to be sure the table or column is used.
      if (confidence === 'high') existing.confidence = 'high';
    }
  }

  consumes(): ConsumedContract[] {
    return [...this.byKey.values()].sort(
      (a, b) => a.kind.localeCompare(b.kind) || a.reference.name.localeCompare(b.reference.name),
    );
  }
}
