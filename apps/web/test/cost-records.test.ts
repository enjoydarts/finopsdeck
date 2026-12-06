import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { accountKey, mapCostRecords, mapNovitaWithdrawals } from '../../../packages/providers/src/cost-mapping.ts';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { loadProviderSpend } from '../src/lib/server/provider-spend.ts';
import { cloudflareOmissionRecords, costRecordWrites, loadConnectionCostRecords, loadMonthlyCosts, retireFalInvoiceCharges, selectMonthlyCostRows, summarizeCostRows } from '../src/lib/server/cost-records.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { loadDashboardSeries } from '../src/lib/server/provider-dashboard.ts';

const posthogVoidMigration = readFileSync(new URL('../../../packages/db/migrations/0158_posthog_void_invoices.sql',import.meta.url),'utf8');
const start = '2026-11-20T00:00:00.000Z';
const end = '2026-11-21T00:00:00.000Z';
const observedAt = '2026-11-24T00:00:00.000Z';
const cloud: ProviderObservation = {
  metricId:'cloudflare.daily_d1_billed_usage_cost',kind:'cost',resourceId:'account',value:'0',unit:'money',currency:'USD',
  observedAt,periodStart:start,periodEnd:end,source:'api',quality:'actual',coverage:'account',completeness:'unknown',
  costEvidence:{billedCost:'0',effectiveCost:'19',contractedCost:'5',billingAccountId:'private-account'}
};

function monthlyCostTestDatabase(sql: DatabaseSync, reads?: {standalone:number;batchSizes:number[]}) {
  sql.exec(posthogVoidMigration);
  function statement(query: string, values: SQLInputValue[] = []) {
    const read = () => ({results:sql.prepare(query).all(...values)});
    return {
      read,
      bind:(...args: SQLInputValue[]) => statement(query,args),
      async all() {
        if (reads) reads.standalone++;
        return read();
      },
      run:async () => sql.prepare(query).run(...values)
    };
  }
  return {
    prepare:statement,
    async batch(statements: ReturnType<typeof statement>[]) {
      reads?.batchSizes.push(statements.length);
      sql.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.read());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
}

test('Kimi assigns closed charge days to the published UTC+8 calendar and deduplicates verified organizations', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const connect=sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at,lease_token) VALUES (?,'moonshot',?,'connected',?,0,'fixture-lease')");
  const firstDay:ProviderObservation={...cloud,metricId:'moonshot.daily_billed_fee',completeness:'complete',
    periodStart:'2026-11-30T16:00:00.000Z',periodEnd:'2026-12-01T16:00:00.000Z',reportedDate:'2026-12-01',
    observedAt:'2026-12-01T23:00:00.000Z',value:'8.00005',costEvidence:{billingAccountId:'global/example'}};
  const priorDay:ProviderObservation={...firstDay,periodStart:'2026-11-29T16:00:00.000Z',periodEnd:firstDay.periodStart,
    reportedDate:'2026-11-30',observedAt:'2026-11-30T23:00:00.000Z',value:'91'};
  const china:ProviderObservation={...firstDay,currency:'CNY',value:'0',costEvidence:{billingAccountId:'china/example'}};
  const corrected:ProviderObservation={...firstDay,value:'7.00001',observedAt:'2026-12-01T23:01:00.000Z'};
  const [reported]=await mapCostRecords('moonshot','duplicate',[{...corrected,costEvidence:{...corrected.costEvidence,billedCost:'150',
    effectiveCost:'151',focusInputVersion:'1.3'}}]);
  assert.ok(reported?.billingAccountKey);
  assert.deepEqual([reported.reportedCost,reported.billedCost,reported.effectiveCost,reported.focusInputVersion,reported.reportedDate,
    reported.chargePeriodStart,reported.chargePeriodEnd,reported.billingPeriodStart],
  ['7.00001',null,null,null,'2026-12-01',firstDay.periodStart,firstDay.periodEnd,null]);
  assert.deepEqual(await mapCostRecords('moonshot','unverified',[
    {...firstDay,costEvidence:undefined},{...firstDay,currency:'CNY'},{...firstDay,value:'-1'},{...firstDay,periodStart:start},
    {...firstDay,reportedDate:'2026-12-02'},{...firstDay,observedAt:'2026-12-01T22:59:59.999Z'},
    {...firstDay,periodStart:'2026-11-30T16:00:00.000001Z',periodEnd:'2026-12-01T16:00:00.000001Z'},
    {...firstDay,metricId:'moonshot.daily_voucher_deduction'}
  ]),[]);
  for (const [id,points] of [['primary',[priorDay,firstDay]],['duplicate',[corrected]],['china',[china]]] as const) {
    connect.run(id,id,start);
    const records=await mapCostRecords('moonshot',id,points);
    for (const statement of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'fixture-lease'},records)) await statement.run();
  }
  const atRelease=await loadMonthlyCosts(db,{now:new Date(firstDay.observedAt)});
  assert.deepEqual(atRelease.reported.byProvider.moonshot?.totals,[{currency:'CNY',amount:'0'},{currency:'USD',amount:'8.00005'}]);
  const summary=await loadMonthlyCosts(db,{now:new Date(corrected.observedAt)});
  assert.deepEqual(summary.reported.byProvider.moonshot?.totals,[{currency:'CNY',amount:'0'},{currency:'USD',amount:'7.00001'}]);
  assert.deepEqual(summary.totals,[]);

  const revisionAt = '2026-12-01T23:02:00.000Z';
  for (const statement of costRecordWrites(db,{connectionId:'primary',generation:0,leaseToken:'fixture-lease'},[
    {...reported,connectionId:'primary',mappingVersion:'moonshot/empty_daily_bill',reportedCost:null,completeness:'unknown',observedAt:revisionAt}
  ])) await statement.run();
  const absent = await loadMonthlyCosts(db,{now:new Date(revisionAt)});
  assert.deepEqual(absent.reported.byProvider.moonshot?.totals,[{currency:'CNY',amount:'0'}]);
  assert.deepEqual((await loadConnectionCostRecords(db,'duplicate')).map(row=>row.reportedCost),[]);
  const restoreAt = '2026-12-01T23:03:00.000Z';
  for (const statement of costRecordWrites(db,{connectionId:'duplicate',generation:0,leaseToken:'fixture-lease'},[
    {...reported,reportedCost:'0',observedAt:restoreAt}
  ])) await statement.run();
  assert.deepEqual((await loadMonthlyCosts(db,{now:new Date(restoreAt)})).reported.byProvider.moonshot?.totals,
    [{currency:'CNY',amount:'0'},{currency:'USD',amount:'0'}]);
});

test('Bunny current charges and ElevenLabs daily base usage retain reported evidence only',async () => {
  const bunny:ProviderObservation = {...cloud,metricId:'bunny.monthly_reported_charges',value:'14.25',periodStart:undefined,periodEnd:undefined};
  const elevenlabs:ProviderObservation = {...cloud,metricId:'elevenlabs.daily_workspace_base_usage_cost',
    resourceId:'workspace/workspace.example',value:'0',currency:'EUR'};
  const [current] = await mapCostRecords('bunny','cdn',[bunny]);
  const [daily] = await mapCostRecords('elevenlabs','audio',[elevenlabs]);
  assert.ok(current && daily);
  assert.deepEqual([current.grain,current.reportedCost,current.billingPeriodStart,current.chargePeriodStart],['month_to_date','14.25',null,null]);
  assert.deepEqual([daily.grain,daily.reportedCost,daily.billingCurrency,daily.billingPeriodStart,daily.chargePeriodStart,daily.chargePeriodEnd,daily.completeness],
    ['daily','0','EUR',null,start,end,'partial']);
  for (const row of [current,daily]) {
    assert.deepEqual([row.billedCost,row.effectiveCost,row.contractedCost,row.listCost,row.billingAccountKey,row.focusInputVersion],Array(6).fill(null));
  }
  assert.deepEqual(await mapCostRecords('bunny','cdn',[
    {...bunny,periodStart:start,periodEnd:end},{...bunny,resourceId:'pull-zone/2'},
    {...bunny,currency:'EUR'},{...bunny,metricId:'bunny.payment_record_amount'},
  ]),[]);
  assert.deepEqual(await mapCostRecords('elevenlabs','audio',[
    {...elevenlabs,periodEnd:observedAt},{...elevenlabs,periodStart:undefined},{...elevenlabs,resourceId:'account'},
    {...elevenlabs,metricId:'elevenlabs.open_invoice_amount'},{...elevenlabs,metricId:'elevenlabs.daily_product_base_usage_cost'},
  ]),[]);
  assert.deepEqual(await mapCostRecords('gandi','registrar',[{...cloud,metricId:'gandi.uninvoiced_term_orders'}]),[]);
});

test('amount provenance migration archives unsupported API readings and keeps attributable values',() => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0020_observation_period_identity']) migrate(name);
  for (const [provider,retired,retained] of [
    ['bunny','bunny.monthly_charges','bunny.account_balance'],
    ['elevenlabs','elevenlabs.daily_base_usage_cost','elevenlabs.characters_used'],
    ['gandi','gandi.outstanding_orders','gandi.account_balance'],
  ]) {
    sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected',?,0)`)
      .run(provider,provider,'fixture',observedAt);
    for (const table of ['observations','metric_current']) {
      const write = sql.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
        quality,coverage,completeness,observed_at,period_start,period_end) VALUES (?,'account',?,?,?,'money','USD',?,'actual','account','unknown',?,?,?)`);
      write.run(provider,retired,'cost','7','api',observedAt,start,end);
      write.run(provider,retained,'balance','2','api',observedAt,null,null);
    }
  }
  migrate('0041_provider_amount_provenance');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM unverified_provider_observations_0041').get()?.n,3);
  for (const table of ['observations','metric_current']) {
    assert.deepEqual(sql.prepare(`SELECT value FROM ${table} ORDER BY connection_id`).all().map(row => row.value),['2','2','2']);
  }
});

test('namespace migration preserves generic legacy values and retains scoped and unrelated observations',() => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0020_observation_period_identity']) migrate(name);
  for (const [provider,metric,scoped] of [
    ['circleci','circleci.recent_runs','organization/reference'],
    ['gitlab','gitlab.used_seats','namespace/1'],
    ['sentry','sentry.accepted_attachment_bytes','project/1']
  ]) {
    sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected',?,0)`)
      .run(provider,provider,'fixture',observedAt);
    for (const table of ['observations','metric_current']) {
      const write = sql.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
        quality,coverage,completeness,observed_at) VALUES (?,?,?,'gauge',?,'count','','api','actual','resource','unknown',?)`);
      write.run(provider,'account',metric,'7',observedAt);
      write.run(provider,scoped,metric,'2',observedAt);
    }
  }
  migrate('0042_namespace_observation_provenance');
  assert.deepEqual(sql.prepare(`SELECT metric_id,value FROM unscoped_provider_observations_0042 ORDER BY metric_id`).all().map(Object.values),
    [['circleci.recent_runs','7'],['gitlab.used_seats','7']]);
  for (const table of ['observations','metric_current']) {
    assert.deepEqual(sql.prepare(`SELECT resource_id FROM ${table} ORDER BY resource_id`).all().map(row => row.resource_id),
      ['account','namespace/1','organization/reference','project/1']);
  }
});

test('cloud provenance migration archives old Hostinger quotes and restores native Civo quota units',() => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0020_observation_period_identity']) migrate(name);
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('hostinger','hostinger','fixture','connected','2026-11-24',0),('civo','civo','fixture','connected','2026-11-24',0)`);
  for (const table of ['observations','metric_current']) {
    const write=sql.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
      quality,coverage,completeness,observed_at) VALUES (?,'account',?,'gauge',?,?,?,'api','actual','account','complete',?)`);
    write.run('hostinger','hostinger.scheduled_renewal_price','8.25','money','USD',observedAt);
    write.run('hostinger','hostinger.active_subscriptions','1','count','',observedAt);
    write.run('civo','civo.memory_mb_used','512','units','',observedAt);
    write.run('civo','civo.disk_gb_limit','250','units','',observedAt);
  }
  migrate('0043_cloud_observation_provenance');
  assert.deepEqual(sql.prepare('SELECT metric_id,value,currency FROM unverified_cloud_observations_0043').all().map(Object.values),
    [['hostinger.scheduled_renewal_price','8.25','USD']]);
  for (const table of ['observations','metric_current']) {
    assert.deepEqual(sql.prepare(`SELECT metric_id,value,unit FROM ${table} ORDER BY metric_id`).all().map(Object.values),
      [['civo.disk_gb_limit','250','gigabytes'],['civo.memory_mb_used','512','megabytes'],['hostinger.active_subscriptions','1','count']]);
  }
});

test('provider provenance migration retains DataForSEO amounts and native NanoGPT precision',() => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0020_observation_period_identity']) migrate(name);
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('search','dataforseo','fixture','connected','2026-11-24',0),('model','nanogpt','fixture','connected','2026-11-24',0)`);
  for (const table of ['observations','metric_current']) {
    const write=db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
      quality,coverage,completeness,observed_at) VALUES (?,'account',?,?,?,?,?,'api','actual','account','complete',?)`);
    write.run('search','dataforseo.daily_spend','cost','0.15332','money','USD',observedAt);
    write.run('model','nanogpt.nano_balance','balance','0.00000000000015','units','',observedAt);
    write.run('model','nanogpt.usd_balance','balance','4.25','money','USD',observedAt);
  }
  migrate('0045_provider_metric_provenance');
  for (const table of ['observations','metric_current']) {
    const values=db.prepare(`SELECT metric_id,kind,value,unit,currency FROM ${table} ORDER BY metric_id`).all().map(Object.values);
    assert.deepEqual(values,[['dataforseo.daily_spend','gauge','0.15332','money','USD'],
      ['nanogpt.nano_balance','balance','0.00000000000015','xno',''],['nanogpt.usd_balance','balance','4.25','money','USD']]);
  }
});

test('ElevenLabs workspace day is counted once across consolidated and child credentials',async () => {
  const parent = 'parent', child = 'child';
  const point:ProviderObservation = {...cloud,metricId:'elevenlabs.daily_workspace_base_usage_cost',resourceId:'workspace/A',value:'20'};
  const rows = [
    ...await mapCostRecords('elevenlabs',parent,[point,{...point,resourceId:'workspace/B',value:'40'},{...point,currency:'EUR',value:'8'}]),
    ...await mapCostRecords('elevenlabs',child,[{...point,observedAt:'2026-11-25T00:00:00.000Z',value:'21'}]),
  ].map(row=>({...row,providerId:'elevenlabs'}));
  const scope = [parent,child].map(id => ({id,providerId:'elevenlabs'}));
  const result = selectMonthlyCostRows(rows,scope);
  assert.deepEqual(result.billable.map(row=>[row.resourceId,row.billingCurrency,row.reportedCost]).sort(),
    [['workspace/A','USD','21'],['workspace/B','USD','40']]);
  assert.equal(result.ambiguous,false);
  assert.ok(result.billable.every(row=>row.billingAccountKey === null && row.billedCost === null && row.completeness === 'partial'));
});

test('Twilio account hierarchy counts whole-account usage once and keeps separate owner scopes',async () => {
  const parent='AC'+'a'.repeat(32), child='AC'+'b'.repeat(32), other='AC'+'c'.repeat(32);
  const mock = async (connectionId:string,sid:string,owner:string,value:string,observedAt:string,currency = 'USD') => {
    const point: ProviderObservation = {...cloud,metricId:'twilio.daily_account_usage_cost',resourceId:'account/'+sid,
      value,observedAt,currency,coverage:owner === sid ? 'account' : 'resource',
      costEvidence:{billingAccountId:owner},completeness:'complete'};
    const [record] = await mapCostRecords('twilio',connectionId,[point]);
    assert.ok(record);
    assert.equal(record.billedCost,null);
    assert.equal(record.billingPeriodStart,null);
    assert.equal(record.chargePeriodStart,start);
    assert.deepEqual(await mapCostRecords('twilio',connectionId,[
      {...point,completeness:'unknown'},{...point,costEvidence:undefined},
      {...point,metricId:'twilio.daily_reported_usage_cost'}, {...point,periodEnd:observedAt},
      {...point,coverage:point.coverage === 'account' ? 'resource':'account'}
    ]),[]);
    return {...record,providerId:'twilio'};
  };
  const revised = '2026-11-24T00:01:00.000Z';
  const [p,pCopy,c,o] = await Promise.all([
    mock('p',parent,parent,'15',observedAt),
    mock('pCopy',parent,parent,'14',revised,'EUR'),
    mock('c',child,parent,'9',revised),
    mock('o',other,other,'3',revised)
  ]);
  const all = [p,pCopy,c,o].map(({connectionId:id,providerId})=>({id,providerId}));
  assert.deepEqual(selectMonthlyCostRows([p,pCopy,c,o],all).billable.map(({connectionId,reportedCost})=>[connectionId,reportedCost]),
    [['pCopy','14'],['o','3']]);
  assert.deepEqual(selectMonthlyCostRows([c,o],all).billable.map(({connectionId})=>connectionId),['c','o']);
});

test('Turso invoice amount due is reported in USD with the source document identity only',async () => {
  const payable:ProviderObservation = {...cloud,metricId:'turso.issued_invoice_amount',resourceId:'organization/team/invoice/INV-1',
    coverage:'resource',completeness:'complete',value:'10.29',costEvidence:undefined,periodStart:undefined,periodEnd:undefined};
  const [record] = await mapCostRecords('turso','t',[payable]);
  assert.ok(record);
  assert.deepEqual([record.reportedCost,record.billedCost,record.chargePeriodStart,record.billingPeriodStart,record.sourceType],
    ['10.29',null,null,null,'provider_api']);
  assert.deepEqual(await mapCostRecords('turso','t',[
    {...payable,currency:'GBP'},{...payable,metricId:'turso.outstanding_invoice_amount'},
    {...payable,metricId:'turso.upcoming_invoice_amount'}, {...payable,periodStart:start,periodEnd:end}
  ]),[]);
});

test('Turso migration preserves issued amounts and archives the obsolete outstanding total',() => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0020_observation_period_identity']) migrate(name);
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('turso','turso','fixture','connected','2026-11-24T00:00:00Z',0)`);
  const record = (table:string,name:string,value:string) => sql.prepare(`INSERT INTO ${table}
    (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
    VALUES ('turso','organization/team',?,'cost',?,'money','USD','api','actual','account','complete',?)`).run(name,value,observedAt);
  for (const table of ['observations','metric_current']) {
    record(table,'turso.outstanding_invoice_amount','6');
    record(table,'turso.issued_invoice_amount','4');
  }
  migrate('0040_turso_invoice_provenance');
  assert.deepEqual(sql.prepare('SELECT value FROM turso_unverified_invoice_observations').all().map(Object.values),[['6']]);
  for (const table of ['observations','metric_current']) {
    assert.deepEqual(sql.prepare('SELECT value FROM '+table).all().map(Object.values),[['4']]);
  }
});

