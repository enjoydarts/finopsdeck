import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadMeasurements } from '../src/lib/server/measurements.ts';

function database(sqlite: DatabaseSync) {
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  return {
    prepare(query: string) {
      const stmt = sqlite.prepare(query);
      return { bind: (...args: SQLInputValue[]) => ({
        all: () => ({results: stmt.all(...args)}),
        first: (key: string) => stmt.get(...args)?.[key]
      }) };
    }
  } as unknown as D1Database;
}

test('shared financial scope selects original-currency observations in the SDK section before counting and paging', async () => {
  using sqlite = new DatabaseSync(':memory:');
  const db = database(sqlite);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('first','openrouter','First','connected','2026-01-01',0),
    ('peer','openrouter','Peer','connected','2026-01-01',0),
    ('second','upstash','Second','connected','2026-01-01',0),
    ('org','scaleway','Organization','connected','2026-01-01',0),
    ('fake','fixture','Example','connected','2026-01-01',0)`);
  const put = sqlite.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end) VALUES (?,'account',?,?,?, ?,?,'api',
    'actual','account','complete',?,'2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z')`);
  for (const [connection,metric,kind,value,unit,currency] of [
    ['first','openrouter.daily_inference_cost','cost','0','money','USD'],
    ['first','openrouter.daily_inference_cost','cost','9','money','EUR'],
    ['first','openrouter.daily_requests','period_total','5','requests',''],
    ['first','openrouter.remaining_credits','balance','42','money','USD'],
    ['first','openrouter.unclassified_cost','cost','2','money','USD'],
    ['peer','openrouter.daily_inference_cost','cost','10','money','USD'],
    ['second','upstash.previous_day_cost','cost','11','money','USD'],
    ['fake','example.cost','cost','10000','money','USD']
  ]) put.run(connection,metric,kind,value,unit,currency,'2026-02-02T00:00:00.000Z');
  put.run('first','openrouter.daily_inference_cost','cost','-3','money','USD','2026-02-03T00:00:00.000Z');
  sqlite.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 101)
    INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
      completeness,observed_at,period_start,period_end)
    SELECT 'peer','key/' || i,'openrouter.daily_inference_cost','cost','1','money','USD','api','actual','resource',
      'complete','2026-02-04T00:00:00.000Z','2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z' FROM n`);
  const snapshot = (amount: string, currency: string, at: string) =>
    put.run('org','scaleway.current_month_consumption','cost',amount,'money',currency,at);
  snapshot('8','JPY','2026-02-02T00:00:00.000Z');
  snapshot('0','EUR','2026-02-03T00:00:00.000Z');
  snapshot('-1','USD','2026-02-03T00:00:00.000Z');
  const params = new URLSearchParams({from:'2026-02-01',to:'2026-02-01',page:'90'});
  const load = (kind: 'costs' | 'overview', filters: Record<string,string>, invalid = false) =>
    loadMeasurements(db,'UTC',params,kind,{filters,invalid});
  const matched = await load('costs',{connection:'first',provider:'openrouter',section:'usage',currency:'USD'});
  assert.deepEqual([matched.total,matched.currentPage,matched.rows.map(row => row.value)], [1,1,['-3']]);
  assert.deepEqual((await load('overview',{provider:'openrouter',connection:'first',section:'usage'})).rows.map(row => row.value).sort(), ['-3','5','9']);
  assert.deepEqual((await load('costs',{connection:'first',section:'other'})).rows.map(row => row.value), ['2']);
  assert.equal((await load('costs',{provider:'upstash',connection:'first'})).total,0);
  assert.equal((await load('costs',{connection:'org',currency:'JPY'})).total,0);
  assert.deepEqual((await load('costs',{connection:'org'})).rows.map(row => [row.currency,row.value]), [['EUR','0'],['USD','-1']]);
  assert.equal((await load('costs',{project:'p'})).total,0);
  assert.equal((await load('costs',{},true)).total,0);
  assert.equal((await load('costs',{currency:'USD'})).rows.some(row => row.providerId === 'fixture'),false);
  const dateOnlyOverview = await load('overview',{});
  const dateOnlyCosts = await load('costs',{});
  assert.equal(dateOnlyOverview.rows.some(row => row.providerId === 'fixture'),false);
  assert.equal(dateOnlyCosts.rows.some(row => row.providerId === 'fixture'),true);

  sqlite.exec(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('org','account','scaleway.current_month_consumption','cost','4','money','USD','api','actual','account','complete',
      '2026-02-04T00:00:00.000Z','2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z'),
      ('org','account','scaleway.current_month_consumption','cost','8','money','JPY','api','actual','account','complete',
      '2026-02-02T00:00:00.000Z','2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z')`);
  assert.equal((await load('costs',{connection:'org',currency:'EUR'})).total,0);
  assert.equal((await load('costs',{})).rows.some(row => row.connectionId === 'org'),false);
  sqlite.exec("DELETE FROM metric_current WHERE connection_id = 'org' AND currency = 'USD'");
  const current = await loadMeasurements(db,'UTC',new URLSearchParams(),'costs',{filters:{connection:'org',currency:'JPY'},invalid:false});
  assert.equal(current.total,0);
});

test('UTC charge days keep their calendar date in local dashboard filters, counts and chart labels', async () => {
  using sqlite = new DatabaseSync(':memory:');
  const db = database(sqlite);
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
    ('oci','oci','OCI','connected','2026-01-01',0), ('ai','anthropic','AI','connected','2026-01-01',0)`);
  const put = sqlite.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end) VALUES (?, ?, ?, 'cost', '1','money','USD','api',
    'actual',?,'complete','2026-02-03T00:00:00.000Z',?,?)`);
  for (const [id,resource,metric,coverage] of [
    ['oci','account','oci.daily_cost','account'],
    ['oci','service/compute','oci.daily_service_cost','resource'],
    ['oci','resource/storage','oci.daily_resource_cost','resource'],
    ['ai','account','anthropic.daily_cost','account']
  ]) put.run(id,resource,metric,coverage,'2026-02-01T00:00:00.000Z','2026-02-02T00:00:00.000Z');
  put.run('oci','account','oci.daily_cost','account','2026-02-02T02:00:00.000Z','2026-02-02T03:00:00.000Z');
  const load = (day: string) => loadMeasurements(db,'America/Los_Angeles',
    new URLSearchParams({from:day,to:day}),'overview',{filters:{currency:'USD'},invalid:false});
  const day = await load('2026-02-01');
  assert.equal(day.total,5);
  assert.deepEqual(day.rows.map(row => row.reportedDate).sort(), ['2026-02-01','2026-02-01','2026-02-01','2026-02-01',null]);
  assert.equal((await load('2026-01-31')).total,0);
});
