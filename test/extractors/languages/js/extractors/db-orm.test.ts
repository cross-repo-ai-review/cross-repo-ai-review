import { describe, expect, it } from 'vitest';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { jsPack } from '../../../../../src/extractors/languages/js/pack.js';

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(
      Object.entries({
        'package.json': '{ "name": "api", "dependencies": { "pg": "8.13.0" } }',
        ...files,
      }),
    ),
  );
  const registry = new PackRegistry().register(jsPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['db-schema']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
const names = (r: Awaited<ReturnType<typeof scan>>) => r.exposes.map((e) => e.name).sort();
const sig = (r: Awaited<ReturnType<typeof scan>>, name: string) =>
  r.exposes.find((e) => e.name === name)?.signature;

describe('db-schema (JS ORM models)', () => {
  it('reads Drizzle tables, flags and foreign keys across tables', async () => {
    const result = await scan({
      'a.ts': `import { pgTable, serial, text, integer } from 'drizzle-orm/pg-core';
export const a = pgTable('a', { id: serial('id').primaryKey(), n: text('n').notNull().default('x') });
export const b = pgTable('b', { aId: integer('a_id').references(() => a.id) });`,
    });
    expect(names(result)).toEqual(['a', 'a.id', 'a.n', 'b', 'b.a_id']);
    expect(sig(result, 'a.n')).toMatchObject({ nullable: false, hasDefault: true });
    expect(sig(result, 'b.a_id')).toMatchObject({ nullable: true, references: 'a.id' });
  });

  it('reads TypeORM entities: names, options, optional and join columns', async () => {
    const result = await scan({
      'a.ts': `import { Entity, Column, PrimaryGeneratedColumn, ManyToOne, JoinColumn } from 'typeorm';
@Entity('orgs') class Org { @PrimaryGeneratedColumn() id!: number; }
@Entity() class TeamMember {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ name: 'display_name', nullable: true }) displayName?: string;
  @ManyToOne(() => Org) org!: Org;
}`,
    });
    expect(names(result)).toEqual([
      'orgs',
      'orgs.id',
      'team_member',
      'team_member.display_name',
      'team_member.id',
      'team_member.orgId',
    ]);
    expect(sig(result, 'team_member.orgId')).toMatchObject({ references: 'orgs.id' });
    expect(result.exposes.find((e) => e.name === 'team_member')?.confidence).toBe('possible');
  });

  it('reads MikroORM with its snake-case column names', async () => {
    const result = await scan({
      'a.ts': `import { Entity, PrimaryKey, Property } from '@mikro-orm/core';
@Entity() class Thing { @PrimaryKey() id!: number; @Property() someValue!: string; }`,
    });
    expect(names(result)).toEqual(['thing', 'thing.id', 'thing.some_value']);
  });

  it('pluralizes Sequelize and Mongoose names unless a table or collection name is given', async () => {
    const result = await scan({
      'a.ts': `import { Sequelize, DataTypes } from 'sequelize';
const s = new Sequelize('x');
s.define('Company', { name: DataTypes.STRING }, { timestamps: false });
s.define('Box', { n: DataTypes.INTEGER }, { tableName: 'crates', timestamps: false });`,
      'b.ts': `import mongoose, { Schema } from 'mongoose';
mongoose.model('Person', new Schema({ n: String }));
mongoose.model('Thing', new Schema({ n: String }, { collection: 'things_v2' }));`,
    });
    expect(
      result.exposes
        .filter((e) => e.kind === 'db-table')
        .map((e) => e.name)
        .sort(),
    ).toEqual(['Companies', 'crates', 'persons', 'things_v2']);
  });

  it('reads Kysely table types with Generated and null', async () => {
    const result = await scan({
      'a.ts': `import { Kysely, Generated } from 'kysely';
interface DB { person: { id: Generated<number>; nick: string | null } }
new Kysely<DB>({} as never);`,
    });
    expect(sig(result, 'person.id')).toMatchObject({ hasDefault: true, nullable: false });
    expect(sig(result, 'person.nick')).toMatchObject({ nullable: true, type: 'string' });
  });

  it('replays Knex migrations in file order, including chained calls and dropped tables', async () => {
    const result = await scan({
      'm/1.js': `exports.up = (knex) => knex.schema.createTable('a', (t) => { t.increments('id'); t.string('x'); }).createTable('gone', (t) => { t.text('y'); });`,
      'm/2.js': `exports.up = async (knex) => { await knex.schema.alterTable('a', (t) => { t.dropColumn('x'); t.integer('z').notNullable(); }); await knex.schema.dropTable('gone'); };
exports.down = (knex) => knex.schema.dropTable('a');`,
    });
    expect(names(result)).toEqual(['a', 'a.id', 'a.z']);
  });

  it('ignores a Knex migration without an up function, and files that merely mention an ORM', async () => {
    const result = await scan({
      'a.js': `knex.schema.createTable('nope', (t) => { t.text('x'); });`,
      'b.ts': `import { Entity } from 'typeorm'; const e = Entity; // no class`,
    });
    expect(result.exposes).toEqual([]);
  });
});