test('fal native invoice charges retain the FOCUS axes, issuer and separate charge dates',async () => {
  const fal:ProviderObservation = {
    ...cloud,metricId:'fal.focus_invoice_billed_cost',resourceId:'billing-account/customer%2Fid/invoice/invoice-1/charge/' +
      encodeURIComponent(start) + '/' + encodeURIComponent(end),value:'-1.25',coverage:'resource',currency:'EUR',
    completeness:'complete',costEvidence:{reportSource:'fal-organization-focus',billingAccountId:'customer/id',
      billedCost:'-1.25',effectiveCost:'0',listCost:'4',contractedCost:'2',
      billingPeriodStart:'2026-11-01T00:00:00.000Z',billingPeriodEnd:'2026-12-01T00:00:00.000Z'}
  };
  const [record] = await mapCostRecords('fal','a',[fal]);
  assert.ok(record);
  assert.deepEqual([record.billedCost,record.reportedCost,record.effectiveCost,record.listCost,record.contractedCost,
    record.chargePeriodStart,record.chargePeriodEnd,record.billingPeriodStart,record.billingPeriodEnd,
    record.sourceType,record.focusInputVersion,record.scope,record.sourceRef],
    ['-1.25',null,'0','4','2',start,end,'2026-11-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',
      'provider_api',null,'resource','https://fal.ai/docs/platform-apis/v1/organization/focus']);
  assert.ok(record.billingAccountKey);
  const [same] = await mapCostRecords('fal','b',[{...fal,
    costEvidence:{...fal.costEvidence,reportSource:'fal-account-focus'}}]);
  assert.equal(same?.sourceRecordKey,record.sourceRecordKey);
  assert.deepEqual(await mapCostRecords('fal','a',[
    {...fal,quality:'estimated'},{...fal,completeness:'unknown'},{...fal,coverage:'account'},
    {...fal,resourceId:'billing-account/wrong/invoice/invoice-1/charge/start/end'},
    {...fal,costEvidence:{...fal.costEvidence,billedCost:'4'}},{...fal,metricId:'fal.daily_billed_usage_cost'},
    {...fal,metricId:'fal.focus_estimated_cost'}, {...fal,periodEnd:undefined}
  ]),[]);
});

test('fal calendar totals count a shared FOCUS billing partition once and retain separate customers and currency',async () => {
  const map = async (connectionId:string,customer:string,invoice:string,value:string,currency:string,at:string) => {
    const [record] = await mapCostRecords('fal',connectionId,[{
      ...cloud,metricId:'fal.focus_invoice_billed_cost',resourceId:'billing-account/'+customer+'/invoice/'+invoice+'/charge/' +
        encodeURIComponent(start)+'/'+encodeURIComponent(end),value,currency,observedAt:at,coverage:'resource',completeness:'complete',
      costEvidence:{reportSource:connectionId === 'root' ? 'fal-organization-focus' : 'fal-account-focus',
        billingAccountId:customer,billedCost:value,billingPeriodStart:start,billingPeriodEnd:end}
    }]);
    assert.ok(record);
    return {...record,providerId:'fal'};
  };
  const revisedAt = '2026-11-24T12:00:00.000Z';
  const rows = await Promise.all([
    map('team','pooled','inv-1','99','EUR',observedAt),
    map('root','pooled','inv-1','1.25','USD',revisedAt),
    map('root','pooled','inv-2','0.50','USD',revisedAt),
    map('root','separate','inv-3','2','EUR',revisedAt)
  ]);
  const result = summarizeCostRows(rows,[{id:'team',providerId:'fal'},{id:'root',providerId:'fal'}]);
  assert.deepEqual(result.totals,[{currency:'EUR',amount:'2'},{currency:'USD',amount:'1.75'}]);
  assert.equal(result.coveredConnections,1);
});

test('fal a successful unreconciled or empty export retires only older confirmed charges it covers',async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  for (const id of ['a','b','other']) sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'fal',?,'connected',?,0,'fixture-lease')`).run(id,id,start);
  const group = (accountId:string):ProviderObservation => ({
    ...cloud,metricId:'fal.focus_invoice_billed_cost',resourceId:'billing-account/'+accountId+'/invoice/INV/charge/' +
      encodeURIComponent(start)+'/'+encodeURIComponent(end),coverage:'resource',completeness:'complete',
    costEvidence:{reportSource:'fal-account-focus',billingAccountId:accountId,billedCost:'0',billingPeriodStart:start,billingPeriodEnd:end}
  });
  const collect = async (connectionId:string,point:ProviderObservation) => {
    for (const stmt of costRecordWrites(db,{connectionId,generation:0,leaseToken:'fixture-lease'},await mapCostRecords('fal',connectionId,[point]))) {
      await stmt.run();
    }
  };
  const at = '2026-11-28T01:00:00.000Z';
  await collect('a',group('shared'));
  await collect('b',group('shared'));
  await collect('other',group('unrelated'));
  const raw = {...group('shared'),metricId:'fal.focus_invoice_unidentified_cost',kind:'gauge' as const};
  const job = {connectionId:'a',generation:0,leaseToken:'fixture-lease',observedAt:at};
  const period = {periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'};
  assert.deepEqual(await retireFalInvoiceCharges(db,job,{observations:[],sources:[{id:'fal-focus-invoice',status:'unavailable'}]},period),[]);
  for (const stmt of await retireFalInvoiceCharges(db,job,{observations:[raw],sources:[{id:'fal-focus-invoice',status:'available'}]},period)) await stmt.run();
  assert.deepEqual(sql.prepare("SELECT connection_id,mapping_version,billed_cost FROM cost_records ORDER BY connection_id").all().map(Object.values),
    [['a','fal/superseded','0'],['b','fal/superseded','0'],['other','fal/1','0']]);
  const now = new Date(at);
  assert.deepEqual((await loadMonthlyCosts(db,{now})).byConnection,{other:[{currency:'USD',amount:'0'}]});
  assert.deepEqual(await loadConnectionCostRecords(db,'a'),[]);
  for (const stmt of await retireFalInvoiceCharges(db,{...job,connectionId:'other'},
    {observations:[],sources:[{id:'fal-focus-invoice',status:'no_data'}]},period)) await stmt.run();
  assert.deepEqual((await loadMonthlyCosts(db,{now})).totals,[]);
});

test('Cloudinary migration preserves undated readings and archives only the old Admin history with unsupported dates',() => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0020_observation_period_identity']) migrate(name);
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('cloud','cloudinary','fixture','connected','2026-11-24T00:00:00Z',0)`);
  const put = sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,
    completeness,observed_at,period_start,period_end,reported_date)
    VALUES ('cloud',?,'cloudinary.credits_used','gauge',?,'credits','api','actual','resource','complete',?,?,?,?)`);
  put.run('environment/demo','35',observedAt,start,end,'2026-11-19');
  put.run('environment/demo','3',observedAt,null,null,'2026-11-24');
  put.run('account/credit-cycle/2026-11-01/2026-11-30','4',observedAt,null,null,null);
  migrate('0039_cloudinary_history_provenance');
  assert.deepEqual(sql.prepare("SELECT value,period_start,period_end,reported_date FROM cloudinary_unverified_history ORDER BY value").all().map(Object.values),
    [['3',null,null,'2026-11-24'],['35',start,end,'2026-11-19']]);
  assert.deepEqual(sql.prepare("SELECT value,reported_date FROM observations ORDER BY value").all().map(Object.values),[['3',null],['4',null]]);
});

test('Bright Data billing, Aircloud usage, and MatMul ledger postings keep different monetary evidence',async () => {
  const daily = {...cloud,completeness:'complete'} as const;
  const bright = {...daily,metricId:'brightdata.daily_cost',value:'-1.25',
    costEvidence:{billingAccountId:'12345',billedCost:'-1.25',effectiveCost:'80'}};
  const [bill] = await mapCostRecords('brightdata','test',[bright]);
  assert.ok(bill);
  assert.deepEqual([bill.billedCost,bill.reportedCost,bill.effectiveCost,bill.chargePeriodStart,bill.billingPeriodStart,bill.mappingVersion],
    ['-1.25',null,null,start,null,'brightdata/2']);
  assert.ok(bill.billingAccountKey);
  assert.deepEqual(await mapCostRecords('brightdata','test',[
    {...bright,completeness:'partial'}, {...bright,currency:'EUR'}, {...bright,periodEnd:observedAt},
    {...bright,costEvidence:{billedCost:'40'}}, {...bright,metricId:'brightdata.daily_product_cost',coverage:'resource'}
  ]),[]);

  const accountId = '307222bb-2d10-4dc7-afde-f2a6413d08cf';
  const usage = {...daily,metricId:'aircloud.daily_cost',resourceId:'account/'+accountId,currency:'EUR',
    costEvidence:{billingAccountId:accountId,billedCost:'0'}};
  const [cost] = await mapCostRecords('aircloud','test',[usage]);
  assert.ok(cost);
  assert.deepEqual([cost.billingCurrency,cost.billedCost,cost.reportedCost,cost.chargePeriodEnd,cost.billingPeriodEnd],
    ['EUR',null,'0',end,null]);
  assert.ok(cost.billingAccountKey);
  assert.deepEqual(await mapCostRecords('aircloud','test',[
    {...usage,costEvidence:undefined},{...usage,resourceId:'different-account'},{...usage,completeness:'partial'},
    {...usage,metricId:'aircloud.invoice_total_due'}
  ]),[]);

  const ledger = {...daily,metricId:'matmul_cloud.daily_posted_usage_cost',value:'12.91',
    periodStart:undefined,periodEnd:undefined,reportedDate:'2026-11-23'};
  const [posting] = await mapCostRecords('matmul_cloud','test',[ledger]);
  assert.ok(posting);
  assert.deepEqual([posting.reportedDate,posting.reportedCost,posting.billedCost,posting.chargePeriodStart,posting.billingAccountKey],
    ['2026-11-23','12.91',null,null,null]);
  assert.deepEqual(await mapCostRecords('matmul_cloud','test',[
    {...ledger,value:'-20'},{...ledger,periodStart:start},{...ledger,metricId:'matmul_cloud.spent_last_24h'},
    {...ledger,metricId:'matmul_cloud.daily_credit_purchase'}
  ]),[]);
});

test('audited billed totals replace legacy readings and deduplicate account revisions without adding posting dates',async () => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts']) migrate(name);
  const db = monthlyCostTestDatabase(sql);
  const add = sql.prepare(`INSERT OR IGNORE INTO connections (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,?,?,'connected',?,0,'fixture-lease')`);
  for (const [id,provider] of [['b-old','brightdata'],['a-old','aircloud']]) add.run(id,provider,id,start);
  const old = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,charge_period_start,charge_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,'old',?,'provider_api','old','USD',?,?,'999',?,'daily','account','complete',?)`);
  old.run('b-old','brightdata/1',start,end,'brightdata.daily_cost',observedAt);
  old.run('a-old','aircloud/1',start,end,'aircloud.daily_cost',observedAt);
  migrate('0038_billed_cost_provenance');
  const now = new Date('2026-11-26T00:00:00.000Z');
  assert.deepEqual((await loadMonthlyCosts(db,{now})).collected.totals,[]);
  assert.deepEqual(await loadConnectionCostRecords(db,'b-old'),[]);
  assert.deepEqual(sql.prepare("SELECT reported_cost,billed_cost FROM cost_records ORDER BY connection_id").all().map(Object.values),
    [['999',null],['999',null]]);

  const write = async (id:string,provider:string,...points:ProviderObservation[]) => {
    add.run(id,provider,id,start);
    for (const statement of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'fixture-lease'},
      await mapCostRecords(provider,id,points))) await statement.run();
  };
  const revisedAt = '2026-11-25T12:00:00.000Z';
  const bright = {...cloud,metricId:'brightdata.daily_cost',value:'3',completeness:'complete',
    costEvidence:{billingAccountId:'12345',billedCost:'3'}} as const;
  await write('b-old','brightdata',bright);
  await write('b-copy','brightdata',{...bright,value:'-1.25',observedAt:revisedAt,
    costEvidence:{billingAccountId:'12345',billedCost:'-1.25'}});
  const accountId = '307222bb-2d10-4dc7-afde-f2a6413d08cf';
  const usage = {...cloud,metricId:'aircloud.daily_cost',resourceId:'account/'+accountId,currency:'EUR',value:'7',
    completeness:'complete',costEvidence:{billingAccountId:accountId}} as const;
  await write('a-old','aircloud',usage);
  await write('a-copy','aircloud',{...usage,currency:'USD',value:'7.80',observedAt:revisedAt});
  await write('matmul','matmul_cloud',{...cloud,metricId:'matmul_cloud.daily_posted_usage_cost',value:'900',
    reportedDate:'2026-11-23',periodStart:undefined,periodEnd:undefined,completeness:'complete',costEvidence:undefined});
  const costs = await loadMonthlyCosts(db,{now});
  assert.deepEqual(costs.totals,[{currency:'USD',amount:'-1.25'}]);
  assert.deepEqual(costs.reported.byProvider.aircloud?.totals,[{currency:'USD',amount:'7.8'}]);
  assert.deepEqual(costs.collected.totals,[{currency:'USD',amount:'6.55'}]);
  assert.deepEqual(costs.reported.byProvider.matmul_cloud,{totals:[{currency:'USD',amount:'900'}],partial:true,providerDates:true});
});

