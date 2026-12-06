import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { DashboardFilterState } from '../src/lib/dashboard-filters.ts';
import { loadOverviewScopedForecast } from '../src/lib/server/overview-scoped-forecast.ts';

test('Cloudflare scoped dates follow its published prefix near the 06:00 UTC boundary',async()=>{
  using sqlite=new DatabaseSync(':memory:');
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('selected','cloudflare','Selected billing fixture','paused','2026-12-01T00:00:00.000Z',0)`);
  const insert=sqlite.prepare(`INSERT INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope)
    VALUES ('selected',?,?,?,?,?)`);
  const monthStart='2026-12-01';
  const paid=JSON.stringify([['USD','cloudflare.daily_billed_usage_cost','2',monthStart+'T00:00:00.000Z',false]]);
  for (const day of [1,2,3]) {
    insert.run('2026-12-0'+day,'2026-12-0'+(day+1)+'T06:00:00.000Z','a'.repeat(64),paid,'b'.repeat(64));
  }
  const db={prepare(query:string) {return {bind(...parameters:SQLInputValue[]) {
    return {async all() {return {results:sqlite.prepare(query).all(...parameters)};}};
  }};}} as unknown as D1Database;
  const read=(now:string,to='2026-12-03')=>{
    const filterState:DashboardFilterState={active:true,invalid:false,sections:[],projects:[],
      accounts:[{id:'selected',label:'Selected billing fixture',providerId:'cloudflare'}],
      filters:{connection:'selected',section:'billing',from:monthStart,to,currency:'USD'}};
    return loadOverviewScopedForecast(db,filterState,new Date(now));
  };
  const beforeCutoff='2026-12-05T05:59:59.999Z';
  const completePrefix=await read(beforeCutoff);
  assert.equal(completePrefix?.state,'ready');
  assert.equal(completePrefix.rows[0]?.modelObservedThrough,'2026-12-04');
  assert.deepEqual(completePrefix.rows[0]?.observedSubtotal,{amount:'6',currency:'USD'});
  assert.deepEqual(completePrefix.rows[0]?.forecast,{amount:'62',currency:'USD'});
  assert.equal((await read('2026-12-05T06:00:00.000Z'))?.state,'unsupported_period');

  insert.run('2026-12-04','2026-12-05T05:55:00.000Z','a'.repeat(64),'[]','b'.repeat(64));
  assert.equal((await read(beforeCutoff))?.state,'unsupported_period');
  const partialPrefix=await read(beforeCutoff,'2026-12-04');
  assert.equal(partialPrefix?.state,'unavailable');
  assert.equal(partialPrefix.coverage?.expectedThrough,'2026-12-05');
  assert.equal(partialPrefix.rows[0]?.forecast ?? null,null);
});
