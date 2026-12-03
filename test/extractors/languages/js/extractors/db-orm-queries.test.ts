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

type Result = Awaited<ReturnType<typeof scan>>;
/** `kind name actions confidence`, for the uses the ORM readers found. */
const found = (r: Result) =>
  r.consumes
    .filter((c) => c.dialect === 'orm-queries')
    .map((c) => {
      const actions = [
        ...new Set(
          c.usages.flatMap(
            (u) => (u as { details?: { actions?: string[] } }).details?.actions ?? [],
          ),
        ),
      ]
        .sort()
        .join('/');
      return `${c.kind === 'db-table' ? 'table' : 'column'} ${c.reference.name} ${actions} ${c.confidence}`;
    })
    .sort();

describe('db-schema (Knex)', () => {
  it('reads the table, the columns and what is done, through where, select, orderBy and the write calls', async () => {
    const result = await scan({
      'a.ts': `import knex from 'knex';
const db = knex({});
db('users').where({ a: 1 }).andWhere('b', '>', 2).select('c', 'd').orderBy('e', 'desc').first();
db('users').insert({ f: 1 });
db('users').where('a', 1).update({ g: 2 });
db('users').where({ a: 1 }).increment('h', 1);
db('users').del();`,
    });
    expect(found(result)).toEqual([
      'column users.a select high',
      'column users.b select high',
      'column users.c select high',
      'column users.d select high',
      'column users.e select high',
      'column users.f insert high',
      'column users.g update high',
      'column users.h update high',
      'table users delete/insert/select/update high',
    ]);
  });

  it('reads from, into and table, joins with aliases, and a transaction client', async () => {
    const result = await scan({
      'a.ts': `import knex from 'knex';
const db = knex({});
db.select('u.name', 'o.total').from('users as u').join('orders as o', 'o.user_id', 'u.id');
db.insert({ x: 1 }).into('audit');
db.transaction(async (trx) => { await trx('log').insert({ y: 1 }); });`,
    });
    expect(found(result)).toEqual([
      'column audit.x insert high',
      'column log.y insert high',
      'column orders.total select high',
      'column orders.user_id select high',
      'column users.id select high',
      'column users.name select high',
      'table audit insert high',
      'table log insert high',
      'table orders select high',
      'table users select high',
    ]);
  });

  it('does not take a function called like a client for one, and reads nothing without knex', async () => {
    const result = await scan({
      'a.ts': `import knex from 'knex';
const db = knex({});
const other = makeThing();
other('users').where({ nope: 1 });
db.client.config.something();`,
      'b.ts': `const db = makeDb();
db('users').where({ nope: 1 });`,
    });
    expect(found(result)).toEqual([]);
  });
});

describe('db-schema (Kysely)', () => {
  it('reads the four verbs with their tables and columns, joins and aliases', async () => {
    const result = await scan({
      'a.ts': `import { Kysely } from 'kysely';
const db = new Kysely<any>({} as never);
db.selectFrom('person as p').innerJoin('pet', 'pet.owner_id', 'p.id').select(['p.name', 'pet.kind']).where('p.age', '>', 1);
db.insertInto('person').values({ name: 'a' });
db.updateTable('person').set({ name: 'b' }).where('id', '=', 1);
db.deleteFrom('person').where('id', '=', 1);`,
    });
    expect(found(result)).toEqual([
      'column person.age select high',
      'column person.id select high',
      'column person.name insert/select/update high',
      'column pet.kind select high',
      'column pet.owner_id select high',
      'table person delete/insert/select/update high',
      'table pet select high',
    ]);
  });

  it('skips a column given as a callback', async () => {
    const result = await scan({
      'a.ts': `import { Kysely } from 'kysely';
declare const db: Kysely<any>;
db.selectFrom('t').select((eb) => eb.fn.count('x').as('n')).where((eb) => eb('a', '=', 1));`,
    });
    expect(found(result)).toEqual(['table t select high']);
  });
});

describe('db-schema (Drizzle)', () => {
  const tables = `import { eq } from 'drizzle-orm';
import { pgTable, serial, text } from 'drizzle-orm/pg-core';
export const users = pgTable('users', { id: serial('id'), fullName: text('full_name'), mail: text('mail') });
export const posts = pgTable('posts', { id: serial('id'), authorId: serial('author_id') });
const db = drizzle({} as never);`;

  it('names the tables by their variables and the columns by what the keys are called in the database', async () => {
    const result = await scan({
      'a.ts': `${tables}
db.select().from(users).where(eq(users.fullName, 'x'));
db.insert(users).values({ fullName: 'a', mail: 'b' });
db.update(users).set({ mail: 'c' }).where(eq(users.id, 1));
db.delete(users).where(eq(users.id, 1));`,
    });
    expect(found(result)).toEqual([
      'column users.full_name insert/select high',
      'column users.id select high',
      'column users.mail insert/update high',
      'table users delete/insert/select/update high',
    ]);
  });

  it('reads joins, and a table from another file', async () => {
    const result = await scan({
      'schema.ts': `import { pgTable, serial, text } from 'drizzle-orm/pg-core';
export const users = pgTable('users', { id: serial('id'), name: text('name') });
export const posts = pgTable('posts', { id: serial('id'), authorId: serial('author_id') });`,
      'a.ts': `import { eq } from 'drizzle-orm';
import { users, posts } from './schema';
db.select({ n: users.name, p: posts.id }).from(users).leftJoin(posts, eq(posts.authorId, users.id));`,
    });
    expect(found(result)).toEqual([
      'column posts.author_id select high',
      'column posts.id select high',
      'column users.id select high',
      'column users.name select high',
      'table posts select high',
      'table users select high',
    ]);
  });

  it('ignores a variable that is not a table, and a file that does not use drizzle', async () => {
    const result = await scan({
      'a.ts': `import { pgTable, serial } from 'drizzle-orm/pg-core';
export const users = pgTable('users', { id: serial('id') });
const things = { id: 1 };
db.select().from(things).where(things.id);
db.insert(things).values({ id: 2 });`,
      'b.ts': `db.select().from(users).where(users.id);`,
    });
    expect(found(result)).toEqual([]);
  });
});