test('Railway active resource fees and Better Stack source dates preserve only confirmed cost evidence', async () => {
  const workspaceId = '98f70058-9f07-4ace-b50b-c10f720f8d6e';
  const railway = {...cloud,metricId:'railway.current_period_resource_cost',resourceId:'workspace/'+workspaceId,
    periodEnd:'2026-12-20T00:00:00.000Z',completeness:'complete' as const,
    costEvidence:{billingAccountId:workspaceId,billedCost:'0',effectiveCost:'97'}};
  const [cycle] = await mapCostRecords('railway','r',[railway]);
  assert.ok(cycle);
  assert.deepEqual([cycle.billingPeriodStart,cycle.billingPeriodEnd,cycle.reportedCost,cycle.billedCost,cycle.effectiveCost],
    [start,railway.periodEnd,'0',null,null]);
  assert.ok(cycle.billingAccountKey);
  assert.deepEqual(await mapCostRecords('railway','r',[
    {...railway,metricId:'railway.agent_spend'}, {...railway,costEvidence:undefined}, {...railway,periodEnd:end},
    {...railway,resourceId:'workspace/unverified'}
  ]),[]);

  const better = {...cloud,metricId:'betterstack.previous_day_account_cost',periodStart:undefined,periodEnd:undefined,
    reportedDate:'2026-11-22',completeness:'complete' as const,providerUpdatedAt:'2028-01-01T00:00:00.000Z',
    costEvidence:{...cloud.costEvidence,billingPeriodStart:'2030-01-01T00:00:00.000Z',billingPeriodEnd:'2031-01-01T00:00:00.000Z'}};
  const [day] = await mapCostRecords('betterstack','b',[better]);
  assert.ok(day);
  assert.deepEqual([day.reportedDate,day.reportedCost,day.billedCost,day.chargePeriodStart,day.chargePeriodEnd,day.billingAccountKey],
    ['2026-11-22','0',null,null,null,null]);
  assert.deepEqual([day.sourceRevision,day.billingPeriodStart,day.billingPeriodEnd],[null,null,null]);
  assert.deepEqual(await mapCostRecords('betterstack','b',[
    {...better,reportedDate:'2026-11-31'}, {...better,periodStart:start,periodEnd:end},
    {...better,metricId:'betterstack.previous_day_product_cost'}, {...better,completeness:'partial'}
  ]),[]);
});

test('active workspace totals deduplicate IDs and date-only spend uses the provider calendar',async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts','0083_openrouter_activity_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const add = sql.prepare(`INSERT OR IGNORE INTO connections (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,?,?,'connected',?,0,'fixture-lease')`);
  const write = async (id:string,provider:string,...points:ProviderObservation[]) => {
    add.run(id,provider,id,start);
    for (const statement of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'fixture-lease'},
      await mapCostRecords(provider,id,points))) await statement.run();
  };
  const restoredAt = '2026-11-25T12:00:00.000Z';
  const better = {...cloud,metricId:'betterstack.previous_day_account_cost',periodStart:undefined,periodEnd:undefined,
    reportedDate:'2026-11-22',completeness:'complete'} as const;
  await write('b','betterstack',better,{...better,reportedDate:'2026-11-21',value:'7.25'},
    {...better,reportedDate:'2026-10-31',value:'800'});
  await write('b','betterstack',{...better,observedAt:restoredAt,value:'-0.25'});
  const resourceId='workspace/98f70058-9f07-4ace-b50b-c10f720f8d6e';
  const railway = {...cloud,metricId:'railway.current_period_resource_cost',resourceId,periodEnd:'2026-12-20T00:00:00.000Z',
    completeness:'complete',value:'12.5',costEvidence:{billingAccountId:resourceId.slice(10)}} as const;
  await write('r','railway',railway,{...railway,metricId:'railway.agent_spend',value:'60'});
  await write('r-copy','railway',{...railway,observedAt:restoredAt,value:'14.50'});
  const now = new Date('2026-11-26T00:00:00.000Z');
  const summary = await loadMonthlyCosts(db,{now});
  assert.deepEqual(summary.totals,[]);
  assert.deepEqual(summary.collected.totals,[]);
  assert.equal(summary.collected.partial,false);
  assert.deepEqual(summary.reported.byProvider.betterstack,
    {totals:[{currency:'USD',amount:'7'}],partial:true,providerDates:true});
  assert.deepEqual(summary.billingCycles.map(row=>[row.providerId,row.connectionId,row.totals,row.partial]),[
    ['railway','r-copy',[{currency:'USD',amount:'14.5'}],true]
  ]);
  assert.equal((await loadProviderSpend(db,'betterstack',['b'],{now})).providerDates,true);
  const visible = await loadConnectionCostRecords(db,'b');
  assert.deepEqual(visible.map(row=>[row.reportedDate,row.billingPeriodStart,row.chargePeriodStart]),
    [['2026-11-22',null,null],['2026-11-21',null,null],['2026-10-31',null,null]]);
  await write('b-copy','betterstack',{...better,value:'999'});
  assert.equal((await loadMonthlyCosts(db,{now})).reported.byProvider.betterstack,undefined);
  assert.deepEqual((await loadProviderSpend(db,'betterstack',['b'],{now})).reportedTotals,[{currency:'USD',amount:'7'}]);
});

test('audited invoice and usage reports preserve their evidenced cost axes and periods', async () => {
  const invoice = {...cloud,resourceId:'invoice/cc4ee4e3-ec5c-4b05-a121-1e5e672cad17',coverage:'resource' as const,
    completeness:'complete' as const,providerUpdatedAt:end};
  const [heroku] = await mapCostRecords('heroku','fixture',[{...invoice,metricId:'heroku.invoice_total'}]);
  assert.ok(heroku);
  assert.deepEqual([heroku.billedCost,heroku.reportedCost,heroku.effectiveCost,heroku.billingPeriodStart,
    heroku.sourceRecordKey,heroku.sourceRevision],
    [null,'0',null,start,JSON.stringify(['heroku.invoice_total',invoice.resourceId]),end]);

  const novita = {...invoice,metricId:'novita.invoice_gross',resourceId:'invoice/bill-001',value:'112.14',reportedDate:'2026-10-01',
    periodStart:'2026-09-30T16:00:00.000Z',periodEnd:'2026-10-31T16:00:00.000Z',
    costEvidence:{billingAccountId:'account-1',billedCost:'112.14',effectiveCost:'100'}};
  const [issued,restated] = await mapCostRecords('novita','fixture',[novita,{
    ...novita,value:'0',costEvidence:{billingAccountId:'account-1',billedCost:'0'}
  }]);
  assert.ok(issued && restated);
  assert.deepEqual([issued.billedCost,issued.reportedCost,issued.effectiveCost,issued.billingPeriodStart,issued.billingPeriodEnd,
    issued.sourceRecordKey,restated.billedCost],
    ['112.14',null,null,novita.periodStart,novita.periodEnd,restated.sourceRecordKey,'0']);
  const [reportedInvoice] = await mapCostRecords('novita','fixture',[
    {...novita,costEvidence:{billingAccountId:'account-1'}}
  ]);
  assert.deepEqual([reportedInvoice?.billedCost,reportedInvoice?.reportedCost],[null,'112.14']);
  assert.deepEqual(await mapCostRecords('novita','fixture',[
    {...novita,metricId:'novita.invoice_payable'},
    {...novita,costEvidence:{billingAccountId:'account-1',billedCost:'100'}},
    {...novita,costEvidence:{billedCost:'112.14'}},
    {...novita,reportedDate:undefined}
  ]),[]);

  const atlas = {...cloud,metricId:'atlas_cloud.daily_model_cost',completeness:'complete' as const};
  const [cost] = await mapCostRecords('atlas_cloud','fixture',[atlas]);
  assert.ok(cost);
  assert.deepEqual([cost.billedCost,cost.reportedCost,cost.chargePeriodStart,cost.billingPeriodStart],
    [null,'0',start,null]);
  assert.ok(cost.billingAccountKey);
  assert.deepEqual(await mapCostRecords('atlas_cloud','fixture',[
    {...atlas,completeness:'partial'}, {...atlas,currency:'EUR'}, {...atlas,resourceId:'model/a',coverage:'resource'},
    {...atlas,periodEnd:observedAt}
  ]),[]);
});

