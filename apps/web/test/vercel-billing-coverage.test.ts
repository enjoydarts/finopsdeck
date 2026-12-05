import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { CollectionPage } from '../../../packages/plugin-sdk/src/types.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { preserveBillingDayMarkers } from '../src/lib/server/billing-day-markers.ts';
import { activeVercelTeamLedgerDay, activeVercelTeamObservation, vercelBillingDayMarkerWrites } from '../src/lib/server/vercel-billing-coverage.ts';

test('verified Vercel payer changes mark exactly one Pacific day under the active lease', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0074_vercel_team_payer_changes']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const DB = {prepare(query: string) {
    return {bind(...args: SQLInputValue[]) {return {run:() => sql.prepare(query).run(...args)};}};
  }} as unknown as D1Database;
  const observedAt = '2026-11-03T00:00:00.000Z';
  const teamResourceId = 'team/team_fixture';
  // The Pacific fall-back day has 25 hours.
  const periodStart = '2026-11-01T07:00:00.000Z';
  const periodEnd = '2026-11-02T08:00:00.000Z';
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('c','vercel','Team','connected',?,0,'lease')`).run(observedAt);
  const error = 'vercel_organization_billed' as const;
  const page: CollectionPage = {observations:[],error,sources:[{id:'vercel_team_billing',status:'unavailable',error}],
    teamBillingScopeChange:{teamResourceId,periodStart,periodEnd,observedAt}};
  const job = {connectionId:'c',generation:0,leaseToken:'lease',observedAt};
  const record = () => sql.prepare(`SELECT scope,resource_id,billing_account_key,charge_period_start,charge_period_end,
    billed_cost,reported_cost,observed_at,mapping_version FROM cost_records ORDER BY observed_at`).all().map(Object.values);
  async function write(candidate: CollectionPage, lease = job) {
    for (const statement of await vercelBillingDayMarkerWrites(DB,lease,candidate)) await statement.run();
  }
  await write({...page,teamBillingScopeChange:{...page.teamBillingScopeChange!,periodStart:'2026-11-01T08:00:00.000Z'}});
  await write({...page,sources:[{id:'vercel_team_billing',status:'unavailable',error:'upstream_error'}]});
  await write(page,{...job,generation:1});
  assert.deepEqual(record(),[]);
  await write(page);
  await write({...page,teamBillingScopeChange:{...page.teamBillingScopeChange!,observedAt:'2026-11-02T09:00:00.000Z'}});
  const payer = await accountKey('vercel',teamResourceId);
  assert.deepEqual(record(),['2026-11-02T09:00:00.000Z',observedAt].map(at =>
    ['account',teamResourceId,payer,periodStart,periodEnd,null,null,at,'vercel/team-payer-change']));
  const active = (asOf: string) => sql.prepare(`WITH m AS (SELECT NULL AS source_record_key,? AS billing_account_key,? AS charge_period_start,
    ? AS charge_period_end,? AS observed_at,'vercel.daily_billed_cost' AS metric_id,
    'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges' AS source_ref)
    SELECT 1 FROM m WHERE ${activeVercelTeamLedgerDay('?')}`).all(payer,periodStart,periodEnd,periodEnd,asOf).length;
  assert.equal(active(periodEnd),1);
  assert.equal(active('2026-11-02T10:00:00.000Z'),0);
  assert.equal(active(observedAt),0);
});


test('a completed empty Vercel report masks just its payer and Pacific day, survives credential deletion and yields to a later receipt', async () => {
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec('PRAGMA foreign_keys = ON');
  const db = {prepare(query: string) {
    return {bind(...args: SQLInputValue[]) {return {run:() => sql.prepare(query).run(...args)};}};
  }} as unknown as D1Database;
  const day = {periodStart:'2026-03-08T08:00:00.000Z',periodEnd:'2026-03-09T07:00:00.000Z'};
  const after = '2026-03-09T08:00:00.000Z';
  const job = {connectionId:'reader',leaseToken:'lease',generation:0,observedAt:after,historyDate:'2026-03-08'};
  for (const id of ['reader','owner','other']) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
      VALUES (?,'vercel',?,'connected',?,0,'lease')`).run(id,id,after);
  }
  const resourceId = 'organization/org_scope';
  const proof = {resourceId,...day,observedAt:after};
  const empty: CollectionPage = {observations:[],vercelEmptyBillingDay:proof};
  async function store(page: CollectionPage, lease = job) {
    for (const stmt of await vercelBillingDayMarkerWrites(db,lease,page)) await stmt.run();
  }
  const count = () => sql.prepare("SELECT COUNT(*) AS n FROM cost_records WHERE mapping_version='vercel/empty-report'").get()?.n;
  await store(empty); // No pending backfill for the selected date.
  sql.prepare("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('reader',?,?,'pending')").run(job.historyDate,job.historyDate);
  await store({...empty,error:'upstream_error'});
  await store({...empty,vercelEmptyBillingDay:{...proof,resourceId:'organization/team_fixture'}});
  await store({...empty,vercelEmptyBillingDay:{...proof,periodStart:'2026-03-08T07:00:00.000Z'}});
  await store({...empty,vercelEmptyBillingDay:{...proof,observedAt:day.periodStart}});
  await store(empty,{...job,leaseToken:'stale'});
  assert.equal(count(),0);
  const ref = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
  const metric = 'vercel.daily_billed_cost';
  const payerKey = await accountKey('vercel','org_scope');
  for (const [id,scope,key] of [['owner',resourceId,payerKey],['other','organization/org_else',await accountKey('vercel','org_else')]] as const) {
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,focus_input_version,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,'-0.125',?,'daily','account','complete',?)`)
      .run(id,JSON.stringify([metric,scope,'USD',day.periodStart,day.periodEnd]),ref,key,day.periodStart,day.periodEnd,metric,day.periodEnd);
  }
  const active = (asOf: string) => sql.prepare(`SELECT connection_id FROM cost_records m
    WHERE m.billed_cost IS NOT NULL AND m.observed_at <= ? AND ${activeVercelTeamLedgerDay('?')} ORDER BY connection_id`)
    .all(asOf,asOf).map(row=>row.connection_id);
  const visibleMetric = (resource: string,observed: string) => sql.prepare(`WITH m(resource_id,metric_id,coverage,source,currency,period_start,period_end,observed_at)
    AS (VALUES (?,'vercel.daily_effective_cost','account','api','USD',?,?,?)) SELECT 1 FROM m WHERE ${activeVercelTeamObservation()}`)
    .all(resource,day.periodStart,day.periodEnd,observed).length;
  assert.deepEqual(active(after),['other','owner']);
  sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('reader','bad-marker','vercel/empty-report','provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
    .run(ref,payerKey,day.periodStart,day.periodEnd,resourceId,metric,after);
  assert.deepEqual(active(after),['other','owner'],'a malformed marker cannot hide the valid amount');
  assert.equal(visibleMetric(resourceId,after),1);
  sql.exec("DELETE FROM cost_records WHERE source_record_key='bad-marker'");
  await store(empty);
  await store(empty);
  assert.equal(count(),1);
  assert.deepEqual(active(after),['other']);
  assert.equal(visibleMetric(resourceId,after),0);
  assert.equal(visibleMetric('organization/org_else',day.periodEnd),1);
  const later = '2026-03-09T09:00:00.000Z';
  await store({...empty,vercelEmptyBillingDay:{...proof,observedAt:later}});
  assert.deepEqual(active(day.periodEnd),['other','owner']);
  assert.deepEqual(active(after),['other']); // Another empty refresh cannot erase the first receipt.
  await preserveBillingDayMarkers(db,'reader').run();
  sql.exec("DELETE FROM connections WHERE id='reader'");
  assert.deepEqual(active(later),['other']);
  assert.deepEqual(sql.prepare("SELECT billed_cost FROM cost_records WHERE connection_id='owner' AND mapping_version='vercel/2'").get()?.billed_cost,'-0.125');
  const recovered = '2026-03-09T10:00:00.000Z';
  sql.prepare("UPDATE cost_records SET billed_cost='0',observed_at=? WHERE connection_id='owner' AND mapping_version='vercel/2'").run(recovered);
  assert.deepEqual(active(recovered),['other','owner']);
  assert.equal(visibleMetric(resourceId,recovered),1);
});


test('old and new Worker marker probes stay indexed on the upgraded database', () => {
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const oldPredicate = "changed.mapping_version='vercel/team-payer-change'";
  for (const [column,index,current] of [
    ['billing_account_key','vercel_billing_day_marker_payer',activeVercelTeamLedgerDay('?')],
    ['resource_id','vercel_billing_day_marker_resource',activeVercelTeamObservation()]
  ] as const) {
    const oldQuery = `SELECT 1 FROM cost_records changed WHERE ${oldPredicate} AND changed.${column}=? AND changed.charge_period_start=? AND changed.observed_at>=?`;
    const table = column === 'resource_id' ? 'observations' : 'cost_records';
    for (const query of [oldQuery,`SELECT 1 FROM ${table} m WHERE ${current}`]) {
      const plan = sql.prepare('EXPLAIN QUERY PLAN '+query).all(...(query.match(/\?/g)??[]).map(()=>null));
      assert.ok(plan.some(row=>String(row.detail).includes('SEARCH changed USING INDEX '+index)),JSON.stringify(plan));
    }
  }
});
