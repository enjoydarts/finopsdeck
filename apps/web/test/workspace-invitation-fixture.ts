import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export function workspaceInvitationFixture(sql: DatabaseSync): D1Database {
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  sql.exec(`INSERT INTO admin(id,access_hash,canonical_origin,locale,time_zone,display_currency,created_at)
    VALUES (1,'fixture-hash','https://example.test','ja','Asia/Tokyo','JPY','2026-12-01T00:00:00Z')`);

  const prepare = (source: string, values: SQLInputValue[] = []) => {
    const execute = () => {
      const results = sql.prepare(source).all(...values);
      return { results, meta: { changes: Number(sql.prepare('SELECT changes() AS n').get()?.n) } };
    };
    return {
      bind: (...args: SQLInputValue[]) => prepare(source, args),
      first: async (column?: string) => {
        const row = sql.prepare(source).get(...values);
        return (column ? row?.[column] : row) ?? null;
      },
      run: execute,
      all: execute
    };
  };
  return {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      sql.exec('BEGIN IMMEDIATE');
      try {
        const result = statements.map(statement => statement.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
}