test('a Novita cancellation hides the same account invoice across credentials and is reversible by a later issued revision',async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  sql.exec(posthogVoidMigration);
  const db = {prepare(query: string) {
    return {bind(...args: string[]) {
      return {all: async () => ({results:sql.prepare(query).all(...args)}),run: () => sql.prepare(query).run(...args)};
    }};
  }} as unknown as D1Database;
  const addConnection = sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'novita',?,'connected',?,0,'fixture-lease')`);
  for (const id of ['first','second','unrelated']) addConnection.run(id,id,start);
  const write = (id:string,records: Awaited<ReturnType<typeof mapCostRecords>>) => Promise.all(
    costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'fixture-lease'},records).map(statement=>statement.run()));
  const bill = {...cloud,metricId:'novita.invoice_gross',resourceId:'invoice/m11',value:'6.13',
    reportedDate:'2026-11-01',coverage:'resource',completeness:'complete'} as const;
  const issued = async (id:string,account:string,receipt = observedAt) => write(id,await mapCostRecords('novita',id,[
    {...bill,observedAt:receipt,costEvidence:{billingAccountId:account,billedCost:bill.value}}
  ]));
  await issued('first','invoice-owner');
  await issued('unrelated','another-owner');
  assert.equal((await loadConnectionCostRecords(db,'first'))[0]?.billedCost,'6.13');
  assert.equal((await loadConnectionCostRecords(db,'unrelated'))[0]?.billedCost,'6.13');
  const cancellation = '2026-11-25T00:00:00.000Z';
  await write('second',await mapNovitaWithdrawals('second',[
    {metricId:bill.metricId,resourceId:bill.resourceId,billingAccountId:'invoice-owner',observedAt:cancellation}
  ]));
  await issued('first','invoice-owner');
  assert.deepEqual(await loadConnectionCostRecords(db,'first'),[]);
  assert.deepEqual(await loadConnectionCostRecords(db,'second'),[]);
  assert.equal((await loadConnectionCostRecords(db,'unrelated'))[0]?.billedCost,'6.13');
  sql.exec("DELETE FROM connections WHERE id = 'second'");
  assert.deepEqual(await loadConnectionCostRecords(db,'first'),[]);
  addConnection.run('second','second',start);
  await issued('second','invoice-owner','2026-11-26T00:00:00.000Z');
  assert.equal((await loadConnectionCostRecords(db,'second'))[0]?.billedCost,'6.13');
  assert.deepEqual(await loadConnectionCostRecords(db,'first'),[]);
});

test('audited cost migration quarantines unsupported historical amounts and preserves their raw readings', () => {
  using db = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0015_cost_records']) {
    db.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const add = db.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected',?,0)");
  const reading = db.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
    VALUES (?,'account',?,'cost','5','money','USD','api','actual','account','complete',?)`);
  const record = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    billed_cost,effective_cost,metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api','fixture','USD','5','2',?,
      'billing_cycle','account','complete',?)`);
  for (const [id,metric,version] of [['atlas_cloud','daily_model_cost','1'],['heroku','invoice_total','1'],
    ['novita','invoice_payable','1'],['openai','daily_cost','1'],['novita','invoice_gross','2']] as const) {
    const conn = id+'-'+version;
    const metricId = id+'.'+metric;
    add.run(conn,id,id,start);
    reading.run(conn,metricId,observedAt);
    record.run(conn,metricId,id+'/'+version,metricId,observedAt);
  }
  db.exec(readFileSync(new URL('../../../packages/db/migrations/0036_audited_cost_evidence.sql',import.meta.url),'utf8'));
  const rows = db.prepare('SELECT mapping_version,billed_cost,effective_cost,reported_cost FROM cost_records ORDER BY connection_id').all();
  assert.deepEqual(rows.map(Object.values),[
    ['atlas_cloud/legacy_daily',null,null,'5'], ['heroku/legacy_invoice',null,null,'5'], ['novita/legacy_payable',null,null,'5'],
    ['novita/2','5','2',null], ['openai/1','5','2',null]
  ]);
  assert.equal(db.prepare("SELECT count(*) AS total FROM observations WHERE value='5' AND quality='actual'").get()?.total,5);
});

test('cost axes keep zero and negative adjustments while missing billed amounts stay null', async () => {
  const [zero,credit,contract,estimate] = await mapCostRecords('cloudflare','c',[
    cloud,{...cloud,value:'-1.123456789123456789',costEvidence:{billedCost:'-1.123456789123456789'}},
    {...cloud,value:'5',costEvidence:{contractedCost:'5'}}, {...cloud,value:'5',quality:'estimated'}
  ]);
  assert.equal(zero?.billedCost,'0');
  assert.equal(zero?.effectiveCost,'19');
  assert.match(zero?.billingAccountKey ?? '',/^[a-f0-9]{64}$/);
  assert.equal(credit?.billedCost,'-1.123456789123456789');
  assert.equal(contract?.billedCost,null);
  assert.equal(contract?.reportedCost,'5');
  assert.equal(estimate?.estimatedCost,'5');
  assert.equal(estimate?.billedCost,null);
  assert.equal(estimate?.effectiveCost,null);
});

test('organization billing stores invoice and accrued axes independently of resource allocations', async () => {
  const accrued = {...cloud,metricId:'mongodb_atlas.pending_charges',value:'8.25',costEvidence:undefined};
  const [pending,revision,issued,lateInvoice] = await mapCostRecords('mongodb_atlas','atlas',[
    accrued,
    {...accrued,value:'9.25',periodEnd:observedAt,costEvidence:{billingPeriodEnd:observedAt}},
    {...cloud,metricId:'mongodb_atlas.issued_charges',value:'4.5',costEvidence:{billingAccountId:'atlas-org'}},
    {...cloud,metricId:'mongodb_atlas.issued_charges',value:'6',periodEnd:observedAt,costEvidence:{billingAccountId:'atlas-org'}},
    {...accrued,metricId:'mongodb_atlas.issued_cluster_charges',coverage:'resource'}
  ]);
  assert.equal(pending?.reportedCost,'8.25');
  assert.equal(pending?.billedCost,null);
  assert.equal(pending?.billingPeriodEnd,null);
  assert.equal(revision?.sourceRecordKey,pending?.sourceRecordKey);
  assert.equal(revision?.billingPeriodEnd,observedAt);
  assert.equal(issued?.billedCost,null);
  assert.equal(issued?.reportedCost,'4.5');
  assert.equal(issued?.mappingVersion,'mongodb_atlas/2');
  assert.equal(lateInvoice?.sourceRecordKey,issued?.sourceRecordKey);
  assert.notEqual(issued?.sourceRecordKey,pending?.sourceRecordKey);
  assert.equal((await mapCostRecords('aiven','aiven',[
    {...cloud,metricId:'aiven.invoice_project_cost',coverage:'resource'}
  ])).length,0);
});

test('legacy Atlas invoice totals are reclassified without changing unrelated cost records', () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('atlas','mongodb_atlas','Atlas','connected','2026-10-01',0), ('other','cloudflare','Other','connected','2026-10-01',0)`);
  const add = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billed_cost,reported_cost,metric_id,grain,scope,completeness,observed_at,billing_period_start,billing_period_end)
    VALUES (?,?,?,'provider_api','official-api','USD',?,?,?,'billing_cycle','account','complete',?,?,?)`);
  const issued = 'mongodb_atlas.issued_charges';
  const issuedKey = (periodEnd:string) => JSON.stringify([issued,'organization/test','USD',start,periodEnd]);
  add.run('atlas',issuedKey(end),'mongodb_atlas/1','3',null,issued,end,start,end);
  add.run('atlas',issuedKey(observedAt),'mongodb_atlas/1','0',null,issued,observedAt,start,observedAt);
  add.run('atlas','pending','mongodb_atlas/1',null,'29.8','mongodb_atlas.pending_charges',observedAt,start,observedAt);
  add.run('other','issued','cloudflare/1','8.7',null,'cloudflare.current_period_billed_usage_cost',observedAt,start,end);
  migrate('0028_atlas_invoice_provenance');
  migrate('0028_atlas_invoice_provenance');
  const rows = db.prepare(`SELECT source_record_key,mapping_version,billed_cost,reported_cost,billing_period_end FROM cost_records
    ORDER BY connection_id,source_record_key`).all();
  assert.deepEqual(rows.map(row=>Object.values(row)),[
    [JSON.stringify([issued,'organization/test','USD','2026-11',null]),'mongodb_atlas/2',null,'0',observedAt],
    ['pending','mongodb_atlas/2',null,'29.8',null], ['issued','cloudflare/1','8.7',null,end]
  ]);
});

test('monthly aggregation keeps currencies separate and rejects unclassified Redis stats', async () => {
  async function add(providerId: string, connectionId: string, point: ProviderObservation) {
    const [record] = await mapCostRecords(providerId,connectionId,[point]);
    assert.ok(record);
    return {...record,providerId};
  }
  const usage = {...cloud,coverage:'resource' as const,resourceId:'redis/same',costEvidence:undefined,metricId:'upstash.previous_day_cost'};
  const points = await Promise.all([
    add('cloudflare','cf',cloud),
    add('cloudflare','cf',{...cloud,metricId:'cloudflare.d1_billed_usage_cost',costEvidence:{billedCost:'90'}}),
    add('cloudflare','cf',{...cloud,metricId:'cloudflare.daily_other_billed_usage_cost',currency:'EUR',costEvidence:{billedCost:'-1.5'}}),
    add('openrouter','or1',{...cloud,metricId:'openrouter.daily_inference_cost',value:'5',costEvidence:undefined}),
    add('upstash','up1',{...usage,value:'10.123',metricId:'upstash.monthly_cost',
      periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'})
  ]);
  const connections = [...points.map(row => ({id:row.connectionId,providerId:row.providerId})),{id:'or2',providerId:'openrouter'}];
  const summary = summarizeCostRows(points,[...new Map(connections.map(c=>[c.id,c])).values()]);
  assert.deepEqual(summary.totals,[{currency:'EUR',amount:'-1.5'},{currency:'USD',amount:'0'}]);
  assert.equal(summary.byProvider.upstash,undefined);
  assert.equal(summary.coveredConnections,1);
  const redis = points.find(row=>row.providerId==='upstash');
  assert.deepEqual([redis?.billingCurrency,redis?.reportedCost,redis?.billedCost,redis?.effectiveCost],['USD','10.123',null,null]);
  assert.deepEqual(await mapCostRecords('upstash','up1',[{...usage,value:'2.54',currency:undefined}]),[]);
});

test('organization analytics amounts are reported costs in their original currency', async () => {
  for (const [providerId,currency] of [['openai','EUR'],['anthropic','USD']]) {
    const [record] = await mapCostRecords(providerId,'connection',[{
      ...cloud,metricId:providerId + '.daily_cost',currency,value:'0',costEvidence:undefined
    }]);
    assert.deepEqual([record?.grain,record?.billingCurrency,record?.reportedCost,record?.billedCost,record?.effectiveCost],
      ['daily',currency,'0',null,null]);
  }
});

test('OpenRouter activity, GitHub metered usage and DigitalOcean accrued usage retain independent reported axes', async () => {
  const [inference, ...external] = await mapCostRecords('openrouter','or',[
    {...cloud,metricId:'openrouter.daily_inference_cost',value:'0.20',costEvidence:undefined},
    {...cloud,metricId:'openrouter.daily_byok_inference_cost',value:'14',costEvidence:undefined}
  ]);
  assert.deepEqual([inference?.reportedCost,inference?.billedCost,inference?.mappingVersion],['0.2',null,'openrouter/2']);
  assert.deepEqual(external,[]);
  const [organization, ...details] = await mapCostRecords('github','gh',[
    {...cloud,metricId:'github.daily_metered_cost',costEvidence:{billingAccountId:'1234'}},
    {...cloud,metricId:'github.daily_ai_credit_cost'},
    {...cloud,metricId:'github.daily_net_cost',coverage:'resource'}
  ]);
  assert.deepEqual([organization?.reportedCost,organization?.billedCost,organization?.scope],['0',null,'account']);
  assert.ok(organization?.billingAccountKey);
  assert.deepEqual(details,[]);

  const periodStart = '2026-11-01T00:00:00.000Z';
  const periodEnd = '2026-12-01T00:00:00.000Z';
  const accrued = {...cloud,metricId:'digitalocean.month_to_date_usage',periodStart,periodEnd,value:'3.22',costEvidence:undefined};
  const [usage, invoice, ...withoutRevision] = await mapCostRecords('digitalocean','do',[
    {...accrued,providerUpdatedAt:start},
    {...cloud,metricId:'digitalocean.invoice_total',coverage:'resource',resourceId:'invoice/example',value:'99',costEvidence:undefined},
    accrued,
    {...accrued,providerUpdatedAt:periodEnd}
  ]);
  assert.deepEqual([usage?.grain,usage?.reportedCost,usage?.sourceRevision,usage?.billedCost],['month_to_date','3.22',start,null]);
  assert.deepEqual([invoice?.grain,invoice?.reportedCost,invoice?.billedCost],['billing_cycle','99',null]);
  assert.deepEqual(withoutRevision,[]);
});

test('GitHub monthly spending chooses the latest personal billing day across credentials and keeps organization charges independent', async () => {
  const metricId = 'github.daily_metered_cost';
  const toRecord = async (connectionId: string, kind: 'person' | 'organization', id: string, value: string, observed: string) => {
    const personal = kind === 'person';
    const resourceId = personal ? 'user/' + id : 'organization/fixture';
    const [record] = await mapCostRecords('github',connectionId,[{...cloud,metricId,resourceId,value,observedAt:observed,
      costEvidence:{billingAccountId:personal ? resourceId : id}}]);
    return {...record!,providerId:'github'};
  };
  const rows = await Promise.all([
    toRecord('first','person','123','5',observedAt),
    toRecord('second','person','123','0','2026-11-25T00:00:00.000Z'),
    toRecord('another','person','456','2',observedAt),
    toRecord('org','organization','123','6',observedAt)
  ]);
  const selected = selectMonthlyCostRows(rows,rows.map(({connectionId:id,providerId}) => ({id,providerId})));
  assert.equal(selected.ambiguous,false);
  assert.deepEqual(selected.billable.map(row => [row.connectionId,row.reportedCost]).sort(),[
    ['another','2'],['org','6'],['second','0']
  ]);
});

test('a legacy GitHub organization can only overlap connections without verified personal scope', async () => {
  const metricId = 'github.daily_metered_cost';
  const [legacy] = await mapCostRecords('github','legacy',[{...cloud,metricId,resourceId:'organization/legacy',costEvidence:undefined}]);
  const [personal] = await mapCostRecords('github','personal',[{...cloud,metricId,resourceId:'user/123',costEvidence:{billingAccountId:'user/123'}}]);
  const rows = [legacy!,personal!].map(record => ({...record,providerId:'github'}));
  const connections = rows.map(row => ({id:row.connectionId,providerId:'github'}));
  const mixed = selectMonthlyCostRows(rows,connections);
  assert.equal(mixed.ambiguous,false);
  assert.deepEqual(mixed.billable.map(row => row.connectionId).sort(),['legacy','personal']);
  const unknown = selectMonthlyCostRows(rows,[...connections,{id:'unresolved',providerId:'github'}]);
  assert.equal(unknown.ambiguous,true);
  assert.deepEqual(unknown.billable.map(row => row.connectionId),['personal']);
  const noPersonalReport = selectMonthlyCostRows(rows.slice(0,1),connections);
  assert.equal(noPersonalReport.ambiguous,true);
  assert.deepEqual(noPersonalReport.billable,[]);
  const secondOrg = {...rows[0]!,connectionId:'another-organization'};
  const twoOrganizations = selectMonthlyCostRows([...rows,secondOrg],[...connections,{id:secondOrg.connectionId,providerId:'github'}]);
  assert.equal(twoOrganizations.ambiguous,true);
  assert.deepEqual(twoOrganizations.billable.map(row => row.connectionId),['personal']);
});

test('withdrawing the only personal GitHub day preserves independent legacy organization spend in both monthly views', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts','0083_openrouter_activity_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const reads = {standalone:0,batchSizes:[] as number[]};
  const db = monthlyCostTestDatabase(sql,reads);
  const add = sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'github',?,'connected',?,0,'lease')`);
  const metricId = 'github.daily_metered_cost';
  for (const [id,personal,value] of [['org',false,'6'],['personal',true,'2']] as const) {
    add.run(id,id,start);
    const records = await mapCostRecords('github',id,[{...cloud,metricId,value,
      resourceId:personal?'user/55':'organization/org',costEvidence:personal?{billingAccountId:'user/55'}:undefined}]);
    for (const write of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'lease'},records)) await write.run();
  }
  sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,scope,grain,completeness,observed_at)
    SELECT connection_id,json_array('github/personal-absence',billing_account_key,charge_period_start),'github/personal-absence',
      source_type,source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,'user/55',
      metric_id,scope,grain,'unknown',observed_at FROM cost_records WHERE connection_id='personal'`).run();
  const now = new Date(observedAt);
  const independent = [{currency:'USD',amount:'6'}];
  assert.deepEqual((await loadMonthlyCosts(db,{now})).collected.totals,independent);
  assert.deepEqual(reads,{standalone:1,batchSizes:[3]});
  const selected = ['org','personal'];
  assert.deepEqual((await loadProviderSpend(db,'github',selected,{now})).reportedTotals,independent);
  assert.deepEqual(reads,{standalone:4,batchSizes:[3]});
  sql.exec("DELETE FROM cost_records WHERE connection_id='personal' AND mapping_version='github/1'");
  assert.deepEqual((await loadMonthlyCosts(db,{now})).collected.totals,independent,'a missing first day still proves personal scope');
  add.run('unresolved','unresolved',start);
  assert.deepEqual((await loadMonthlyCosts(db,{now})).collected.totals,[]);
  assert.deepEqual((await loadProviderSpend(db,'github',selected,{now})).reportedTotals,independent);
  assert.deepEqual((await loadProviderSpend(db,'github',[...selected,'unresolved'],{now})).reportedTotals,[]);
  const history = await mapCostRecords('github','unresolved',[{...cloud,metricId,resourceId:'user/99',value:'2',
    costEvidence:{billingAccountId:'user/99'},periodStart:'2026-10-23T00:00:00.000Z',periodEnd:'2026-10-24T00:00:00.000Z',
    observedAt:'2026-10-24T12:00:00.000Z'}]);
  for (const write of costRecordWrites(db,{connectionId:'unresolved',generation:0,leaseToken:'lease'},history)) await write.run();
  assert.deepEqual((await loadMonthlyCosts(db,{now})).collected.totals,independent,'prior personal charges establish scope without entering this month');
  sql.exec("UPDATE cost_records SET source_ref='unknown' WHERE connection_id='unresolved'");
  assert.deepEqual((await loadMonthlyCosts(db,{now})).collected.totals,[],'an unverified source cannot attest to personal scope');
});

test('OpenRouter migration retains legacy readings and excludes unconfirmed account scope from totals', async () => {
  using sql = new DatabaseSync(':memory:');
  const migrate = (name:string) => sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0014_collection_history');
  migrate('0015_cost_records');
  migrate('0037_reported_cost_dates');
  migrate('0070_cloudflare_daily_billing_receipts');
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('old','openrouter','OpenRouter','connected','2026-11-01',0),('another','other','Other','connected','2026-11-01',0)`);
  const metric = 'openrouter.daily_inference_cost';
  const add = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billed_cost,reported_cost,metric_id,grain,scope,completeness,observed_at,charge_period_start,charge_period_end)
    VALUES (?,?,'openrouter/1','provider_api','source','USD',?,NULL,?,'daily','account','complete',?,?,?)`);
  const key = JSON.stringify([metric,'account','USD',start,end]);
  add.run('old',key,'0',metric,observedAt,start,end);
  add.run('another','unrelated','1',metric,observedAt,start,end);
  migrate('0030_openrouter_activity_provenance');
  migrate('0030_openrouter_activity_provenance');
  const before = sql.prepare(`SELECT source_record_key,mapping_version,billed_cost,reported_cost,completeness
    FROM cost_records WHERE connection_id='old'`).get();
  assert.deepEqual(Object.values(before ?? {}),[key,'openrouter/scope_pending',null,'0','unknown']);
  assert.equal(sql.prepare("SELECT billed_cost FROM cost_records WHERE connection_id='another'").get()?.billed_cost,'1');
  const db = monthlyCostTestDatabase(sql);
  assert.deepEqual((await loadProviderSpend(db,'openrouter',['old'],{now:new Date(observedAt)})).reportedTotals,[]);
  assert.equal((await loadMonthlyCosts(db,{now:new Date(observedAt)})).reported.byProvider.openrouter,undefined);
  const [confirmed] = await mapCostRecords('openrouter','old',[{...cloud,metricId:metric,value:'2.50',costEvidence:undefined}]);
  assert.equal(confirmed?.sourceRecordKey,key);
  sql.prepare("UPDATE cost_records SET mapping_version=?,reported_cost=?,completeness=? WHERE connection_id='old'")
    .run(confirmed!.mappingVersion,confirmed!.reportedCost,confirmed!.completeness);
  assert.deepEqual((await loadProviderSpend(db,'openrouter',['old'],{now:new Date(observedAt)})).reportedTotals,[{currency:'USD',amount:'2.5'}]);
});

test('Aiven and Elastic ledger rows retain upstream report provenance and never normalize native credits as money', async () => {
  const [invoice, marketplace] = await mapCostRecords('aiven','aiven',[
    {...cloud,metricId:'aiven.invoice_total',currency:'EUR',costEvidence:{billedCost:'0'}},
    {...cloud,metricId:'aiven.marketplace_cost',value:'4.25',costEvidence:undefined}
  ]);
  assert.deepEqual([invoice?.billingCurrency,invoice?.billedCost,invoice?.reportedCost],['EUR','0',null]);
  assert.match(invoice?.sourceRef ?? '',/#operation\/OrganizationBillingInvoiceList$/);
  assert.deepEqual([marketplace?.billingCurrency,marketplace?.billedCost,marketplace?.reportedCost],['USD',null,'4.25']);
  assert.match(marketplace?.sourceRef ?? '',/#operation\/BillingGroupFeeBreakdownAggregate$/);
  const [paid, ...other] = await mapCostRecords('elastic_cloud','elastic',[
    {...cloud,metricId:'elastic_cloud.paid_invoice_total'},
    {...cloud,metricId:'elastic_cloud.daily_consumption',unit:'credits'},
    {...cloud,metricId:'elastic_cloud.prepaid_balance',unit:'credits'}
  ]);
  assert.equal(paid?.billedCost,null);
  assert.equal(paid?.reportedCost,'0');
  assert.equal(paid?.mappingVersion,'elastic_cloud/2');
  assert.match(paid?.sourceRef ?? '',/\/operation-gethistoryv1$/);
  assert.deepEqual(other,[]);
  assert.deepEqual(await mapCostRecords('clickhouse_cloud','clickhouse',[
    {...cloud,metricId:'clickhouse_cloud.daily_usage_cost',unit:'credits'}
  ]),[]);
});

test('Elastic migration preserves the reported payment and stops treating it as invoice-currency billed cost', () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('elastic','elastic_cloud','Elastic','connected','2026-10-01',0), ('other','test','Other','connected','2026-10-01',0)`);
  const insert = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billed_cost,metric_id,grain,scope,resource_id,completeness,observed_at)
    VALUES (?,'invoice','elastic_cloud/1','provider_api','official-api',?,'0','elastic_cloud.paid_invoice_total',
      'billing_cycle','resource','invoice/1','complete',?)`);
  insert.run('elastic','EUR',observedAt);
  insert.run('other','USD',observedAt);
  migrate('0029_elastic_payment_provenance');
  migrate('0029_elastic_payment_provenance');
  const rows = db.prepare(`SELECT source_record_key,mapping_version,billed_cost,reported_cost,billing_currency FROM cost_records
    ORDER BY connection_id`).all();
  assert.deepEqual(rows.map(row=>Object.values(row)),[
    ['invoice','elastic_cloud/2',null,'0','EUR'], ['invoice','elastic_cloud/1','0',null,'USD']
  ]);
});

test('OCI excludes same-day tenancy totals whose organizational coverage may overlap', async () => {
  const nextDay = '2026-11-22T00:00:00.000Z';
  const connections = ['parent','parent-copy','child'].map(id => ({id,providerId:'oci'}));
  const reported = {...cloud,metricId:'oci.daily_cost',value:'10'};
  const rows = (await Promise.all([
    mapCostRecords('oci','parent',[{...reported,costEvidence:{billingAccountId:'parent'}}]),
    mapCostRecords('oci','parent-copy',[{...reported,costEvidence:{billingAccountId:'parent'},observedAt:nextDay}]),
    mapCostRecords('oci','child',[
      {...reported,value:'2',costEvidence:{billingAccountId:'child'}},
      {...reported,value:'4',periodStart:end,periodEnd:nextDay,costEvidence:{billingAccountId:'child'}}
    ])
  ])).flat().map(row => ({...row,providerId:'oci'}));
  const combined = selectMonthlyCostRows(rows,connections);
  assert.equal(combined.selected.length,3);
  assert.equal(combined.ambiguous,true);
  assert.deepEqual(combined.billable.map(row=>[row.connectionId,row.reportedCost]),[['child','4']]);
  const parent = selectMonthlyCostRows(rows.filter(row=>row.connectionId.startsWith('parent')),connections.slice(0,2));
  assert.equal(parent.ambiguous,false);
  assert.deepEqual(parent.billable.map(row=>[row.connectionId,row.reportedCost]),[['parent','10']]);
});

test('Datadog estimate migration preserves values and changes the estimates only', () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (file:string) => db.exec(readFileSync(new URL(`../../../packages/db/migrations/${file}.sql`,import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('dd','datadog','Datadog','connected','2026-11-24T00:00:00.000Z',0),
      ('another','cloudflare','Cloudflare','connected','2026-11-24T00:00:00.000Z',0);`);
  const insert = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,
    source_ref,billing_currency,estimated_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?, 'test/1','estimate','previous-source','EUR',?,?,'billing_cycle','account','complete',?)`);
  insert.run('dd','estimate','2.123456789012345678','datadog.estimated_cost',observedAt);
  insert.run('dd','other','8','datadog.historical_cost',observedAt);
  insert.run('another','different-connection','10','datadog.estimated_cost',observedAt);
  migrate('0026_datadog_estimate_provenance');
  migrate('0026_datadog_estimate_provenance');
  assert.deepEqual(db.prepare(`SELECT source_record_key,source_ref,grain,estimated_cost,billing_currency,billed_cost
    FROM cost_records ORDER BY source_record_key`).all().map(row => Object.values(row)),[
    ['different-connection','previous-source','billing_cycle','10','EUR',null],
    ['estimate','https://docs.datadoghq.com/api/latest/usage-metering/get-estimated-cost-across-your-account/',
      'month_to_date','2.123456789012345678','EUR',null],
    ['other','previous-source','billing_cycle','8','EUR',null]
  ]);
});

test('connection metric tabs separate monetary forecasts from usage in current and historical readings', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0013_collection_inventory','0014_collection_history','0015_cost_records','0020_observation_period_identity',
    '0037_reported_cost_dates','0080_moonshot_wallet_receipts','0083_openrouter_activity_receipts','0113_cloudflare_daily_meter_blocks',
    '0124_issued_forecast_samples','0158_posthog_void_invoices']) {
    sql.exec(readFileSync(new URL(`../../../packages/db/migrations/${name}.sql`,import.meta.url),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES ('dd','datadog','Datadog','connected','2026-11-24T00:00:00.000Z',0),
      ('vc','vercel','Vercel','connected','2026-11-24T00:00:00.000Z',0);`);
  for (const table of ['metric_current','observations']) {
    const insert = sql.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
      quality,coverage,completeness,observed_at) VALUES (?,'account',?,?,'1',?,?,'api','actual','account','complete',?)`);
    insert.run('dd','datadog.projected_cost','gauge','money','EUR',observedAt);
    insert.run('vc','vercel.daily_effective_cost','gauge','money','USD',observedAt);
    insert.run('vc','vercel.daily_consumed_quantity','period_total','units','',observedAt);
    sql.exec(`UPDATE ${table} SET period_start='2026-11-20T08:00:00.000Z',period_end='2026-11-21T08:00:00.000Z',
      reported_date='2026-11-20' WHERE connection_id='vc'`);
  }
  const db = {prepare(query:string) { return {bind(...args:Array<string|number>) {
    return {all:async () => ({results:sql.prepare(query).all(...args)})};
  }}; }} as unknown as D1Database;
  for (const history of [false,true]) {
    const rows = (kinds:readonly string[]) => queryMetrics(db,{history,limit:10,kinds,financialKinds:true});
    assert.deepEqual((await rows(['cost'])).map(row => row.metricId),['datadog.projected_cost','vercel.daily_effective_cost']);
    assert.deepEqual((await rows(['gauge','period_total'])).map(row => row.metricId),['vercel.daily_consumed_quantity']);
  }
});

test('legacy migration retains Cloudflare reported amount with an unknown billing axis', () => {
  const db = new DatabaseSync(':memory:');
  const migrate = (file: string) => db.exec(readFileSync(new URL(`../../../packages/db/migrations/${file}.sql`,import.meta.url),'utf8'));
  try {
    migrate('0001_initial');
    db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('c','cloudflare','CF','connected','2026-01-01',0);
      INSERT INTO observations (connection_id,resource_id,metric_id,kind,unit,value,currency,source,quality,coverage,completeness,observed_at,period_start)
      VALUES ('c','account','cloudflare.current_period_billed_usage_cost','cost','money','123.456','USD','api','actual','account','unknown',
        '2026-11-25T00:00:00.000Z','2026-11-01T00:00:00.000Z');`);
    migrate('0015_cost_records');
    assert.deepEqual({...db.prepare('SELECT billed_cost,reported_cost FROM cost_records').get()}, {billed_cost:null,reported_cost:'123.456'});
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM observations').get()?.count,1);
  } finally { db.close(); }
});

