import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites, loadConnectionCostRecords, loadMonthlyCosts } from '../src/lib/server/cost-records.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { loadProjectHistory } from '../src/lib/server/project-history.ts';
import { loadDashboardSeries } from '../src/lib/server/provider-dashboard.ts';
import { budgetRuleSettings } from '../src/lib/server/alert-thresholds.ts';

const now = '2026-11-03T18:00:00.000Z';
const point: ProviderObservation = {
  resourceId:'organization/org_a', metricId:'vercel.daily_billed_cost', kind:'cost', unit:'money', value:'-0.5001',
  currency:'USD', source:'api', quality:'actual', coverage:'account', completeness:'complete', observedAt:now,
  reportedDate:'2026-11-01', periodStart:'2026-11-01T07:00:00.000Z', periodEnd:'2026-11-02T08:00:00.000Z',
  costEvidence:{billedCost:'-0.5001',effectiveCost:'3.20',billingAccountId:'org_a',focusInputVersion:'1.3'}
};

test('only validated Pacific organization days enter the Vercel FOCUS ledger, including both DST transitions', async () => {
  for (const [date, start, end] of [
    ['2026-11-01',point.periodStart!,point.periodEnd!],
    ['2026-03-08','2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z']
  ] as const) {
    const [record] = await mapCostRecords('vercel','v',[{...point,reportedDate:date,periodStart:start,periodEnd:end}]);
    assert.deepEqual([record?.mappingVersion,record?.chargePeriodStart,record?.chargePeriodEnd,record?.reportedDate,record?.billedCost],
      ['vercel/2',start,end,date,'-0.5001']);
  }
  const bad: Partial<ProviderObservation>[] = [
    {periodStart:'2026-11-01T00:00:00.000Z'}, {periodStart:'2026-11-01T08:00:00.000Z'},
    {periodEnd:'2026-11-02T07:00:00.000Z'}, {periodStart:'2026-11-01T07:00:00.00001Z'},
    {reportedDate:undefined}, {reportedDate:'2026-11-02'}, {resourceId:'organization/org_b'}, {currency:'EUR'},
    {completeness:'partial'}, {observedAt:point.periodStart!}, {costEvidence:{...point.costEvidence,billedCost:'17'}}
  ];
  assert.deepEqual(await mapCostRecords('vercel','v',bad.map(update=>({...point,...update}))),[]);
});

test('a Pacific replay replaces legacy UTC evidence in active reports while preserving its original ledger and metric fields', async () => {
  using sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  const migrate = (file:string) => sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql') && file < '0053').sort()) migrate(file);
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,lease_token) VALUES
    ('v','vercel','Vercel','connected','2026-10-01',0,'test');
    INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,charge_period_start,charge_period_end,billed_cost,effective_cost,focus_input_version,metric_id,grain,scope,completeness,observed_at)
    VALUES ('v','old-source-key','vercel/1','native_focus','original-source','original-account','USD',
      '2026-11-01T00:00:00.000Z','2026-11-02T00:00:00.000Z','9.0001','8.0002','1.3','vercel.daily_billed_cost','daily','account','complete',
      '2026-11-02T18:00:00.000Z')`);
  const metrics = [
    ['vercel.daily_billed_cost','cost','money','USD'], ['vercel.daily_effective_cost','gauge','money','USD'],
    ['vercel.daily_consumed_quantity','period_total','units',''], ['vercel.daily_pricing_quantity','period_total','units','']
  ];
  function seed(table:string, current:boolean) {
    const insert = sql.prepare(`INSERT OR REPLACE INTO ${table} (connection_id,resource_id,metric_id,kind,unit,currency,
      value,period_start,period_end,reported_date,source,quality,coverage,completeness,observed_at)
      VALUES ('v','organization/org_a',?,?,?,?,?,?,?,?,'api','actual','account','complete',?)`);
    for (const [metric,kind,unit,currency] of metrics) insert.run(metric!,kind!,unit!,currency!,current ? '-0.5001':'9.0001',
      current ? point.periodStart!:'2026-11-01T00:00:00.000Z',current ? point.periodEnd!:'2026-11-02T00:00:00.000Z',
      current ? point.reportedDate!:null,current ? now:'2026-11-02T18:00:00.000Z');
  }
  seed('observations',false);
  seed('metric_current',false);
  migrate('0053_vercel_pacific_charge_days.sql');
  migrate('0070_cloudflare_daily_billing_receipts.sql');
  migrate('0083_openrouter_activity_receipts.sql');
  migrate('0113_cloudflare_daily_meter_blocks.sql');
  function statement(query:string, values:SQLInputValue[] = []) {
    return {bind:(...args:SQLInputValue[])=>statement(query,args),all:()=>({results:sql.prepare(query).all(...values)}),
      run:()=>sql.prepare(query).run(...values)};
  }
  const db = {
    prepare:statement,
    async batch(statements: ReturnType<typeof statement>[]) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
  const archived = sql.prepare('SELECT * FROM cost_records WHERE source_record_key = ?').get('old-source-key')!;
  assert.deepEqual([archived.mapping_version,archived.billed_cost,archived.effective_cost,archived.focus_input_version,
    archived.charge_period_start,archived.charge_period_end],['vercel/legacy_utc_day','9.0001','8.0002','1.3',
    '2026-11-01T00:00:00.000Z','2026-11-02T00:00:00.000Z']);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM observations WHERE value='9.0001'").get()?.n,4);
  assert.deepEqual(await queryMetrics(db,{connectionId:'v',limit:20}),[]);
  assert.deepEqual(await budgetRuleSettings(db),[]);
  const fresh = await mapCostRecords('vercel','v',[point]);
  for (const write of costRecordWrites(db,{connectionId:'v',generation:0,leaseToken:'test'},fresh)) await write.run();
  seed('observations',true);
  seed('metric_current',true);
  assert.deepEqual((await loadMonthlyCosts(db,{now:new Date(now)})).totals,[{currency:'USD',amount:'-0.5001'}]);
  assert.deepEqual((await loadConnectionCostRecords(db,'v')).map(row=>row.mappingVersion),['vercel/2']);
  const history = await queryMetrics(db,{connectionId:'v',history:true,limit:20});
  assert.equal(history.length,4);
  assert.ok(history.every(row=>row.periodStart===point.periodStart));
  const chart = await loadDashboardSeries(db,{connectionId:'v',page:1,sections:[],interval:{
    from:'2026-11-01T00:00:00.000Z',to:now,fromDate:'2026-11-01',toDate:'2026-11-03'
  }});
  assert.equal(chart.series.length,4);
  for (const series of chart.series) {
    assert.deepEqual(series.samples.map(sample=>[sample.periodStart,sample.value]),[[point.periodStart,point.value]]);
  }
  const project = await loadProjectHistory(db,new URLSearchParams('from=2026-11-01&to=2026-11-03'),new Date(now));
  assert.deepEqual(project.costs.map(row=>row.unallocated.amount),['-0.5001']);
});
