import { describe, expect, it } from 'vitest';
import { looksLikeSql, readSql } from '../../../src/extractors/contracts/sql-uses.js';

const tables = (sql: string) => [...(readSql(sql)?.tables ?? [])].map(([k, v]) => [k, [...v]]);
const columns = (sql: string) => [...(readSql(sql)?.columns ?? [])].map(([k, v]) => [k, [...v]]);

describe('looksLikeSql', () => {
  it('accepts statements and refuses prose and fragments', () => {
    expect(looksLikeSql('select id from users')).toBe(true);
    expect(looksLikeSql('  INSERT INTO t (a) VALUES (1)')).toBe(true);
    expect(looksLikeSql('UPDATE t SET a = 1')).toBe(true);
    expect(looksLikeSql('delete from t')).toBe(true);
    expect(looksLikeSql('Select an option from the list')).toBe(false);
    expect(looksLikeSql('update the docs')).toBe(false);
    expect(looksLikeSql('select all')).toBe(false);
    expect(looksLikeSql('SELECT id FROM ' + 'x'.repeat(30_000))).toBe(false);
  });
});

describe('readSql', () => {
  it('reads tables with their aliases and what is done to them', () => {
    const sql = 'SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id';
    expect(tables(sql)).toEqual([
      ['users', ['select']],
      ['orders', ['select']],
    ]);
    expect(
      columns(sql)
        .map(([k]) => k)
        .sort(),
    ).toEqual(['orders.total', 'orders.user_id', 'users.id']);
  });

  it('places an unqualified column only when the query reads one table', () => {
    expect(columns('SELECT id, name FROM users WHERE age > 3').map(([k]) => k)).toEqual([
      'users.id',
      'users.name',
      'users.age',
    ]);
    expect(
      columns('SELECT id FROM a JOIN b ON a.x = b.x')
        .map(([k]) => k)
        .sort(),
    ).toEqual(['a.x', 'b.x']);
  });

  it('does not take a WITH name for a table, and keeps schemas outside public', () => {
    expect(tables('WITH t AS (SELECT id FROM a) SELECT id FROM t').map(([k]) => k)).toEqual(['a']);
    expect(
      tables('SELECT 1 FROM public.x, billing.y')
        .map(([k]) => k)
        .sort(),
    ).toEqual(['billing.y', 'x']);
  });

  it('lower-cases names unless the query quoted them', () => {
    expect(tables('SELECT 1 FROM Users').map(([k]) => k)).toEqual(['users']);
    expect(tables('SELECT 1 FROM "Accounts"').map(([k]) => k)).toEqual(['Accounts']);
    expect(tables('SELECT 1 FROM `Orders`').map(([k]) => k)).toEqual(['Orders']);
  });

  it('reads insert, update and delete', () => {
    expect(tables('INSERT INTO t (a, b) VALUES (?, ?)')).toEqual([['t', ['insert']]]);
    expect(columns('INSERT INTO t (a, b) VALUES (?, ?)').map(([k]) => k)).toEqual(['t.a', 't.b']);
    expect(tables('UPDATE t SET a = 1 WHERE b = 2')).toEqual([['t', ['update']]]);
    expect(tables('DELETE FROM t WHERE a = 1')).toEqual([['t', ['delete']]]);
  });

  it('accepts the placeholders of drivers', () => {
    for (const sql of [
      'SELECT a FROM t WHERE b = $1',
      'SELECT a FROM t WHERE b = %s',
      'SELECT a FROM t WHERE b = %(name)s',
      'SELECT a FROM t WHERE b = :name',
      'SELECT a FROM t WHERE b = ?',
    ])
      expect(
        tables(sql).map(([k]) => k),
        sql,
      ).toEqual(['t']);
  });

  it('gives nothing for a string that is not valid SQL, and never throws', () => {
    expect(readSql('SELECT FROM WHERE')).toBeUndefined();
    expect(readSql('select * from ((((')).toBeUndefined();
    expect(readSql('hello world')).toBeUndefined();
  });
});