test('Vercel FOCUS counts each billed organization and Pacific day once, independent of effective cost', async () => {
  const observation: ProviderObservation = {...cloud,metricId:'vercel.daily_billed_cost',resourceId:'organization/org_a',
    completeness:'complete',periodStart:'2026-11-20T08:00:00.000Z',periodEnd:'2026-11-21T08:00:00.000Z',reportedDate:'2026-11-20',
    value:'11.25',costEvidence:{billingAccountId:'org_a',billedCost:'11.25',effectiveCost:'50',focusInputVersion:'1.3'}};
  const connections = ['old','new','other'].map(id => ({id,providerId:'vercel'}));
  const rows = (await Promise.all([
    mapCostRecords('vercel','old',[observation]),
    mapCostRecords('vercel','new',[{...observation,observedAt:'2026-11-25T00:00:00.000Z',value:'10.5',
      costEvidence:{...observation.costEvidence,billedCost:'10.5'}}]),
    mapCostRecords('vercel','other',[{...observation,resourceId:'organization/org_b',value:'-0.5',
      costEvidence:{...observation.costEvidence,billingAccountId:'org_b',billedCost:'-0.5'}}])
  ])).flat().map(row => ({...row,providerId:'vercel'}));
  assert.deepEqual(summarizeCostRows(rows,connections).byProvider.vercel,[{currency:'USD',amount:'10'}]);
  assert.equal(rows[1]?.effectiveCost,'50');
  assert.equal(rows[1]?.focusInputVersion,'1.3');
  assert.equal(rows[1]?.sourceType,'native_focus');
});

test('Vercel self-billed team days persist independently of organizations and deduplicate replacement credentials', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const point: ProviderObservation = {...cloud,metricId:'vercel.daily_billed_cost',reportedDate:'2026-11-20',
    resourceId:'team/team_ABC',completeness:'complete',periodStart:'2026-11-20T08:00:00.000Z',periodEnd:'2026-11-21T08:00:00.000Z',
    value:'5',costEvidence:{billingAccountId:'team_ABC',billedCost:'5',focusInputVersion:'1.3'}};
  const insert = sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'vercel',?,'connected',?,0,'lease')`);
  for (const [id,resource,account,value] of [['first',point.resourceId,'team_ABC','5'],
    ['duplicate',point.resourceId,'team_ABC','0'],['another','team/team_DEF','team_DEF','-0.5'],
    ['org','organization/team_ABC','team_ABC','8'],['parent-paid',point.resourceId,'org_parent','50']] as const) {
    insert.run(id,id,start);
    const records = await mapCostRecords('vercel',id,[{...point,resourceId:resource,value,
      observedAt:id === 'duplicate' ? '2026-11-24T01:00:00.000Z' : observedAt,
      costEvidence:{...point.costEvidence,billingAccountId:account,billedCost:value}}]);
    if (id === 'parent-paid') assert.deepEqual(records,[]);
    else assert.deepEqual([records[0]?.mappingVersion,records[0]?.sourceType,records[0]?.billedCost,records[0]?.effectiveCost,
      records[0]?.reportedCost,records[0]?.listCost,records[0]?.contractedCost],['vercel/2','native_focus',value,null,null,null,null]);
    for (const write of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'lease'},records)) await write.run();
  }
  const now = new Date('2026-11-24T02:00:00.000Z');
  assert.deepEqual((await loadMonthlyCosts(db,{now})).byProvider.vercel,[{currency:'USD',amount:'7.5'}]);
  const [priced] = await mapCostRecords('vercel','priced',[{...point,costEvidence:{...point.costEvidence,
    effectiveCost:'8.21',listCost:'12',contractedCost:'9.5'}}]);
  assert.deepEqual([priced?.billedCost,priced?.effectiveCost,priced?.listCost,priced?.contractedCost],['5','8.21','12','9.5']);
  assert.deepEqual(await mapCostRecords('vercel','unverified',[{...point,costEvidence:{billedCost:'5',focusInputVersion:'1.3'}}]),[]);
  for (const id of ['team_', 'team_a/b','team_a?b','team_'+'a'.repeat(256)]) {
    assert.deepEqual(await mapCostRecords('vercel','bad',[{...point,resourceId:'team/'+id,
      costEvidence:{...point.costEvidence,billingAccountId:id}}]),[]);
  }
});

test('Vercel parent payer correction retires only the matching team day and retains raw observation history', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0013_collection_inventory','0014_collection_history','0015_cost_records','0037_reported_cost_dates',
    '0070_cloudflare_daily_billing_receipts','0083_openrouter_activity_receipts','0113_cloudflare_daily_meter_blocks']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const date = '2026-11-20', periodStart = date+'T08:00:00.000Z', periodEnd = '2026-11-21T08:00:00.000Z';
  const add = sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'vercel',?,'connected',?,0,'lease')`);
  for (const id of ['team','parent','marker']) add.run(id,id,start);
  const write = async (id:string,resourceId:string,billedCost:string,at:string) => {
    const metricId = 'vercel.daily_billed_cost';
    const records = await mapCostRecords('vercel',id,[{...cloud,metricId,resourceId,value:billedCost,
      completeness:'complete',periodStart,periodEnd,reportedDate:date,observedAt:at,
      costEvidence:{billingAccountId:resourceId.split('/')[1]!,billedCost,focusInputVersion:'1.3'}}]);
    for (const statement of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'lease'},records)) await statement.run();
    for (const metric of [metricId,'vercel.daily_effective_cost']) {
      sql.prepare(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,
        source,quality,coverage,completeness,observed_at,period_start,period_end)
        VALUES (?,?,?,?,?,'money','USD','api','actual','account','complete',?,?,?)`)
        .run(id,resourceId,metric,metric === metricId ? 'cost' : 'gauge',billedCost,at,periodStart,periodEnd);
      sql.prepare(`INSERT OR REPLACE INTO metric_current SELECT * FROM observations
        WHERE connection_id=? AND metric_id=? AND observed_at=?`).run(id,metric,at);

    }
  };
  await write('team','team/team_1','5',observedAt);
  await write('parent','organization/org_1','8',observedAt);
  const correction = '2026-11-24T01:00:00.000Z';
  sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
    billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT 'marker','payer-change','vercel/team-payer-change','provider_api',source_ref,billing_account_key,billing_currency,
      charge_period_start,charge_period_end,'team/team_1',metric_id,grain,scope,'unknown',? FROM cost_records WHERE connection_id='team'`).run(correction);
  const total = async (at:string) => (await loadMonthlyCosts(db,{now:new Date(at)})).byProvider.vercel;
  assert.deepEqual(await total(observedAt),[{currency:'USD',amount:'13'}]);
  assert.deepEqual(await total(correction),[{currency:'USD',amount:'8'}]);
  assert.deepEqual(await loadConnectionCostRecords(db,'team'),[]);
  const spend = await loadProviderSpend(db,'vercel',['team'],{now:new Date(correction)});
  assert.deepEqual(spend.totals,[]);
  assert.deepEqual(spend.reported,[]);
  const series = () => loadDashboardSeries(db,{connectionId:'team',sections:[],page:1,
    interval:{from:periodStart,to:correction,fromDate:date,toDate:correction.slice(0,10)}});
  assert.deepEqual((await series()).series,[]);
  const query = {connectionId:'team',history:true,limit:10};
  assert.deepEqual(await queryMetrics(db,query),[]);
  assert.equal((await queryMetrics(db,{...query,includeSupersededEvidence:true})).length,2);
  const restored = '2026-11-24T02:00:00.000Z';
  await write('team','team/team_1','0',restored);
  assert.deepEqual((await loadConnectionCostRecords(db,'team')).map(row => row.billedCost),['0']);
  assert.deepEqual((await queryMetrics(db,query)).map(row => row.value),['0','0']);
  assert.deepEqual((await series()).series.map(row => row.samples.map(point => point.value)),[['0'],['0']]);
});

