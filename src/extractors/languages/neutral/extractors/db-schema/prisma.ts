import type { ColumnDef, ForeignKey, Op } from './ddl.js';
import {
  columnNameOf,
  mapName,
  names,
  parsePrisma,
  tableNameOf,
} from '../../../../contracts/prisma-schema.js';

export { parsePrisma };

/** `createTable` ops for every model; relation fields are not columns, their key fields are. */
export function prismaOps(
  parsed: ReturnType<typeof parsePrisma>,
): { op: Extract<Op, { op: 'createTable' }>; file: string; line: number }[] {
  const byName = new Map(parsed.models.map((m) => [m.name, m]));
  return parsed.models.map((model) => {
    const compositeKey = names(/@@id\(\s*(?:fields:\s*)?\[([^\]]*)\]/.exec(model.attributes)?.[1]);
    const uniques = [...model.attributes.matchAll(/@@unique\(\s*(?:fields:\s*)?\[([^\]]*)\]/g)].map(
      (m) => names(m[1]),
    );
    const references = new Map<string, string>();
    const foreignKeys: ForeignKey[] = [];
    for (const f of model.fields) {
      const target = byName.get(f.type);
      const relation = /@relation\(([^)]*)\)/.exec(f.attributes)?.[1];
      if (target === undefined || relation === undefined) continue;
      const own = names(/fields:\s*\[([^\]]*)\]/.exec(relation)?.[1]);
      const theirs = names(/references:\s*\[([^\]]*)\]/.exec(relation)?.[1]);
      own.forEach((column, i) => {
        const to = theirs[i];
        if (to !== undefined)
          references.set(column, `${tableNameOf(target)}.${columnNameOf(target, to)}`);
      });
    }
    const columns: ColumnDef[] = [];
    for (const f of model.fields) {
      // A field typed with another model is a relation, not a column.
      if (byName.has(f.type)) continue;
      const primaryKey = /(?:^|\s)@id\b/.test(f.attributes) || compositeKey.includes(f.name);
      const native = /@db\.(\w+)(?:\(([^)]*)\))?/.exec(f.attributes);
      const ref = references.get(f.name);
      columns.push({
        name: mapName(f.attributes, '@map') ?? f.name,
        // A native type (`@db.VarChar(255)`) is what the database has, so it is the type, as in SQL columns.
        type: `${native === null ? f.type : `${native[1]?.toLowerCase()}${native[2] === undefined ? '' : `(${native[2]})`}`}${f.list ? '[]' : ''}`,
        nullable: f.optional && !primaryKey,
        hasDefault: /@default\(|@updatedAt\b/.test(f.attributes),
        primaryKey,
        unique:
          /(?:^|\s)@unique\b/.test(f.attributes) ||
          uniques.some((u) => u.length === 1 && u[0] === f.name),
        ...(ref === undefined ? {} : { references: ref }),
        line: f.line,
      });
    }
    const primaryKey = columns.filter((c) => c.primaryKey).map((c) => c.name);
    return {
      op: {
        op: 'createTable',
        table: tableNameOf(model),
        columns,
        primaryKey,
        foreignKeys,
        line: model.line,
      },
      file: model.file,
      line: model.line,
    };
  });
}
