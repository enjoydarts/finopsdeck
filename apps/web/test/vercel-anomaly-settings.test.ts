import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import * as settings from '../src/lib/server/cost-anomaly-notification-settings.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      first: async () => sql.prepare(query).get(...args) ?? null
    };
  }
  const db = { prepare } as unknown as D1Database;
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('first','vercel','First','connected','2026-12-01',0),
    ('second','vercel','Second','connected','2026-12-01',0),
    ('paused','vercel','Paused','paused','2026-12-01',0),
    ('other','openrouter','Other','connected','2026-12-01',0)`);
  return { db, sql, [Symbol.dispose]: () => sql.close() };
}

test('Vercel SKU monitoring needs explicit consent on a saved connection', async () => {
  using f = fixture();
  const set = (id: string | null, optIn?: boolean) => settings.setVercelCostAnomalyConnection(f.db, id, optIn);
  const read = () => settings.getVercelCostAnomalySettings(f.db);

  assert.equal(await set('first', true), false);
  assert.deepEqual(await read(), { connectionId: null, productEnabled: false, productEligible: false });
  assert.equal(await set('first'), true);
  assert.deepEqual(await read(), { connectionId: 'first', productEnabled: false, productEligible: true });
  assert.equal(await set('first', true), true);
  assert.equal(await set('first'), true);
  assert.deepEqual(await read(), { connectionId: 'first', productEnabled: true, productEligible: true });
  assert.equal(await set('first', false), true);
  assert.deepEqual(await read(), { connectionId: 'first', productEnabled: false, productEligible: true });
});

test('Vercel SKU consent remains scoped to the current valid connection', async () => {
  using f = fixture();
  const set = (id: string | null, optIn?: boolean) => settings.setVercelCostAnomalyConnection(f.db, id, optIn);
  const read = () => settings.getVercelCostAnomalySettings(f.db);

  assert.equal(await set('first'), true);
  assert.equal(await set('first', true), true);
  for (const id of [null, 'second', 'paused', 'other', 'missing']) {
    assert.equal(await set(id, true), false);
  }
  assert.deepEqual(await read(), { connectionId: 'first', productEnabled: true, productEligible: true });
  assert.equal(await set('second'), true);
  assert.equal(await set('first'), true);
  assert.deepEqual(await read(), { connectionId: 'first', productEnabled: false, productEligible: true });

  assert.equal(await set('first', true), true);
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='first'");
  assert.equal(await set('first', true), false);
  assert.deepEqual(await read(), { connectionId: 'first', productEnabled: false, productEligible: false });
  assert.equal(await set(null), true);
  assert.deepEqual(await read(), { connectionId: null, productEnabled: false, productEligible: false });
});

test('a stale unchecked Vercel form preserves consent on the currently selected connection', async () => {
  using f = fixture();
  const set = (id: string | null, optIn?: boolean) => settings.setVercelCostAnomalyConnection(f.db, id, optIn);

  assert.equal(await set(null, false), true);
  assert.equal(await set('first'), true);
  assert.equal(await set('second'), true);
  assert.equal(await set('second', true), true);
  assert.equal(await set('first', false), false);
  assert.equal(await set(null, false), false);
  assert.deepEqual(await settings.getVercelCostAnomalySettings(f.db), {
    connectionId: 'second', productEnabled: true, productEligible: true
  });
});