test('Scaleway, Grafana Cloud and Qdrant Cloud preserve the original scope and amount on the reported axis', async () => {
  const november = {periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'};
  const october = {periodStart:'2026-10-01T00:00:00.000Z',periodEnd:november.periodStart};
  const evidence = {billingAccountId:'synthetic-organization',billedCost:'42',effectiveCost:'13',
    contractedCost:'22',listCost:'50',focusInputVersion:'1.2'};
  const consumption: ProviderObservation = {...cloud,...november,metricId:'scaleway.current_month_consumption',
    resourceId:'organization/synthetic-organization',currency:'EUR',value:'-0.000000007',costEvidence:evidence};
  const qdrant: ProviderObservation = {...cloud,...november,metricId:'qdrant.monthly_metered_cost',
    resourceId:'account/synthetic-organization',value:'0',costEvidence:evidence};
  const [scaleway,grafana,qdrantRows] = await Promise.all([
    mapCostRecords('scaleway','s',[consumption,
      {...consumption,...october,metricId:'scaleway.invoice_taxed_total',resourceId:'organization/synthetic-organization/invoice/9',coverage:'resource',value:'18.5'},
      {...consumption,...october,value:'9.25'}]),
    mapCostRecords('grafana','g',[{...cloud,...october,metricId:'grafana.previous_month_product_charge',
      resourceId:'organization/synthetic-organization/hg',value:'3.25',coverage:'resource',costEvidence:{...evidence,serviceName:'Traces'}}]),
    mapCostRecords('qdrant','q',[qdrant,{...qdrant,...october,value:'1.23456'},
      {...qdrant,metricId:'qdrant.monthly_net_usage_cost',value:'9'},
      {...qdrant,periodStart:start},{...qdrant,costEvidence:undefined},{...qdrant,currency:undefined}])
  ]);
  assert.equal(scaleway.length,3);
  assert.equal(grafana.length,1);
  assert.equal(qdrantRows.length,2);
  for (const row of [...scaleway,...grafana,...qdrantRows]) {
    assert.equal(row.sourceType,'provider_api');
    assert.deepEqual([row.billedCost,row.effectiveCost,row.listCost,row.contractedCost,row.focusInputVersion],Array(5).fill(null));
    assert.match(row.billingAccountKey ?? '',/^[a-f0-9]{64}$/);
    assert.match(row.sourceRef,/^https:\/\//);
  }
  assert.notEqual(scaleway[0]?.billingAccountKey,qdrantRows[0]?.billingAccountKey);
  assert.deepEqual([...scaleway,...grafana,...qdrantRows].map(row => [row.grain,row.reportedCost,row.billingCurrency,row.billingPeriodStart,row.billingPeriodEnd]),[
    ['month_to_date','-0.000000007','EUR',november.periodStart,november.periodEnd],
    ['billing_cycle','18.5','EUR',october.periodStart,october.periodEnd],
    ['billing_cycle','9.25','EUR',october.periodStart,october.periodEnd],
    ['billing_cycle','3.25','USD',october.periodStart,october.periodEnd],
    ['month_to_date','0','USD',november.periodStart,november.periodEnd],
    ['billing_cycle','1.23456','USD',october.periodStart,october.periodEnd]
  ]);
  assert.equal(grafana[0]?.serviceName,'Traces');
  assert.equal(grafana[0]?.resourceId,'organization/synthetic-organization/hg');
});

test('issued Fastly, Linode and Vultr invoice amounts retain their document scope and real billed-cost evidence', async () => {
  const evidence = {billingAccountId:'synthetic-invoice-account',billedCost:'-7.25',effectiveCost:'42',
    listCost:'50',contractedCost:'22',focusInputVersion:'1.4'};
  const october = {periodStart:'2026-10-01T00:00:00.000Z',periodEnd:'2026-11-01T00:00:00.000Z'};
  const invoice: ProviderObservation = {...cloud,...october,metricId:'fastly.invoiced_amount',resourceId:'invoice/123',
    currency:'EUR',value:'-7.25',costEvidence:evidence,providerUpdatedAt:observedAt};
  const [fastly,revised] = await mapCostRecords('fastly','f',[invoice,
    {...invoice,periodEnd:'2026-10-29T12:00:00.000Z',currency:'CHF'}]);
  assert.equal(fastly?.sourceRecordKey,revised?.sourceRecordKey);
  assert.equal(fastly?.mappingVersion,'fastly/2');
  assert.equal(fastly?.billingPeriodStart,october.periodStart);
  assert.equal(fastly?.billingPeriodEnd,october.periodEnd);
  assert.equal(revised?.billingPeriodEnd,'2026-10-29T12:00:00.000Z');
  assert.equal(revised?.billingCurrency,'CHF');
  const direct = await Promise.all(['linode','vultr'].map(providerId => mapCostRecords(providerId,providerId,[
    {...invoice,metricId:providerId + '.invoice_total',periodStart:undefined,periodEnd:undefined,currency:'USD'}
  ])));
  for (const row of [fastly,revised,...direct.flat()]) {
    assert.equal(row?.billedCost,'-7.25');
    assert.equal(row?.sourceType,'provider_api');
    assert.equal(row?.scope,'resource');
    assert.equal(row?.resourceId,'invoice/123');
    assert.equal(row?.sourceRevision,observedAt);
    assert.deepEqual([row?.effectiveCost,row?.listCost,row?.contractedCost,row?.reportedCost,row?.focusInputVersion,
      row?.chargePeriodStart,row?.chargePeriodEnd],Array(7).fill(null));
  }
  for (const [row] of direct) assert.deepEqual([row?.billingPeriodStart,row?.billingPeriodEnd],[null,null]);
});

test('Leaseweb documents, IONOS net invoices and UpCloud usage retain different financial evidence and periods', async () => {
  const november = {periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'};
  const october = {periodStart:'2026-10-01T00:00:00.000Z',periodEnd:november.periodStart};
  const evidence = {billedCost:'-7',billingPeriodStart:october.periodStart,billingPeriodEnd:october.periodEnd,focusInputVersion:'1.4'};
  const fixture = {...cloud,...october,currency:'EUR',value:'-7',costEvidence:evidence};
  const [lease,ionos,upcloud] = await Promise.all([
    mapCostRecords('leaseweb','lease',[{...fixture,metricId:'leaseweb.invoice_total',resourceId:'invoice/001A'},
      {...fixture,metricId:'leaseweb.monthly_invoice_total'}]),
    mapCostRecords('ionos_cloud','ionos',[{...fixture,metricId:'ionos_cloud.invoice_total',resourceId:'invoice/1234/GY000012',
      costEvidence:{...evidence,billingAccountId:'1234'}},{...fixture,metricId:'ionos_cloud.monthly_invoice_total'}]),
    mapCostRecords('upcloud','up',[{...fixture,metricId:'upcloud.monthly_usage_cost',value:'0'},
      {...fixture,...november,metricId:'upcloud.current_month_usage_cost',quality:'estimated',value:'18.125'},
      {...fixture,metricId:'upcloud.current_month_usage_cost',quality:'estimated'},
      {...fixture,...november,metricId:'upcloud.monthly_usage_cost'},
      {...fixture,metricId:'upcloud.monthly_resource_usage_cost',resourceId:'resource/example',coverage:'resource'}])
  ]);
  assert.deepEqual([lease.length,ionos.length,upcloud.length],[1,1,2]);
  assert.deepEqual([...lease,...ionos,...upcloud].map(row=>[row.billedCost,row.reportedCost,row.estimatedCost,row.scope,row.grain,
    row.billingCurrency,row.billingPeriodStart,row.billingPeriodEnd,row.chargePeriodStart,row.chargePeriodEnd,row.focusInputVersion]),[
    ['-7',null,null,'resource','billing_cycle','EUR',null,null,null,null,null],
    [null,'-7',null,'resource','billing_cycle','EUR',null,null,null,null,null],
    [null,'0',null,'account','billing_cycle','EUR',null,null,october.periodStart,october.periodEnd,null],
    [null,null,'18.125','account','month_to_date','EUR',null,null,november.periodStart,null,null]
  ]);
  assert.match(ionos[0]?.billingAccountKey ?? '',/^[a-f0-9]{64}$/);
  const corrected = await mapCostRecords('upcloud','up',[{...fixture,metricId:'upcloud.monthly_usage_cost',currency:'USD',value:'5'}]);
  assert.equal(corrected[0]?.sourceRecordKey,upcloud[0]?.sourceRecordKey);
});

test('Runpod and Northflank admit only closed account usage under their reported cost axis', async () => {
  for (const provider of ['runpod','northflank']) {
    const metricId = `${provider}.daily_cost`;
    const reported = {...cloud,metricId,value:'0',costEvidence:{...cloud.costEvidence,focusInputVersion:'1.4'}};
    const [row,...rest] = await mapCostRecords(provider,provider,[reported,
      {...reported,coverage:'resource',resourceId:'team/another'},
      {...reported,periodStart:'2026-11-20T01:00:00Z'},
      {...reported,metricId:`${provider}.invoice_total`},
      {...reported,observedAt:'2026-11-20T23:00:00.000Z'}]);
    assert.deepEqual(rest,[]);
    assert.deepEqual([row?.billedCost,row?.effectiveCost,row?.listCost,row?.contractedCost,row?.reportedCost,
      row?.focusInputVersion,row?.billingPeriodStart,row?.billingPeriodEnd,row?.chargePeriodStart,row?.chargePeriodEnd],
    [null,null,null,null,'0',null,null,null,start,end]);
  }
});

test('Northflank backfill corrects a day across currency partitions and retains the source observations', async () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('nf','northflank','Northflank','connected','2026-11-01',0);
    INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,
      observed_at,period_start,period_end) VALUES
    ('nf','account','northflank.daily_cost','cost','8','money','GBP','api','actual','account','complete','${observedAt}','${start}','${end}'),
    ('nf','account','northflank.daily_cost','cost','0','money','USD','api','actual','account','complete','2026-11-25T00:00:00.000Z','${start}','${end}');
    INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,
      charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    SELECT connection_id,json_array(metric_id,resource_id,currency,period_start,period_end),'northflank/1','provider_api','source',currency,
      period_start,period_end,value,metric_id,'daily','account','complete',observed_at FROM observations;`);
  migrate('0034_northflank_usage_day_revision');
  const [replacement] = await mapCostRecords('northflank','nf',[{...cloud,metricId:'northflank.daily_cost',currency:'EUR'}]);
  assert.deepEqual(db.prepare('SELECT source_record_key,billing_currency,reported_cost FROM cost_records').all().map(row=>({...row})),[
    {source_record_key:replacement?.sourceRecordKey,billing_currency:'USD',reported_cost:'0'}]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n,2);
});

test('billing-period provenance migration retains observation history and removes invented invoice or usage billing periods', () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('l','leaseweb','L','connected','2026-11-01',0),('i','ionos_cloud','I','connected','2026-11-01',0),
    ('u','upcloud','U','connected','2026-11-01',0),('f','fastly','F','connected','2026-11-01',0);`);
  const add = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billing_period_start,billing_period_end,billed_cost,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,? ,?,'provider_api','upstream','EUR',?,?,?,?,?,'billing_cycle','account','complete',?)`);
  const sourceRows = [['l','leaseweb.monthly_invoice_total','leaseweb/1','12',null],
    ['i','ionos_cloud.monthly_invoice_total','ionos_cloud/1','0',null],['u','upcloud.monthly_usage_cost','upcloud/1',null,'35'],
    ['f','fastly.invoiced_amount','fastly/2','4',null]] as const;
  for (const [id,metric,version,billed,reported] of sourceRows) add.run(id,metric,version,start,end,billed,reported,metric,observedAt);
  add.run('u','older-currency','upcloud/1',start,end,null,'99','upcloud.monthly_usage_cost','2026-11-23T00:00:00.000Z');
  db.exec(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
    VALUES ('l','account','leaseweb.monthly_invoice_total','cost','12','money','EUR','api','actual','account','complete','2026-11-24T00:00:00Z')`);
  migrate('0033_billing_period_provenance');
  migrate('0033_billing_period_provenance');
  const data = db.prepare(`SELECT connection_id,billed_cost,reported_cost,billing_period_start,billing_period_end,charge_period_start,
    charge_period_end FROM cost_records ORDER BY connection_id`).all().map(row => Object.values(row));
  assert.deepEqual(data,[['f','4',null,start,end,null,null],['i',null,'0',null,null,null,null],
    ['l',null,'12',null,null,null,null],['u',null,'35',null,null,start,end]]);
  assert.equal(db.prepare("SELECT value FROM observations WHERE connection_id='l'").get()?.value,'12');
});

