import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { accountKey, moonshotDailyCharge } from '../../../packages/providers/src/cost-mapping.ts';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { loadDashboardSeries } from '../src/lib/server/provider-dashboard.ts';
import { loadProviderSpend, loadRecentCostSamples } from '../src/lib/server/provider-spend.ts';

function database(sql: DatabaseSync) {
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    return {bind:(...values: SQLInputValue[]) => prepare(query,values),
      all:() => ({results:sql.prepare(query).all(...args)})};
  }
  return {prepare,batch:(statements: ReturnType<typeof prepare>[]) => statements.map(s => s.all())} as unknown as D1Database;
}

test('withdrawn Kimi bills leave current spend and charts while archived and unverified readings stay accessible',async () => {
  using sql = new DatabaseSync(':memory:');
  const db = database(sql);
  const day = '2026-12-01';
  const {periodStart,periodEnd,readyAt} = moonshotReportingDay(day);
  const payer = await accountKey('moonshot','china/test-organization');
  const key = JSON.stringify([moonshotDailyCharge,payer,day]);
  const refreshedAt = '2026-12-02T01:00:00.000Z';
  const withdrawnAt = '2026-12-02T02:00:00.000Z';
  const now = new Date('2026-12-02T03:00:00.000Z');
  sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('wallet','moonshot','Kimi','connected',?,0)`).run(readyAt);
  for (const table of ['metric_current','observations']) {
    sql.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
      quality,coverage,completeness,observed_at,period_start,period_end,reported_date)
      VALUES ('wallet','account',?,'cost','3.00001','money','CNY','api','actual','account','complete',?,?,?,?)`)
      .run(moonshotDailyCharge,readyAt,periodStart,periodEnd,day);
  }
  const query = {connectionId:'wallet',metricId:moonshotDailyCharge,limit:10};
  async function activeReadings() {
    const spend = await loadProviderSpend(db,'moonshot',['wallet'],{now});
    const recent = await loadRecentCostSamples(db);
    const chart = await loadDashboardSeries(db,{connectionId:'wallet',sections:[],page:1,
      interval:{from:periodStart,to:now.toISOString(),fromDate:day,toDate:'2026-12-02'}});
    return [
      (await queryMetrics(db,query)).map(r => r.value),
      (await queryMetrics(db,{...query,history:true})).map(r => r.value),
      spend.reported.map(r => r.amount),recent.results.map(r => r.value),
      chart.series.flatMap(series => series.samples.map(r => r.value))
    ];
  }
  const retained = Array.from({length:5},() => ['3.00001']);
  assert.deepEqual(await activeReadings(),retained,'an independent bill reading can lack verified payer evidence');
  sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
    metric_id,grain,scope,completeness,observed_at)
    VALUES ('wallet',?,'moonshot/1','provider_api','https://platform.kimi.com/docs/admin-api/billing-daily-bills',
      ?,'CNY',?,?,?,'3.00001',?,'daily','account','complete',?)`)
    .run(key,payer,periodStart,periodEnd,day,moonshotDailyCharge,refreshedAt);
  assert.deepEqual(await activeReadings(),retained,'a repeated receipt confirms the unchanged reading');
  sql.exec('SAVEPOINT peer_withdrawal');
  sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('peer','moonshot','Second Admin Key','connected',?,0)`).run(readyAt);
  sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
    metric_id,grain,scope,completeness,observed_at)
    SELECT 'peer',source_record_key,'moonshot/empty_daily_bill',source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,reported_date,NULL,metric_id,grain,scope,'unknown',?
    FROM cost_records WHERE connection_id='wallet'`).run(withdrawnAt);
  assert.deepEqual(await activeReadings(),[[],[],[],[],[]],'a peer key can withdraw the verified organization bill');
  sql.exec('ROLLBACK TO peer_withdrawal; RELEASE peer_withdrawal');
  sql.prepare(`UPDATE cost_records SET mapping_version='moonshot/empty_daily_bill',reported_cost=NULL,
    completeness='unknown',observed_at=? WHERE source_record_key=?`).run(withdrawnAt,key);
  assert.deepEqual(await activeReadings(),[[],[],[],[],[]]);
  assert.deepEqual((await queryMetrics(db,{...query,history:true,includeSupersededEvidence:true})).map(row => row.value),
    ['3.00001']);
});