describe('db-schema (Sequelize)', () => {
  const models = `import { DataTypes, Model } from 'sequelize';
export class User extends Model {}
User.init({ firstName: { type: DataTypes.STRING, field: 'first_name' }, email: DataTypes.STRING }, { sequelize, tableName: 'people' });
export const Pet = sequelize.define('Pet', { name: DataTypes.STRING });`;

  it('reads the model methods with the where, attributes and order keys, and a field renamed in the database', async () => {
    const result = await scan({
      'a.ts': `${models}
User.findAll({ where: { email: 'x' }, attributes: ['firstName'], order: [['firstName', 'ASC']] });
User.create({ firstName: 'a', email: 'b' });
User.update({ email: 'c' }, { where: { firstName: 'a' } });
User.destroy({ where: { email: 'c' } });`,
    });
    expect(found(result)).toEqual([
      'column people.email insert/select/update high',
      'column people.first_name insert/select high',
      'table people delete/insert/select/update high',
    ]);
  });

  it('reads conditions inside Op.or and Op.and, bulkCreate and findOrCreate, and says a conventional table name is possible', async () => {
    const result = await scan({
      'a.ts': `${models}
Pet.findOne({ where: { [Op.or]: [{ name: 'a' }, { name: 'b' }] } });
Pet.bulkCreate([{ name: 'a' }, { name: 'b' }]);
User.findOrCreate({ where: { email: 'x' }, defaults: { firstName: 'y' } });`,
    });
    expect(found(result)).toEqual([
      'column Pets.name insert/select possible',
      'column people.email select high',
      'table Pets insert/select possible',
      'table people insert/select high',
    ]);
  });

  it('does not read a method on something that is not a model of the package', async () => {
    const result = await scan({
      'a.ts': `${models}
Unknown.findAll({ where: { a: 1 } });
User.someOtherMethod({ where: { a: 1 } });
const list = []; list.update({ a: 1 });`,
    });
    expect(found(result)).toEqual([]);
  });
});

describe('db-schema (TypeORM)', () => {
  const entity = `import { Column, Entity, Repository } from 'typeorm';
@Entity('members')
export class Member {
  @Column() id: number;
  @Column({ name: 'display_name' }) displayName: string;
  @Column() email: string;
}`;

  it('reads a repository held by injection, by its type, or made with getRepository', async () => {
    const result = await scan({
      'a.ts': `${entity}
import { InjectRepository } from '@nestjs/typeorm';
class A { constructor(@InjectRepository(Member) private m1: Repository<Member>) {} go() { this.m1.find({ where: { email: 'x' } }); } }
class B { constructor(private m2: Repository<Member>) {} go() { this.m2.findOneBy({ displayName: 'x' }); } }
const m3 = dataSource.getRepository(Member);
m3.delete({ id: 1 });
getRepository(Member).count({ where: { id: 2 } });`,
    });
    expect(found(result)).toEqual([
      'column members.display_name select high',
      'column members.email select high',
      'column members.id select high',
      'table members delete/select high',
    ]);
  });

  it('reads insert, update(criteria, values), save with a literal, and the manager', async () => {
    const result = await scan({
      'a.ts': `${entity}
import { EntityManager } from 'typeorm';
declare const repo: Repository<Member>;
repo.insert({ displayName: 'a' });
repo.update({ id: 1 }, { email: 'b' });
repo.save({ email: 'c' });
export const go = (m: EntityManager) => m.findOne(Member, { where: { displayName: 'a' } });`,
    });
    expect(found(result)).toEqual([
      'column members.display_name insert/select high',
      'column members.email insert/update high',
      'column members.id select high',
      'table members insert/select/update high',
    ]);
  });

  it('reads the active record methods of an entity, and says a conventional table name is possible', async () => {
    const result = await scan({
      'a.ts': `import { BaseEntity, Column, Entity } from 'typeorm';
@Entity()
export class OrderLine extends BaseEntity { @Column() sku: string }
OrderLine.find({ where: { sku: 'x' } });`,
    });
    expect(found(result)).toEqual([
      'column order_line.sku select possible',
      'table order_line select possible',
    ]);
  });

  it('does not read a repository of something that is not an entity, or a method it does not know', async () => {
    const result = await scan({
      'a.ts': `${entity}
declare const other: Repository<Thing>;
other.find({ where: { a: 1 } });
declare const repo: Repository<Member>;
repo.createQueryBuilder('m').where('m.email = :e');
repo.metadata.tableName;`,
    });
    expect(found(result)).toEqual([]);
  });
});