test('Fastly invoice identity migration selects the latest document revision and preserves unrelated ledger rows', () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('f','fastly','F','connected','2026-11-01',0),('l','linode','L','connected','2026-11-01',0);`);
  const add = db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billing_period_start,billing_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,?,'provider_api','upstream',?,?,?,?,?,'billing_cycle','account','complete',?)`);
  const insert = (id:string,metric:string,resource:string,currency:string,end:string,amount:string,at:string) => {
    const key = JSON.stringify([metric,resource,currency,start,end]);
    add.run(id,key,id === 'f' ? 'fastly/1' : 'linode/1',currency,start,end,amount,metric,at);
  };
  insert('f','fastly.invoiced_amount','invoice/123','USD',end,'24',observedAt);
  insert('f','fastly.invoiced_amount','invoice/123','EUR','2026-11-22T00:00:00.000Z','0','2026-11-25T00:00:00.000Z');
  insert('l','linode.invoice_total','invoice/123','USD',end,'15',observedAt);
  migrate('0032_fastly_invoice_identity');
  migrate('0032_fastly_invoice_identity');
  const row = db.prepare(`SELECT source_record_key,billing_currency,billed_cost,resource_id,scope,completeness FROM cost_records WHERE connection_id='f'`).all();
  assert.deepEqual(row.map(record => ({...record})),[{source_record_key:'["fastly.invoiced_amount","invoice/123"]',
    billing_currency:'EUR',billed_cost:'0',resource_id:'invoice/123',scope:'resource',completeness:'unknown'}]);
  assert.equal(db.prepare("SELECT billed_cost FROM cost_records WHERE connection_id='l'").get()?.billed_cost,'15');
});

test('the calendar-month overview deduplicates account meters and excludes closed provider reports and ambiguous Qdrant accounts', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts','0083_openrouter_activity_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const reads = {standalone:0,batchSizes:[]};
  const db = monthlyCostTestDatabase(sql,reads);
  const november = {periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'};
  const october = {periodStart:'2026-10-01T00:00:00.000Z',periodEnd:november.periodStart};
  const scaleway = {...cloud,...november,metricId:'scaleway.current_month_consumption',currency:'EUR',value:'7',
    costEvidence:{billingAccountId:'fixture-scaleway'}};
  const qdrant = {...cloud,...november,metricId:'qdrant.monthly_metered_cost',value:'0',
    costEvidence:{billingAccountId:'fixture-qdrant'}};
  const connection = sql.prepare(`INSERT OR IGNORE INTO connections (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,?,?,'connected',?,0,'fixture-lease')`);
  const write = async (id:string,providerId:string,observations:ProviderObservation[]) => {
    connection.run(id,providerId,id,start);
    const records = await mapCostRecords(providerId,id,observations);
    for (const statement of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'fixture-lease'},records)) await statement.run();
  };
  await write('s1','scaleway',[{...scaleway,value:'80',observedAt:start}]);
  await write('s2','scaleway',[scaleway,{...scaleway,...october,metricId:'scaleway.invoice_taxed_total',value:'80',coverage:'resource'}]);
  await write('g','grafana',[{...cloud,...october,metricId:'grafana.previous_month_logs_charge',value:'200'}]);
  await write('q','qdrant',[qdrant,{...qdrant,...october,value:'90'}]);
  const now = new Date(observedAt);
  const totals = await loadMonthlyCosts(db,{now});
  assert.deepEqual(reads,{standalone:1,batchSizes:[3]});
  assert.deepEqual(totals.totals,[]);
  assert.deepEqual(totals.collected.totals,[{currency:'EUR',amount:'7'},{currency:'USD',amount:'0'}]);
  assert.equal(totals.collected.coveredProviders,2);
  assert.equal(totals.collected.coveredConnections,2);
  assert.deepEqual(totals.coverage,{totalProviders:3,excludedProviders:1,excludedConnections:2,originalCurrencies:['EUR','USD']});
  assert.deepEqual(totals.collected.components,{billed:[],reported:[{currency:'EUR',amount:'7'},{currency:'USD',amount:'0'}]});
  assert.deepEqual((await loadProviderSpend(db,'scaleway',['s1','s2'],{now})).reportedTotals,[{currency:'EUR',amount:'7'}]);
  assert.deepEqual((await loadProviderSpend(db,'qdrant',['q'],{now})).reportedTotals,[{currency:'USD',amount:'0'}]);
  await write('other','qdrant',[{...qdrant,currency:'GBP',value:'21',costEvidence:{billingAccountId:'another-qdrant-account'}}]);
  const ambiguous = await loadMonthlyCosts(db,{now});
  assert.deepEqual(ambiguous.collected.totals,[{currency:'EUR',amount:'7'}]);
  assert.equal(ambiguous.collected.coveredProviders,1);
  assert.equal(ambiguous.collected.coveredConnections,1);
  assert.deepEqual(ambiguous.coverage,{totalProviders:3,excludedProviders:2,excludedConnections:4,originalCurrencies:['EUR']});
  assert.equal(ambiguous.collected.partial,true);
  assert.deepEqual((await loadProviderSpend(db,'qdrant',['q','other'],{now})).reportedTotals,[]);
  const revisedAt = '2026-11-25T00:00:00.000Z';
  await write('s2','scaleway',[{...scaleway,currency:'USD',value:'10',observedAt:revisedAt},
    {...scaleway,currency:'CHF',value:'11',observedAt:revisedAt}]);
  await write('q','qdrant',[{...qdrant,currency:'EUR',value:'2',observedAt:revisedAt}]);
  assert.deepEqual((await loadProviderSpend(db,'scaleway',['s1','s2'],{now:new Date(revisedAt)})).reportedTotals,
    [{currency:'CHF',amount:'11'},{currency:'USD',amount:'10'}]);
  assert.deepEqual((await loadProviderSpend(db,'qdrant',['q'],{now:new Date(revisedAt)})).reportedTotals,[{currency:'EUR',amount:'2'}]);
  assert.deepEqual((await loadProviderSpend(db,'scaleway',['s1','s2'],{now:new Date(revisedAt),currency:'EUR'})).reportedTotals,[]);
  assert.deepEqual((await loadProviderSpend(db,'scaleway',['s1','s2'],{now:new Date(revisedAt),currency:'CHF'})).reportedTotals,
    [{currency:'CHF',amount:'11'}]);
});

