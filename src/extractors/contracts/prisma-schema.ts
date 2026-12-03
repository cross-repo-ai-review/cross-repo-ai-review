/**
 * Reading Prisma schemas (`.prisma`), shared by the `db-schema` extractors of every pack that sees
 * Prisma: the schema files themselves (neutral pack) and the client calls (JavaScript pack).
 */

export interface PrismaField {
  name: string;
  type: string;
  list: boolean;
  optional: boolean;
  attributes: string;
  line: number;
}

export interface PrismaModel {
  file: string;
  name: string;
  fields: PrismaField[];
  attributes: string;
  line: number;
}

/** Text before a `//` comment that is not inside a string. */
function withoutComment(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line.charAt(i);
    if (c === '"' && line.charAt(i - 1) !== '\\') quoted = !quoted;
    else if (!quoted && c === '/' && line.charAt(i + 1) === '/') return line.slice(0, i);
  }
  return line;
}

const FIELD = /^(\w+)\s+([\w.]+(?:\([^)]*\))?)(\[\])?(\?)?\s*(.*)$/;

/** The models and enum names of one or more Prisma schema files, and the database they say they use. */
export function parsePrisma(files: readonly { file: string; text: string }[]): {
  models: PrismaModel[];
  enums: Set<string>;
  provider: string | undefined;
} {
  const models: PrismaModel[] = [];
  const enums = new Set<string>();
  let provider: string | undefined;
  for (const { file, text } of files) {
    let block: { kind: string; name: string; model?: PrismaModel } | undefined;
    text.split(/\r?\n/).forEach((raw, index) => {
      const line = withoutComment(raw).trim();
      if (line === '') return;
      if (block === undefined) {
        const open = /^(model|enum|datasource|generator|type|view)\s+(\w+)\s*\{/.exec(line);
        if (open === null) return;
        const kind = open[1] ?? '';
        const name = open[2] ?? '';
        block = { kind, name };
        if (kind === 'model') {
          block.model = { file, name, fields: [], attributes: '', line: index + 1 };
          models.push(block.model);
        }
        if (kind === 'enum') enums.add(name);
        if (line.endsWith('}')) block = undefined;
        return;
      }
      if (line === '}') {
        block = undefined;
        return;
      }
      if (block.kind === 'datasource') {
        provider ??= /^provider\s*=\s*"([^"]+)"/.exec(line)?.[1];
      } else if (block.model !== undefined) {
        if (line.startsWith('@@')) {
          block.model.attributes += ` ${line}`;
          return;
        }
        const field = FIELD.exec(line);
        if (field !== null)
          block.model.fields.push({
            name: field[1] ?? '',
            type: field[2] ?? '',
            list: field[3] !== undefined,
            optional: field[4] !== undefined,
            attributes: field[5] ?? '',
            line: index + 1,
          });
      }
    });
  }
  return { models, enums, provider };
}

export const mapName = (attributes: string, marker: '@map' | '@@map'): string | undefined =>
  new RegExp(`${marker}\\((?:name:\\s*)?"([^"]+)"`).exec(attributes)?.[1];

export const names = (list: string | undefined): string[] =>
  (list ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

/** The table a model is stored in: `@@map`, with `@@schema` in front outside `public`. */
export function tableNameOf(model: PrismaModel): string {
  const table = mapName(model.attributes, '@@map') ?? model.name;
  const schema = /@@schema\(\s*"([^"]+)"/.exec(model.attributes)?.[1];
  return schema === undefined || schema === 'public' ? table : `${schema}.${table}`;
}

/** The column a field is stored in: `@map`, else the field's name. */
export function columnNameOf(model: PrismaModel, field: string): string {
  const f = model.fields.find((x) => x.name === field);
  return (f === undefined ? undefined : mapName(f.attributes, '@map')) ?? field;
}