test('provider spend reconciles duplicate database credentials, daily overlap, and scoped snapshots', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts','0083_openrouter_activity_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const connection = sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected',?,0)");
  for (const [id,provider] of [['a','upstash'],['b','upstash'],['c','example'],['d','example']]) connection.run(id,provider,id,start);
  const first = '2026-11-01T00:00:00.000Z';
  const last = '2026-12-01T00:00:00.000Z';
  const insertCost = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billed_cost,billing_period_start,billing_period_end,charge_period_start,charge_period_end,
    resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,?,'provider_api','provider-api','USD',?,?,?,?,?,?,?,?,'resource','complete',?)`);
  const monthly = (id:string,resource:string,amount:string,at:string) =>
    insertCost.run(id,resource,'upstash/1',amount,first,last,null,null,resource,'upstash.monthly_cost','month_to_date',at);
  monthly('a','redis/one','8',start);
  monthly('b','redis/one','0.000000000000000019',observedAt);
  monthly('a','redis/two','2.01',observedAt);
  monthly('b','redis/future','999',last);
  insertCost.run('a','day','upstash/1','9',null,null,start,end,'redis/one','upstash.previous_day_cost','daily',observedAt);
  for (const table of ['observations','metric_current']) {
    sql.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES ('b','redis/one','upstash.monthly_cost','cost','0.000000000000000019','money','USD','api','actual','resource','complete',?)`).run(observedAt);
  }
  const upgrade = readFileSync(new URL('../../../packages/db/migrations/0021_upstash_cost_provenance.sql',import.meta.url),'utf8');
  sql.exec(upgrade);
  sql.exec(upgrade);
  const migrated = sql.prepare("SELECT billed_cost,reported_cost,mapping_version FROM cost_records WHERE connection_id='b' AND resource_id='redis/one'").get();
  assert.deepEqual({...migrated},{billed_cost:null,reported_cost:'0.000000000000000019',mapping_version:'upstash/unclassified'});
  for (const table of ['observations','metric_current']) {
    const point = sql.prepare(`SELECT value,currency,observed_at FROM ${table} WHERE connection_id='b'`).get();
    assert.deepEqual({...point},{value:'0.000000000000000019',currency:'',observed_at:observedAt});
  }

  sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
    completeness,observed_at,period_start,period_end) VALUES ('a','redis/three','upstash.previous_day_cost','cost',
    '1.23','money','','api','actual','resource','complete',?,?,?)`).run(observedAt,start,end);
  const restore = readFileSync(new URL('../../../packages/db/migrations/0022_upstash_reported_usd.sql',import.meta.url),'utf8');
  sql.exec(restore);
  sql.exec(restore);
  assert.equal(sql.prepare("SELECT currency FROM metric_current WHERE connection_id='b'").get()?.currency,'USD');
  const restored = sql.prepare("SELECT reported_cost,billed_cost,mapping_version FROM cost_records WHERE resource_id='redis/three'").all();
  assert.deepEqual(restored.map(row=>({...row})),[{reported_cost:'1.23',billed_cost:null,mapping_version:'upstash/2'}]);

  const now = new Date(observedAt);
  const total = await loadProviderSpend(db,'upstash',['a','b'],{now});
  assert.deepEqual(total.totals,[]);
  assert.deepEqual(total.reportedTotals,[{currency:'USD',amount:'3.240000000000000019'}]);
  assert.deepEqual(total.resources.map(row=>[row.resourceId,row.connectionId,row.totals[0]?.amount]),[
    ['redis/one','b','0.000000000000000019'],['redis/three','a','1.23'],['redis/two','a','2.01']
  ]);
  assert.deepEqual(total.reported,[]);
  assert.equal(total.periodStart,first);
  assert.equal(total.periodEnd,last);
  assert.equal(total.partial,true);
  assert.deepEqual((await loadProviderSpend(db,'upstash',['a'],{resourceId:'redis/two',now})).reportedTotals,[{currency:'USD',amount:'2.01'}]);
  const qstashId = 'qstash/f1000000-0000-4000-8000-000000000001';
  const qstash = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,reported_cost,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,'qstash-daily','upstash/2','provider_api','provider-api','USD',?,?,?,?,'upstash.qstash_daily_cost','daily','resource','complete',?)`);
  qstash.run('a','19',start,end,qstashId,end);
  qstash.run('b','0.005',start,end,qstashId,observedAt);
  const upstashWithQstash = await loadProviderSpend(db,'upstash',['a','b'],{now});
  assert.deepEqual(upstashWithQstash.reportedTotals,[{currency:'USD',amount:'3.245000000000000019'}]);
  assert.deepEqual(upstashWithQstash.resources.filter(row=>row.resourceId===qstashId).map(row=>[row.connectionId,row.totals[0]?.amount]),
    [['b','0.005']]);
  sql.prepare('DELETE FROM cost_records WHERE metric_id=?').run('upstash.qstash_daily_cost');
  const insertReading = sql.prepare(`INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,period_start,period_end) VALUES ('c',?,?,?,?,'money','USD','api',?,?,'complete',?,?,?)`);
  insertReading.run('sensitive-account','example.spend','cost','7','actual','account',observedAt,start,end);
  insertReading.run('thing/one','example.spend','cost','1','actual','resource',observedAt,start,end);
  insertReading.run('thing/one','example.credits','balance','99','actual','resource',observedAt,start,end);
  insertReading.run('thing/one','example.estimated','cost','88','estimated','resource',observedAt,start,end);
  const fallback = await loadProviderSpend(db,'example',['a','b','c'],{now});
  assert.deepEqual(fallback.totals,[]);
  assert.equal(fallback.reported.length,2);
  assert.ok(!JSON.stringify(fallback).includes('sensitive-account'));
  const scoped = await loadProviderSpend(db,'example',['c'],{resourceId:'thing/one',now});
  assert.deepEqual(scoped.reported.map(row => [row.coverage,row.amount,row.periodStart,row.periodEnd]),[['resource','1',start,end]]);

  for (const [id,amount] of [['c','3.33'],['d','2.22']]) {
    insertCost.run(id,'month','example/1',amount,first,last,null,null,'shared-name','example.monthly','month_to_date',observedAt);
  }
  const separate = await loadProviderSpend(db,'example',['c','d'],{now});
  assert.deepEqual(separate.resources.map(row => [row.resourceId,row.connectionId,row.totals[0]?.amount]),[
    ['shared-name','c','3.33'],['shared-name','d','2.22']
  ]);
  assert.deepEqual(separate.totals,[{currency:'USD',amount:'5.55'}]);

  connection.run('oci1','oci','first tenancy key',start);
  connection.run('oci2','oci','second tenancy key',start);
  const reportedCost = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,reported_cost,charge_period_start,charge_period_end,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'oci/1','provider_api','provider-api','shared-tenancy','USD',?,?,?,'oci.daily_cost','daily','account','complete',?)`);
  reportedCost.run('oci1','2026-11-20','19.4',start,end,start);
  reportedCost.run('oci2','2026-11-20','2.2',start,end,observedAt);
  reportedCost.run('oci1','2026-11-21','-0.2',end,'2026-11-22T00:00:00.000Z',observedAt);
  const oci = await loadProviderSpend(db,'oci',['oci1','oci2'],{now});
  assert.deepEqual(oci.totals,[]);
  assert.deepEqual(oci.reportedTotals,[{currency:'USD',amount:'2'}]);

  reportedCost.run('oci2','prior-month','999','2026-10-31T00:00:00.000Z',first,observedAt);
  reportedCost.run('oci2','open-day','100',observedAt,'2026-11-25T00:00:00.000Z',observedAt);
  reportedCost.run('c','same-provider-invoice','90',start,end,observedAt);
  connection.run('synthetic','fixture','Sample',start);
  reportedCost.run('synthetic','fixture','500',start,end,observedAt);
  const overview = await loadMonthlyCosts(db,{now});
  assert.deepEqual(overview.totals,[{currency:'USD',amount:'5.55'}]);
  assert.equal(overview.byProvider.upstash,undefined);
  assert.deepEqual(overview.reported.byProvider.upstash?.totals,total.reportedTotals);
  assert.deepEqual(overview.reported.byProvider.oci?.totals,oci.reportedTotals);
  assert.deepEqual(overview.reported.byProvider.example?.totals,[{currency:'USD',amount:'90'}]);
  assert.equal(overview.reported.byProvider.fixture,undefined);
  assert.deepEqual(overview.collected.totals,[{currency:'USD',amount:'10.790000000000000019'}]);
  assert.deepEqual(overview.collected.components,{
    billed:[{currency:'USD',amount:'5.55'}],reported:[{currency:'USD',amount:'5.240000000000000019'}]
  });
  assert.equal(overview.reported.partial,true);
  assert.equal(overview.reported.truncated,false);
});

test('current billing cycle uses one account snapshot and is kept separate from calendar-month charges', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts','0083_openrouter_activity_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const connections = sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,'cloudflare',?,'connected',?,0)");
  for (const id of ['primary','duplicate']) connections.run(id,id,start);
  const insert = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,billed_cost,billing_period_start,billing_period_end,charge_period_start,charge_period_end,
    metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'cloudflare/1','provider_api','provider-api','same-account','USD',?,?,?,?,?,?,?,'account','unknown',?)`);
  const previous = '2026-10-16T00:00:00.000Z';
  const active = '2026-11-16T00:00:00.000Z';
  const cycle = (id: string, metric: string, amount: string | null, period: string, at: string) => insert.run(
    id,metric+period,amount,period,null,null,null,'cloudflare.'+metric,'billing_cycle',at);
  cycle('primary','r2_billed_usage_cost','999',previous,observedAt);
  cycle('primary','r2_billed_usage_cost','10.125',active,observedAt);
  cycle('primary','workers_billed_usage_cost','-0.125',active,observedAt);
  cycle('primary','d1_billed_usage_cost','0',active,observedAt);
  cycle('duplicate','current_period_billed_usage_cost','81',active,start);
  insert.run('primary','r2-daily','1.25',active,null,start,end,'cloudflare.daily_r2_billed_usage_cost','daily',observedAt);
  const report = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,reported_cost,charge_period_start,charge_period_end,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'cloudflare/1','provider_api','provider-api',?,'USD',?,?,?,'cloudflare.daily_r2_billed_usage_cost',
    'daily','account','complete',?)`);
  report.run('duplicate','same-day','same-account','99',start,end,observedAt);
  report.run('primary','separate-day','same-account','2.75',end,'2026-11-22T00:00:00.000Z',observedAt);
  report.run('primary','separate-account','another-account','0.30',start,end,observedAt);

  const now = new Date(observedAt);
  const provider = await loadProviderSpend(db,'cloudflare',['primary','duplicate'],{now});
  const overview = await loadMonthlyCosts(db,{now});
  assert.deepEqual(overview.collected.totals,[{currency:'USD',amount:'4.3'}]);
  assert.deepEqual(overview.collected.components,{
    billed:[{currency:'USD',amount:'1.25'}],reported:[{currency:'USD',amount:'3.05'}]
  });
  assert.equal(overview.collected.coveredProviders,1);
  assert.equal(overview.collected.coveredConnections,1);
  assert.deepEqual(overview.coverage,{totalProviders:1,excludedProviders:0,excludedConnections:1,originalCurrencies:['USD']});
  assert.equal(overview.collected.partial,true);
  for (const spend of [provider,overview]) {
    assert.deepEqual(spend.totals,[{currency:'USD',amount:'1.25'}]);
    assert.equal(spend.billingCycles.length,1);
    const [cycle] = spend.billingCycles;
    assert.equal(cycle?.periodStart,active);
    assert.deepEqual(cycle?.totals,[{currency:'USD',amount:'10'}]);
    assert.deepEqual(cycle?.products.map(row => [row.metricId,row.amount]),[
      ['cloudflare.d1_billed_usage_cost','0'],['cloudflare.r2_billed_usage_cost','10.125'],['cloudflare.workers_billed_usage_cost','-0.125']
    ]);
    assert.ok(!JSON.stringify(spend).includes('same-account'));
  }
  assert.deepEqual((await loadProviderSpend(db,'cloudflare',['primary'],{now,resourceId:'r2/bucket'})).billingCycles,[]);
});

test('Cloudflare omissions replace provisional amounts across payer aliases and preserve authoritative dated evidence',async()=>{
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates',
    '0070_cloudflare_daily_billing_receipts','0081_cloudflare_billing_receipt_peers','0083_openrouter_activity_receipts',
    '0134_cloudflare_billing_ambiguity_lookup']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/' + name + '.sql',import.meta.url),'utf8'));
  }
  const db = monthlyCostTestDatabase(sql);
  const ids = ['primary','alias'];
  const account = 'a'.repeat(32);
  const payer = await accountKey('cloudflare',account);
  const first = '2026-11-24T01:00:00.000Z';
  const second = '2026-11-24T02:00:00.000Z';
  const third = '2026-11-24T03:00:00.000Z';
  const cycle = '2026-11-01T00:00:00.000Z';
  const daily = 'cloudflare.daily_r2_billed_usage_cost';
  const cycleMetric = 'cloudflare.r2_billed_usage_cost';
  const point = (metricId:string, value:string, at:string, currency='USD', snapshot=false):ProviderObservation => ({
    ...cloud,metricId,value,observedAt:at,currency,resourceId:snapshot ? 'account/billing-period/' + cycle : 'account',
    periodStart:snapshot ? cycle : start,periodEnd:snapshot ? undefined : end,
    costEvidence:{billingAccountId:account,billingPeriodStart:cycle,billedCost:value}
  });
  for (const id of ids) sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES (?,'cloudflare',?,'connected',?,0,1,'fixture')`).run(id,id,cycle);
  async function write(id: string, points: ProviderObservation[], omissionAt?: string) {
    const records = await mapCostRecords('cloudflare',id,points);
    if (omissionAt) records.push(...await cloudflareOmissionRecords(id,omissionAt,{observations:[],cloudflareBillingOmissions:{
      billingAccountId:account,charges:[
        {metricId:cycleMetric,currency:'USD',billingPeriodStart:cycle},
        {metricId:daily,currency:'USD',billingPeriodStart:cycle,chargePeriodStart:start}
      ]}}));
    for (const statement of costRecordWrites(db,{connectionId:id,generation:1,leaseToken:'fixture'},records)) await statement.run();
  }
  await write('primary',[point(daily,'10',first),point('cloudflare.current_period_billed_usage_cost','30',first,'USD',true)]);
  await write('alias',[point('cloudflare.workers_billed_usage_cost','0',second,'EUR',true),
    point('cloudflare.workers_billed_usage_cost','0',second,'USD',true)],second);
  const omitted = await loadProviderSpend(db,'cloudflare',ids,{now:new Date(second)});
  assert.deepEqual(omitted.totals,[]);
  assert.deepEqual(omitted.billingCycles[0]?.totals,[{currency:'EUR',amount:'0'}]);
  assert.deepEqual(omitted.billingCycles[0]?.unavailableCurrencies,['USD']);
  assert.ok((await loadConnectionCostRecords(db,'alias')).some(row=>row.billingCurrency==='USD' && row.billedCost==='0'));
  assert.equal((await loadProviderSpend(db,'cloudflare',ids,{currency:'USD',now:new Date(second)})).billingCycles.length,1);
  assert.deepEqual((await loadProviderSpend(db,'cloudflare',ids,{now:new Date(first)})).totals,[{currency:'USD',amount:'10'}]);
  await write('alias',[],third);
  const replay = await loadProviderSpend(db,'cloudflare',ids,{now:new Date(second)});
  assert.deepEqual(replay.totals,[]);
  assert.deepEqual(replay.billingCycles[0]?.unavailableCurrencies,['USD']);
  const receipt = sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges)
    VALUES (?,?,?,?,?)`);
  sql.prepare("UPDATE cost_records SET completeness='complete' WHERE connection_id='primary' AND grain='daily'").run();
  receipt.run('primary',start.slice(0,10),first,payer,JSON.stringify([['USD',daily,'10',cycle,false]]));
  assert.deepEqual((await loadProviderSpend(db,'cloudflare',ids,{now:new Date(second)})).totals,[{currency:'USD',amount:'10'}]);
  receipt.run('alias',start.slice(0,10),third,payer,JSON.stringify([['USD',daily,null,cycle,null]]));
  assert.deepEqual((await loadProviderSpend(db,'cloudflare',ids,{now:new Date(third)})).totals,[]);
  assert.deepEqual((await loadProviderSpend(db,'cloudflare',ids,{now:new Date(second)})).totals,[{currency:'USD',amount:'10'}]);
});

test('Apify, Venice and DNSimple preserve usage, funding details and issue dates on the appropriate axes', async () => {
  const [, apify, venice, dnsimple] = await Promise.all([
    mapCostRecords('dnsimple','dns',[{...cloud,metricId:'dnsimple.daily_issued_charges'}]).then(rows => assert.deepEqual(rows,[])),
    mapCostRecords('apify','apify',[
      {...cloud,metricId:'apify.daily_usage_cost'},
      {...cloud,metricId:'apify.monthly_usage_cost'},
      {...cloud,metricId:'apify.daily_service_cost',coverage:'resource',resourceId:'service/actor'},
      {...cloud,metricId:'apify.daily_usage_cost',coverage:'resource',resourceId:'service/actor'}
    ]),
    mapCostRecords('venice','venice',[
      {...cloud,metricId:'venice.daily_usd_cost'},
      {...cloud,metricId:'venice.daily_ledger_usd_debits'},
      {...cloud,metricId:'venice.daily_usd_cost',periodStart:'2026-11-20T08:00:00.000Z'},
      {...cloud,metricId:'venice.daily_usd_cost',currency:'EUR'}
    ]),
    mapCostRecords('dnsimple','dns',[
      {...cloud,metricId:'dnsimple.invoice_issued_amount',resourceId:'invoice/123/1-2',coverage:'resource',
        reportedDate:'2026-11-20',costEvidence:{...cloud.costEvidence,billingAccountId:'123'}},
      {...cloud,metricId:'dnsimple.invoice_issued_amount',resourceId:'invoice/1-2',coverage:'resource'}
    ])
  ]);
  assert.deepEqual([apify.length,venice.length,dnsimple.length],[1,1,1]);
  for (const row of [...apify,...venice,...dnsimple]) {
    assert.deepEqual([row.billedCost,row.effectiveCost,row.contractedCost,row.reportedCost,row.billingPeriodStart,
      row.billingPeriodEnd,row.focusInputVersion],[null,null,null,'0',null,null,null]);
  }
  assert.deepEqual([...apify,...venice].map(row=>[row.scope,row.chargePeriodStart,row.chargePeriodEnd]),[
    ['account',start,end],['account',start,end]
  ]);
  assert.deepEqual([dnsimple[0]?.scope,dnsimple[0]?.resourceId,dnsimple[0]?.chargePeriodStart,dnsimple[0]?.chargePeriodEnd],
    ['resource','invoice/123/1-2',null,null]);
  assert.match(dnsimple[0]?.billingAccountKey ?? '',/^[a-f0-9]{64}$/);
});

test('provider provenance migration separates older issue-date totals from spending and leaves raw wallet values', async () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (name:string) => db.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  migrate('0001_initial');
  migrate('0015_cost_records');
  db.exec("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('a','apify','A','connected','2026-11-01',0), ('d','dnsimple','D','connected','2026-11-01',0)");
  const put = db.prepare("INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,charge_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at) VALUES (?,?,?,'provider_api','fixture','USD',?,?,?,?,'daily','account','complete',?)");
  put.run('a','cycle','apify/1',start,end,'0','apify.monthly_usage_cost',observedAt);
  put.run('d','issue','dnsimple/1',start,end,'22.5','dnsimple.daily_issued_charges',observedAt);
  for (const table of ['observations','metric_current']) {
    db.prepare("INSERT INTO "+table+" (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at) VALUES ('d','account','dnsimple.daily_outstanding','gauge','10','money','USD','api','actual','account','complete',?)").run(observedAt);
  }
  migrate('0035_provider_cost_provenance');
  assert.deepEqual(db.prepare('SELECT mapping_version,reported_cost,billed_cost,charge_period_start FROM cost_records ORDER BY connection_id')
    .all().map(row=>({...row})),[
    {mapping_version:'apify/legacy_cycle_snapshot',reported_cost:'0',billed_cost:null,charge_period_start:null},
    {mapping_version:'dnsimple/legacy_issue_day',reported_cost:'22.5',billed_cost:null,charge_period_start:null}
  ]);
  assert.equal(db.prepare('SELECT quality FROM metric_current').get()?.quality,'unavailable');
  assert.deepEqual({...db.prepare('SELECT value,quality FROM observations').get()},{value:'10',quality:'actual'});
});

test('Cloudflare dated daily charges survive newer snapshot rows, partition changes and peer currencies', async () => {
  using sql = new DatabaseSync(':memory:');
  for (const name of ['0001_initial','0014_collection_history','0015_cost_records','0037_reported_cost_dates','0070_cloudflare_daily_billing_receipts']) {
    sql.exec(readFileSync(new URL('../../../packages/db/migrations/'+name+'.sql',import.meta.url),'utf8'));
  }
  const db=monthlyCostTestDatabase(sql);
  for (const id of ['one','peer']) sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'cloudflare',?,'connected',?,0,'test')`).run(id,id,start);
  const point = (amount:string,at:string,options:Partial<ProviderObservation>={}):ProviderObservation =>
    ({...cloud,value:amount,observedAt:at,costEvidence:{billingAccountId:'scope',billedCost:amount},...options});
  const later = '2026-11-24T01:00:00.000Z', corrected='2026-11-24T02:00:00.000Z';
  const write = async (id:string,points:ProviderObservation[]) => {
    const rows=await mapCostRecords('cloudflare',id,points);
    for (const s of costRecordWrites(db,{connectionId:id,generation:0,leaseToken:'test'},rows)) await s.run();
    return rows;
  };
  const [dated] = await write('one',[point('5',observedAt,{completeness:'complete'})]);
  const receipt = (at:string,charges:unknown[]) => sql.prepare('INSERT OR REPLACE INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)')
    .run('one',start.slice(0,10),at,dated!.billingAccountKey,JSON.stringify(charges));
  receipt(observedAt,[['USD',cloud.metricId,'5',null,false]]);
  await write('one',[point('70',later),point('80',later,{currency:'EUR'})]);
  await write('one',[point('12',observedAt,{metricId:'cloudflare.daily_other_billed_usage_cost',completeness:'complete'})]);
  assert.deepEqual((await loadConnectionCostRecords(db,'one')).map(r=>[r.billingCurrency,r.billedCost]),[['USD','5']]);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM cost_records WHERE connection_id='one'").get()?.n,1);
  await write('peer',[point('70',later),point('80',later,{currency:'EUR'})]);
  const monthly = async () => (await loadMonthlyCosts(db,{now:new Date(corrected)})).byProvider.cloudflare;
  assert.deepEqual(await monthly(),[{currency:'USD',amount:'5'}]);
  const product='cloudflare.daily_r2_billed_usage_cost';
  await write('one',[point('0',corrected,{metricId:product,currency:'JPY',completeness:'partial'})]);
  receipt(corrected,[['JPY',product,null,null,null]]);
  assert.deepEqual((await loadConnectionCostRecords(db,'one')).map(r=>[r.billingCurrency,r.billedCost,r.completeness]),[['JPY','0','partial']]);
  assert.deepEqual(await monthly(),[{currency:'JPY',amount:'0'}]);
  receipt(corrected,[]);
  assert.deepEqual(await loadConnectionCostRecords(db,'one'),[]);
});
