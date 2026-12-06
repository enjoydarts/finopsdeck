import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { emailMetrics } from '../../../packages/providers/resend/definition.ts';
import { enqueueConnection,runCollection,runScheduler } from '../src/lib/server/collector.ts';
import { anthropicAnalyticsCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { cloudflareBudgetAlertWrites } from '../src/lib/server/cloudflare-budget-alerts.ts';
import { preparedCloudflareBillingReceiptWrites } from '../src/lib/server/cloudflare-cost-evidence.ts';
import { completedInventoryWrites } from '../src/lib/server/account-resources.ts';
import collectorWorker from '../src/collector-worker.ts';
import { loadAlertHistory } from '../src/lib/server/alert-history.ts';
import { alerts, queryMetrics, resolveAlert } from '../src/lib/server/data.ts';
import { getBackfill, historyRange, queueBackfill } from '../src/lib/server/history.ts';
import { loadDashboardSeries } from '../src/lib/server/provider-dashboard.ts';
import { loadRecentCostSamples, loadProviderSpend } from '../src/lib/server/provider-spend.ts';
import { loadDashboardBudget } from '../src/lib/server/dashboard-budget.ts';
import { listQuotaWindows } from '../src/lib/server/quota-windows.ts';
import { budgetRuleSettings, quotaAlertSettings, removeBudgetRule, saveBudgetRule, saveQuotaAlertSettings,
  thresholdAlertWrites } from '../src/lib/server/alert-thresholds.ts';
import { drainNotificationOutbox, queueNotificationTest, saveNotificationChannel } from '../src/lib/server/notifications.ts';

const slack = 'https://hooks.slack.com/services/T12345678/B12345678/' + 'x'.repeat(24);

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);

const cloudflareFixtureSubscription = 'fixture-subscription';
function cloudflareBillableUsageInfo(url: URL, init: RequestInit | undefined, accountId: string, start: string) {
  assert.equal(url.href,`https://api.cloudflare.com/client/v4/accounts/${accountId}/billable-usage/info`);
  assert.equal(init?.method,'GET');
  assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture');
  return Response.json({success:true,errors:[],result:{covered:true,subscriptions:[{
    id:cloudflareFixtureSubscription,start_timestamp:start,billing_cycle_anchor_timestamp:start
  }]}});
}

async function fixture(provider: string, credentials: Record<string, string> = { apiKey: 'fixture' }) {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrations).filter((file) => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      run: () => ({ meta: stmt.run(...args) }),
      first: () => stmt.get(...args) ?? null,
      all: () => ({ results: stmt.all(...args) }),
      batchResult: () => stmt.columns().length ? {results:stmt.all(...args)} : {meta:stmt.run(...args)}
    };
  }
  const db = {
    prepare,
    batch(stmts: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = stmts.map((stmt) => stmt.batchResult());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  } as unknown as D1Database;
  const key = createToken();
  sqlite.exec("INSERT INTO admin VALUES (1,'hash','https://admin.example','en','UTC','USD','2026-01-01')");
  sqlite.prepare("INSERT INTO connections(id, provider_id, label, status, created_at, due_at) VALUES ('c', ?, 'Private account', 'connected', '2026-01-01', 0)").run(provider);
  sqlite.prepare('INSERT INTO credentials VALUES (?,?)').run('c', await encryptCredentials(key, 'c', credentials));
  const queued: unknown[] = [];
  const env = { DB: db, DATA_ENCRYPTION_KEY_V1: key, COLLECT_QUEUE: { send: async (job: unknown) => { queued.push(job); } } } as unknown as Env;

  async function collect(observedAt: string, response: unknown, newLease?: () => void,
    receivedAt: string | (() => string) = observedAt, historyDate?: string) {
    const job = { connectionId: 'c', generation: 0, leaseToken: crypto.randomUUID(), observedAt, historyDate };
    sqlite.prepare('UPDATE connections SET lease_token=?, lease_until=?, processing_until=NULL, last_attempt_at=?')
      .run(job.leaseToken, Date.now() + 60_000, Date.parse(observedAt));
    const fetcher = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (typeof response === 'function') return response(input, init);
      const path = new URL(String(input)).pathname;
      if (provider === 'openai' && path.startsWith('/v1/organization/') && path !== '/v1/organization/costs') {
        if (path.endsWith('/spend_alerts')) return Response.json({ object: 'list', has_more: false, data: [] });
        if (path.endsWith('/spend_limit')) {
          return Response.json({ object: 'organization.spend_limit', interval: 'month', currency: 'USD',
            enforcement: { status: 'inactive' } });
        }
        const params = new URL(String(input)).searchParams;
        const start = Number(params.get('start_time'));
        const end = Number(params.get('end_time'));
        return Response.json({ object:'page',has_more:false,next_page:null,data:end-start === 86_400
          ? [{object:'bucket',start_time:start,end_time:end,results:[]}] : [] });
      }
      if (provider === 'cloudflare' && path === '/client/v4/graphql') {
        if (JSON.parse(String(init?.body)).operationName === 'R2Bandwidth') {
          return Response.json({data:{viewer:{accounts:[{accountTag:credentials.accountId,bandwidth:[]}]}}});
        }
        return Response.json({ data: { viewer: { accounts: [{
          accountTag: credentials.accountId, workers: [], d1: [], r2: [], kv: []
        }] } } });
      }
      if (provider === 'cloudflare' && path.endsWith('/billable-usage')) {
        return Response.json({ success: true, errors: [], result: [] });
      }
      if (provider === 'cloudflare' && path.endsWith('/r2/metrics')) {
        return Response.json({success:true,errors:[],result:{}});
      }
      if (provider === 'resend' && path === '/emails/metrics') {
        const query = new URL(String(input)).searchParams;
        const date = query.get('start_date');
        assert.equal(query.get('end_date'),date);
        return Response.json({object:'metrics',start_date:date,end_date:date,timezone:'UTC',granularity:'daily',
          dimensions:query.get('dimensions')?.split(','),metrics:emailMetrics,data:[],
          totals:Object.fromEntries(emailMetrics.map(metric=>[metric,0]))});
      }
      newLease?.();
      return Response.json(response);
    };
    try {
      await runCollection(env, job, typeof receivedAt === 'string' ? () => receivedAt : receivedAt);
    } finally {
      globalThis.fetch = fetcher;
    }
  }
  return {
    sqlite, db, env, collect, queued,
    all: (sql: string) => sqlite.prepare(sql).all().map((row) => ({ ...row }))
  };
}

test('a completed inventory family retires only absent resources and their current metrics', async () => {
  const {sqlite,db} = await fixture('hetzner');
  const previous='2026-11-29T00:00:00.000Z', started='2026-11-30T00:00:00.000Z';
  const job={connectionId:'c',generation:0,leaseToken:'inventory-lease'};
  sqlite.prepare("UPDATE connections SET lease_token = ? WHERE id = 'c'").run(job.leaseToken);
  const insert = sqlite.prepare("INSERT INTO collection_resources VALUES ('c',?,?,?)");
  for (const [id, seen] of [['server/1',previous],['server/10',started],['load-balancer/1',previous],['volume/1',previous]]) {
    insert.run(id,id,seen);
  }
  const metric = sqlite.prepare(`INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at)
    VALUES ('c',?,'hetzner.project_resource_count','gauge','1','count','api','actual','resource','complete',?)`);
  for (const id of ['server/1','server/1/price','server/10/price','load-balancer/1','volume/1','inventory/server']) metric.run(id,previous);
  await db.batch(completedInventoryWrites(db,{...job,leaseToken:'old-lease'},started,['server/']));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM metric_current').get()?.count,6);
  await db.batch(completedInventoryWrites(db,job,started,['server/']));
  assert.deepEqual(sqlite.prepare('SELECT resource_id FROM collection_resources ORDER BY resource_id').all().map(r=>r.resource_id),
    ['load-balancer/1','server/10','volume/1']);
  assert.deepEqual(sqlite.prepare('SELECT resource_id FROM metric_current ORDER BY resource_id').all().map(r=>r.resource_id),
    ['inventory/server','load-balancer/1','server/10/price','volume/1']);
  sqlite.close();
});

const d1Id = (index: number) => 'a0000000-0000-0000-0000-' + String(index).padStart(12, '0');
const d1Row = (index: number) => ({ uuid: d1Id(index), name: 'database-' + index, file_size: index * 4096 });
const d1List = (page: number, total: number, rows: object[]) => ({
  success: true, errors: [], result: rows,
  result_info: { page, per_page: 100, total_count: total, count: rows.length }
});

test('Leaseweb applies earlier issue-date corrections and retracts a cancelled invoice without deleting observations', async (t) => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  t.mock.method(Date,'now',() => now);
  const {all,collect,db,env,queued,sqlite} = await fixture('leaseweb');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const invoice = {id:'test-001',currency:'EUR',date:'2026-10-12T00:00:00Z',status:'OPEN',total:12,netAmount:10,taxAmount:2};
  const report = (row:object) => ({invoices:[row],_metadata:{offset:0,limit:100,totalCount:1}});
  await collect('2026-11-30T14:00:00.000Z',() => {
    assert.equal(sqlite.prepare('SELECT processing_until FROM connections').get()?.processing_until,now+90_000);
    return Response.json(report(invoice));
  });
  await collect('2026-11-30T14:01:00.000Z',report({...invoice,date:'2026-10-10T00:00:00Z',total:15}));
  assert.deepEqual(all('SELECT billed_cost,source_revision FROM cost_records'),[{billed_cost:'15',source_revision:null}]);
  await collect('2026-11-30T14:02:00.000Z',report({...invoice,date:'2026-10-09T00:00:00Z',currency:'CAD',total:17}));
  const metricId = 'leaseweb.invoice_total';
  const history = {connectionId:'c',metricId,history:true,reportingWindow:true,limit:10} as const;
  assert.deepEqual((await queryMetrics(db,history)).map(row => [row.reportedDate,row.currency,row.value]),[['2026-10-09','CAD','17']]);
  const chartDb = {...db,batch:async <T>(statements: D1PreparedStatement[]) => Promise.all(statements.map(statement => statement.all<T>()))};
  const interval = {from:'2026-10-01T00:00:00.000Z',to:'2026-11-01T00:00:00.000Z',fromDate:'2026-10-01',toDate:'2026-10-31'};
  const chart = await loadDashboardSeries(chartDb,{connectionId:'c',resourceId:'invoice/test-001',sections:[],interval,page:1});
  assert.deepEqual(chart.series.filter(row => row.metricId === metricId)
    .map(row => [row.currency,...row.samples.map(sample => [sample.at,sample.value])]),[['CAD',['2026-10-09T00:00:00.000Z','17']]]);
  const range = historyRange('2026-10-31','2026-10-31','leaseweb',now)!;
  assert.equal(await queueBackfill(db,'c',range),true);
  assert.equal(await enqueueConnection(env,'c'),'queued');
  const fetcher = globalThis.fetch;
  globalThis.fetch = async () => Response.json(report({id:invoice.id,date:invoice.date,status:'CANCELLED'}));
  try {
    await runCollection(env,queued[0],()=> '2026-11-30T15:01:00.000Z');
  } finally { globalThis.fetch = fetcher; }
  assert.equal((await getBackfill(db,'c'))?.status,'completed');
  assert.deepEqual(all('SELECT billed_cost,reported_cost,mapping_version,observed_at FROM cost_records'),[
    {billed_cost:null,reported_cost:null,mapping_version:'leaseweb/cancelled_invoice',observed_at:'2026-11-30T15:01:00.000Z'}
  ]);
  assert.deepEqual(await queryMetrics(db,{connectionId:'c',limit:10}),[]);
  assert.deepEqual(await queryMetrics(db,{connectionId:'c',history:true,limit:10}),[]);
  assert.deepEqual(all("SELECT value FROM observations WHERE metric_id='leaseweb.invoice_total' ORDER BY observed_at"),
    [{value:'12'},{value:'15'},{value:'17'}]);
});

test('retrying an interrupted Leaseweb queue job waits for its processing claim to expire', async (t) => {
  let now = Date.parse('2026-11-30T15:00:00Z');
  t.mock.method(Date,'now',() => now);
  const {db,env,queued,sqlite} = await fixture('leaseweb');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  assert.equal(await enqueueConnection(env,'c'),'queued');
  let fetches = 0;
  t.mock.method(globalThis,'fetch',async () => {
    fetches++;
    return Response.json({invoices:[],_metadata:{offset:0,limit:100,totalCount:0}});
  });
  const originalBatch = db.batch;
  t.mock.method(db,'batch',async () => { throw new Error('D1 batch failed'); });
  let retryDelay: number | undefined;
  let acknowledgements = 0;
  const batch = {messages:[{body:queued[0],ack:() => acknowledgements++,retry:({delaySeconds}:{delaySeconds:number}) => {retryDelay = delaySeconds;}}]} as unknown as MessageBatch<unknown>;
  await collectorWorker.queue(batch,env);
  assert.equal(fetches,1);
  assert.equal(acknowledgements,0);
  assert.ok(retryDelay !== undefined);
  now += 1000 * retryDelay;
  db.batch = originalBatch;
  await collectorWorker.queue(batch,env);
  assert.equal(fetches,2);
  assert.equal(acknowledgements,1);
  assert.equal(sqlite.prepare('SELECT lease_token FROM connections').get()?.lease_token,null);
});

test('UpCloud delayed snapshots select billing months at execution and pair the current allowance', async () => {
  const {sqlite,collect,all} = await fixture('upcloud');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const received = '2026-12-01T00:10:00.000Z';
  const paths: string[] = [];
  await collect('2026-11-30T23:50:00.000Z',(input:RequestInfo | URL) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname === '/1.3/account/current_network_usage') return Response.json({stats:{current_network_usage:{
      updated:received,total_sent_bytes:0,accumulated_quota_bytes:100,projected_monthly_quota_bytes:150
    }}});
    const closed = url.pathname.endsWith('/2026-11');
    assert.ok(closed || url.pathname.endsWith('/2026-12'));
    return Response.json({currency:'EUR',total_amount:closed ? 7 : 0});
  },undefined,received);
  assert.deepEqual(paths.sort(),['/1.3/account/billing/summary/2026-11','/1.3/account/billing/summary/2026-12',
    '/1.3/account/current_network_usage']);
  assert.deepEqual(all('SELECT reported_cost,estimated_cost,charge_period_start,charge_period_end FROM cost_records ORDER BY metric_id'),[
    {reported_cost:null,estimated_cost:'0',charge_period_start:'2026-12-01T00:00:00.000Z',charge_period_end:null},
    {reported_cost:'7',estimated_cost:null,charge_period_start:'2026-11-01T00:00:00.000Z',charge_period_end:'2026-12-01T00:00:00.000Z'}
  ]);
  assert.deepEqual(all('SELECT used,quota_limit,window_start FROM quota_windows'),[
    {used:'0',quota_limit:'100',window_start:'2026-12-01T00:00:00.000Z'}
  ]);
});

test('Runpod retires an absent balance and cap even when all independent billing sources fail', async () => {
  const {collect,all,sqlite} = await fixture('runpod');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  async function snapshot(received: string, changed = false) {
    await collect(received,(input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v2/billing/balance') return Response.json({billingMode:changed ? 'POSTPAID' : 'PREPAID',balanceAmount:0});
      if (url.pathname === '/v2/account/limits') return Response.json({spendRate:{limit:changed ? null : 0},serverlessWorkers:{limit:null}});
      if (changed) return new Response(null,{status:503});
      const range = {startTime:url.searchParams.get('startTime'),endTime:url.searchParams.get('endTime')};
      const family = {'pods':'uniquePodCount','serverless':'uniqueServerlessCount','network-volumes':'uniqueNetworkVolumeCount',
        'clusters':'uniqueClusterCount'}[url.pathname.split('/').at(-1)!];
      return family ? Response.json({records:[],metadata:{query:{...range,bucketSize:'day'},recordCount:0,[family]:0,totals:{totalAmount:0}}}) :
        Response.json({records:[{...range,totalAmount:1.25}],metadata:{query:{...range,bucketSize:'day'},recordCount:1,totals:{totalAmount:1.25}}});
    });
  }
  await snapshot('2026-11-30T13:00:00.000Z');
  const current = 'SELECT metric_id,value FROM metric_current ORDER BY metric_id';
  assert.deepEqual(all(current),[{metric_id:'runpod.account_balance',value:'0'},
    {metric_id:'runpod.daily_cost',value:'1.25'},{metric_id:'runpod.spend_rate_limit',value:'0'}]);
  await snapshot('2026-11-30T14:00:00.000Z',true);
  assert.deepEqual(all(current),[{metric_id:'runpod.daily_cost',value:'1.25'}]);
  assert.deepEqual(all('SELECT metric_id,value FROM observations ORDER BY metric_id'),[
    {metric_id:'runpod.account_balance',value:'0'},{metric_id:'runpod.daily_cost',value:'1.25'},
    {metric_id:'runpod.spend_rate_limit',value:'0'}]);
  assert.deepEqual(all('SELECT status,last_error FROM connections'),[{status:'partial',last_error:'upstream_error'}]);
});

test('Vultr stores previous transfer history while publishing the active bandwidth window', async () => {
  const {sqlite,db,collect} = await fixture('vultr');
  try {
    const response = (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      assert.equal(url.origin,'https://api.vultr.com');
      if (url.pathname === '/v2/account') return Response.json({account:{balance:0,pending_charges:0}});
      if (url.pathname === '/v2/billing/history') return Response.json({billing_history:[],meta:{total:0,links:{next:'',prev:''}}});
      assert.equal(url.pathname,'/v2/account/bandwidth');
      return Response.json({bandwidth:{
        previous_month:{timestamp_start:'1790812800',timestamp_end:'1793491199',gb_out:7},
        current_month_to_date:{timestamp_start:'1793491200',timestamp_end:'1795089601',gb_out:2}
      }});
    };
    await collect('2026-11-19T12:00:00.000Z',response,undefined,'2026-11-19T12:00:02.000Z');
    await collect('2026-11-19T12:01:00.000Z',response,undefined,'2026-11-19T12:01:02.000Z');

    const metricId = 'vultr.current_month_outbound_gb';
    const current = await queryMetrics(db,{connectionId:'c',metricId,limit:4});
    assert.deepEqual(current.map(({value,periodStart,periodEnd,observedAt}) => [value,periodStart,periodEnd,observedAt]),[
      ['2','2026-11-01T00:00:00.000Z','2026-11-19T12:00:01.000Z','2026-11-19T12:01:02.000Z']
    ]);
    const history = await queryMetrics(db,{connectionId:'c',metricId,history:true,reportingWindow:true,limit:4});
    assert.deepEqual(history.map(({value,periodStart,periodEnd,providerUpdatedAt}) => [value,periodStart,periodEnd,providerUpdatedAt]),[
      ['2','2026-11-01T00:00:00.000Z','2026-11-19T12:00:01.000Z','2026-11-19T12:00:01.000Z'],
      ['7','2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z','2026-10-31T23:59:59.000Z']
    ]);
  } finally {
    sqlite.close();
  }
});

test('Cloudflare allowance refresh preserves evidence on access failure and retires cancelled live limits', async () => {
  const accountId = 'a'.repeat(32);
  const subscriptionId = 'WORKERSFIXTURE1234';
  const start = '2026-12-03T00:00:00.000Z';
  const reset = '2027-01-03T00:00:00.000Z';
  const limit = 'cloudflare.workers_standard_included_requests';
  const {sqlite,collect,all} = await fixture('cloudflare',{accountId,apiKey:'fixture'});
  const meter = {BillingAccountId:accountId,ChargeCategory:'Usage',BillingCurrency:'USD',BillingPeriodStart:start,
    ChargePeriodStart:start,ChargePeriodEnd:'2026-12-04T00:00:00.000Z',ServiceName:'Workers Standard requests',
    ConsumedUnit:'requests',ConsumedQuantity:125,SubscriptionId:subscriptionId,BilledCost:0,ContractedCost:0};
  function fetchSnapshot(state: 'Paid' | 'denied' | 'Cancelled') {
    return (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/d1/database')) return Response.json(d1List(1,0,[]));
      if (path === '/client/v4/graphql') return Response.json({data:{viewer:{accounts:[{
        accountTag:accountId,workers:[],d1:[],r2:[],kv:[]
      }]}}});
      if (path.endsWith('/billable-usage')) return Response.json({success:true,errors:[],result:[meter]});
      assert.equal(path,`/client/v4/accounts/${accountId}/subscriptions/${subscriptionId}`);
      if (state === 'denied') return new Response(null,{status:403});
      return Response.json({success:true,errors:[],result:{id:subscriptionId,state,frequency:'monthly',
        current_period_start:start,current_period_end:reset,
        rate_plan:{id:'WORKERS_PAID',scope:'account',is_contract:false,externally_managed:false}}});
    };
  }
  try {
    const observedAt = '2026-12-04T12:00:00.000Z';
    const quota = 'SELECT used,quota_limit,window_start,reset_at,source_ref,observed_at FROM quota_windows';
    const currentLimit = `SELECT value FROM metric_current WHERE metric_id = '${limit}'`;
    const saved = [{used:'125',quota_limit:'10000000',window_start:start,reset_at:reset,
      source_ref:'cloudflare.workers-paid.requests',observed_at:observedAt}];
    await collect(observedAt,fetchSnapshot('Paid'));
    assert.deepEqual(all(quota),saved);
    assert.deepEqual(all(currentLimit),[{value:'10000000'}]);

    await collect('2026-12-04T13:00:00.000Z',fetchSnapshot('denied'));
    assert.deepEqual(all(quota),saved);
    assert.deepEqual(all(currentLimit),[{value:'10000000'}]);
    assert.deepEqual(all('SELECT status,last_error FROM connections'),[{status:'connected',last_error:null}]);

    await collect('2026-12-04T14:00:00.000Z',fetchSnapshot('Cancelled'));
    assert.deepEqual(all(quota),[]);
    assert.deepEqual(all(currentLimit),[]);
    assert.deepEqual(all(`SELECT value FROM observations WHERE metric_id = '${limit}'`),[{value:'10000000'}]);
    assert.deepEqual(all("SELECT DISTINCT value FROM metric_current WHERE kind = 'cost'"),[{value:'0'}]);
  } finally {
    sqlite.close();
  }
});

test('Cloudflare D1 and KV billing meters verify one account plan and retain daily readings after cancellation', async () => {
  const accountId = 'b'.repeat(32);
  const subscriptionId = 'DKFIXTURE1234';
  const start = '2026-12-03T00:00:00.000Z';
  const end = '2026-12-04T00:00:00.000Z';
  const reset = '2027-01-03T00:00:00.000Z';
  const receivedAt = '2026-12-04T12:02:00.000Z';
  const {sqlite,db,collect,all} = await fixture('cloudflare',{accountId,apiKey:'fixture'});
  const readings = [
    ['D1 - Rows Read','Count',0,0],
    ['d1_rows_written','Rows',431,0.1],
    ['D1 - Storage','GB-months',1.25,0.75],
    ['worker_kv_reads','Count',104,0],
    ['KV Writes','Keys',5,0.025],
    ['KV Deletes','Count',1,0.005],
    ['KV Lists','Requests',1,0.005],
    ['KV Storage','GB-months',0.5,0.15]
  ] as const;
  const result = readings.map(([ServiceName,ConsumedUnit,ConsumedQuantity,cost])=>({
    BillingAccountId:accountId,ChargeCategory:'Usage',BillingCurrency:'USD',BillingPeriodStart:start,ChargePeriodStart:start,
    ChargePeriodEnd:end,ServiceName,ConsumedUnit,ConsumedQuantity,SubscriptionId:subscriptionId,BilledCost:cost,ContractedCost:cost
  }));
  const requests: string[] = [];
  function snapshot(state: 'Paid' | 'Cancelled', billingRows = result) {
    return (input: RequestInfo | URL) => {
      const {pathname} = new URL(String(input));
      requests.push(pathname);
      if (pathname.endsWith('/d1/database')) return Response.json(d1List(1,0,[]));
      if (pathname.endsWith('/r2/metrics')) return new Response(null,{status:403});
      if (pathname === '/client/v4/graphql') return Response.json({data:{viewer:{accounts:[{
        accountTag:accountId,workers:[],d1:[],r2:[],kv:[]
      }]}}});
      if (pathname.endsWith('/billable-usage')) return Response.json({success:true,errors:[],result:billingRows});
      assert.equal(pathname,`/client/v4/accounts/${accountId}/subscriptions/${subscriptionId}`);
      return Response.json({success:true,errors:[],result:{id:subscriptionId,state,frequency:'monthly',
        current_period_start:start,current_period_end:reset,
        rate_plan:{id:'WORKERS_PAID',scope:'account',is_contract:false,externally_managed:false}}});
    };
  }
  try {
    await collect('2026-12-04T12:00:00.000Z',snapshot('Paid'),undefined,receivedAt);
    assert.equal(requests.length,6);
    assert.equal(requests.filter(path=>path.includes('/subscriptions/')).length,1);
    const quotas = await listQuotaWindows(db,{authenticated:true,connectionId:'c',asOf:receivedAt});
    assert.deepEqual(quotas.map(({metricKey,unit,used,limit})=>[metricKey,unit,used,limit]),[
      ['cloudflare.d1_metered_rows_read','rows','0','25000000000'],
      ['cloudflare.d1_metered_rows_written','rows','431','50000000'],
      ['cloudflare.kv_metered_keys_deleted','count','1','1000000'],
      ['cloudflare.kv_metered_keys_read','count','104','10000000'],
      ['cloudflare.kv_metered_keys_written','count','5','1000000'],
      ['cloudflare.kv_metered_list_requests','requests','1','1000000']
    ]);
    assert.ok(quotas.every(window=>window.windowStart===start && window.resetAt===reset &&
      window.availability==='available' && window.observedAt===receivedAt));
    const daily = all(`SELECT metric_id,value,period_start,period_end FROM observations
      WHERE metric_id GLOB 'cloudflare.daily_*_metered_*' ORDER BY metric_id`);
    assert.deepEqual(daily.map(({metric_id,value})=>[metric_id,value]),[
      ['cloudflare.daily_d1_metered_rows_read','0'], ['cloudflare.daily_d1_metered_rows_written','431'],
      ['cloudflare.daily_d1_metered_storage','1250000000'], ['cloudflare.daily_kv_metered_keys_deleted','1'],
      ['cloudflare.daily_kv_metered_keys_read','104'], ['cloudflare.daily_kv_metered_keys_written','5'],
      ['cloudflare.daily_kv_metered_list_requests','1'], ['cloudflare.daily_kv_metered_storage','500000000']
    ]);
    assert.ok(daily.every(({period_start,period_end})=>period_start===start && period_end===end));
    assert.deepEqual(all("SELECT metric_id,value FROM metric_current WHERE kind = 'cost' ORDER BY metric_id"),[
      {metric_id:'cloudflare.d1_billed_usage_cost',value:'0.85'}, {metric_id:'cloudflare.kv_billed_usage_cost',value:'0.185'}
    ]);
    await collect('2026-12-04T14:00:00.000Z',snapshot('Cancelled'),undefined,'2026-12-04T14:02:00.000Z');
    assert.equal(requests.length,12);
    assert.equal(requests.filter(path=>path.includes('/subscriptions/')).length,2);
    assert.deepEqual(all("SELECT metric_id FROM metric_current WHERE kind = 'limit'"),[]);
    assert.deepEqual(all('SELECT metric_key FROM quota_windows'),[]);
    assert.equal(all("SELECT metric_id FROM observations WHERE kind = 'limit'").length,6);
    assert.deepEqual(all(`SELECT metric_id,value,period_start,period_end FROM observations
      WHERE metric_id GLOB 'cloudflare.daily_*_metered_*' ORDER BY metric_id`),daily);

    const d1Daily = {connectionId:'c',metricId:'cloudflare.daily_d1_metered_rows_read',history:true,limit:10};
    assert.deepEqual((await queryMetrics(db,d1Daily)).map(point=>point.value),['0']);
    const disputed = {...result[0]!,ConsumedQuantity:7,ChargePeriodEnd:'2026-12-03T23:00:00.000Z'};
    await collect('2026-12-04T15:00:00.000Z',snapshot('Cancelled',[...result,disputed]),undefined,'2026-12-04T15:02:00.000Z');
    assert.deepEqual(await queryMetrics(db,d1Daily),[]);
    assert.deepEqual(await queryMetrics(db,{...d1Daily,metricId:'cloudflare.d1_metered_rows_read',history:false}),[]);
    assert.deepEqual((await queryMetrics(db,{...d1Daily,includeSupersededEvidence:true})).map(point=>point.value),['0']);
    assert.deepEqual((await queryMetrics(db,{...d1Daily,metricId:'cloudflare.daily_kv_metered_keys_read'}))
      .map(point=>point.value),['104']);
    await collect('2026-12-04T16:00:00.000Z',snapshot('Cancelled'),undefined,'2026-12-04T16:02:00.000Z');
    assert.deepEqual((await queryMetrics(db,d1Daily)).map(point=>[point.value,point.observedAt]),[['0','2026-12-04T16:02:00.000Z']]);
    assert.equal((await queryMetrics(db,{...d1Daily,includeSupersededEvidence:true})).length,2);
  } finally {
    sqlite.close();
  }
});

test('Cloudflare R2 storage and transfer observations stay separate from account cost and support closed-day history', async () => {
  const accountId = 'c'.repeat(32);
  const start = '2026-12-03T00:00:00.000Z';
  const end = '2026-12-04T00:00:00.000Z';
  const firstReceipt = '2026-12-04T12:02:00.000Z';
  const {sqlite,db,collect,all} = await fixture('cloudflare',{accountId,apiKey:'fixture'});
  const paths:string[] = [];
  const fetchSnapshot = (optionalStatus:'available'|'denied'|'throttled' = 'available') => (input:RequestInfo | URL,init?:RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/r2/metrics')) {
      paths.push('r2-storage');
      if (optionalStatus === 'denied') return new Response(null,{status:403});
      return Response.json({success:true,errors:[],result:{standard:{published:{payloadSize:1024,objects:0}},
        infrequentAccess:{uploaded:{metadataSize:2048}}}});
    }
    if (url.pathname === '/client/v4/graphql') {
      const {operationName,variables} = JSON.parse(init?.body as string);
      paths.push(operationName);
      if (operationName === 'R2Bandwidth') {
        if (optionalStatus === 'denied') return new Response(null,{status:403});
        if (optionalStatus === 'throttled') return new Response(null,{status:429,headers:{'retry-after':'90'}});
        assert.equal(variables.accountId,accountId);
        const upload = variables.timeFrom === start ? 102400 : 204800;
        return Response.json({data:{viewer:{accounts:[{accountTag:accountId,bandwidth:[{
          sum:{bytesUpload:upload,bytesDownload:0},max:{bandwidthLimitBitsPerSecond:1000000000001}
        }]}]}}});
      }
      return Response.json({data:{viewer:{accounts:[{accountTag:accountId,workers:[],d1:[],r2:[],kv:[]}]}}});
    }
    if (url.pathname.endsWith('/d1/database')) { paths.push('inventory'); return Response.json(d1List(1,0,[])); }
    const anchor = '2026-12-01T00:00:00.000Z';
    if (url.pathname.endsWith('/billable-usage/info')) {
      paths.push('billing-info');
      return cloudflareBillableUsageInfo(url,init,accountId,anchor);
    }
    assert.ok(url.pathname.endsWith('/billable-usage'));
    paths.push('billing');
    return Response.json({success:true,errors:[],result:[{BillingAccountId:accountId,BillingCurrency:'USD',
      ChargeCategory:'Usage',SubscriptionId:cloudflareFixtureSubscription,BillingPeriodStart:anchor,ChargePeriodStart:start,ChargePeriodEnd:end,
      ServiceFamilyName:'R2',ServiceName:'R2 Storage',BilledCost:0.7,ContractedCost:0.7}]});
  };
  const metricId = 'cloudflare.r2_bandwidth_analytics_upload_bytes';
  try {
    await collect('2026-12-04T12:00:00.000Z',fetchSnapshot(),undefined,firstReceipt);
    assert.deepEqual(paths.sort(),['AccountUsage','R2Bandwidth','billing','inventory','r2-storage']);
    const storage = await queryMetrics(db,{connectionId:'c',metricId:'cloudflare.r2_storage_standard_published_payload_bytes',limit:10});
    assert.deepEqual(storage.map(row=>[row.value,row.unit,row.observedAt,row.periodStart,row.periodEnd]),[['1024','bytes',firstReceipt,null,null]]);
    const bandwidth = await queryMetrics(db,{connectionId:'c',metricId,limit:10});
    assert.deepEqual(bandwidth.map(row=>[row.value,row.unit,row.reportedDate,row.periodStart,row.periodEnd,row.completeness]),
      [['102400','bytes','2026-12-03',start,end,'partial']]);
    assert.deepEqual(all('SELECT billed_cost FROM cost_records WHERE grain = \'billing_cycle\''),[{billed_cost:'0.7'}]);
    assert.equal(all('SELECT * FROM quota_windows').length,0);

    await collect('2026-12-04T13:00:00.000Z',fetchSnapshot('denied'));
    assert.deepEqual(await queryMetrics(db,{connectionId:'c',metricId,limit:10}),bandwidth);
    assert.deepEqual(all('SELECT status,last_error FROM connections'),[{status:'connected',last_error:null}]);

    const clock = Date.now();
    await collect(new Date(clock).toISOString(),fetchSnapshot('throttled'));
    const connection = all('SELECT retry_not_before,retry_count,collection_sources FROM connections')[0]!;
    assert.equal(connection.retry_not_before,0);
    assert.equal(connection.retry_count,0);
    const r2Status = JSON.parse(connection.collection_sources as string).find((source:{id:string})=>source.id==='r2-bandwidth');
    assert.equal(r2Status?.error,'rate_limited');
    assert.ok(r2Status.retryAt >= clock + 90_000);
    paths.length = 0;
    await collect(new Date(clock+30_000).toISOString(),fetchSnapshot('throttled'));
    assert.deepEqual(paths.sort(),['AccountUsage','billing','inventory','r2-storage']);
    assert.deepEqual(JSON.parse(all('SELECT collection_sources FROM connections')[0]!.collection_sources as string)
      .find((source:{id:string})=>source.id==='r2-bandwidth'),r2Status);

    const date = '2026-12-02';
    const range = historyRange(date,date,'cloudflare');
    assert.ok(range);
    assert.equal(await queueBackfill(db,'c',range),true);
    paths.length = 0;
    await collect('2026-12-04T13:50:00.000Z',fetchSnapshot('throttled'),undefined,'2026-12-04T13:50:02.000Z',date);
    assert.deepEqual(paths.sort(),['AccountUsage','R2Bandwidth','billing','billing-info']);
    assert.deepEqual(all('SELECT next_date,status,last_error FROM connection_backfills'),
      [{next_date:date,status:'pending',last_error:'rate_limited'}]);
    paths.length = 0;
    await collect('2026-12-04T14:00:00.000Z',fetchSnapshot(),undefined,'2026-12-04T14:00:02.000Z',date);
    assert.deepEqual(paths.sort(),['AccountUsage','R2Bandwidth','billing','billing-info']);
    assert.deepEqual(all('SELECT status,last_error FROM connection_backfills'),[{status:'completed',last_error:null}]);
    assert.deepEqual((await queryMetrics(db,{connectionId:'c',metricId,history:true,limit:10}))
      .map(row=>[row.reportedDate,row.value]),[[date,'204800'],['2026-12-03','102400']]);
    assert.deepEqual(await queryMetrics(db,{connectionId:'c',metricId,limit:10}),bandwidth);
  } finally {
    sqlite.close();
  }
});

test('history imports spend queue budget and populate reporting days without replacing current measurements', async () => {
  const accountId = 'a'.repeat(32);
  const {sqlite,db,env,collect,queued,all} = await fixture('cloudflare',{accountId,apiKey:'fixture'});
  const now = Date.now();
  const day = new Date(now - 2 * 86_400_000).toISOString().slice(0,10);
  const from = day + 'T00:00:00.000Z';
  const to = new Date(Date.parse(from) + 86_400_000).toISOString();
  const fetcher = globalThis.fetch;
  try {
    await collect(new Date(now).toISOString(),d1List(1,1,[d1Row(1)]));
    const before = all('SELECT * FROM metric_current');
    assert.equal(before.length,1);
    const range = historyRange(day,day,'cloudflare');
    assert.ok(range);
    assert.equal(await queueBackfill(db,'c',range),true);
    assert.equal(await enqueueConnection(env,'c'),'queued');
    assert.equal((queued[0] as {historyDate:string}).historyDate,day);
    const billingReads:string[] = [];
    globalThis.fetch = async (input,init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/billable-usage/info')) {
        billingReads.push('info');
        return cloudflareBillableUsageInfo(url,init,accountId,from);
      }
      if (url.pathname.endsWith('/billable-usage')) {
        billingReads.push('usage');
        assert.equal(url.searchParams.get('to'),to.slice(0,10));
        return Response.json({success:true,errors:[],result:[{
          BillingAccountId:accountId,BillingCurrency:'USD',BillingPeriodStart:from,ChargeCategory:'Usage',SubscriptionId:cloudflareFixtureSubscription,
          ServiceName:'D1',ServiceFamilyName:'D1',ChargePeriodStart:from,ChargePeriodEnd:to,BilledCost:0.125
        }]});
      }
      assert.equal(url.pathname,'/client/v4/graphql');
      const {operationName,variables} = JSON.parse(String(init?.body));
      if (operationName === 'R2Bandwidth') {
        assert.deepEqual(variables,{accountId,timeFrom:from,timeTo:to});
        return Response.json({data:{viewer:{accounts:[{accountTag:accountId,bandwidth:[]}]}}});
      }
      assert.equal(operationName,'AccountUsage');
      assert.equal(variables.dayFrom,day);
      return Response.json({data:{viewer:{accounts:[{
        accountTag:accountId,workers:[],d1:[{sum:{rowsRead:123,rowsWritten:7},avg:{sampleInterval:1}}],r2:[],kv:[]
      }]}}});
    };
    await runCollection(env,queued[0]);
    assert.deepEqual(billingReads,['info','usage']);
    assert.equal((await getBackfill(db,'c'))?.status,'completed');
    assert.deepEqual(all('SELECT * FROM metric_current'),before);
    const archived = await queryMetrics(db,{window:{from,to},reportingWindow:true,history:true,limit:10});
    assert.deepEqual(archived.map(row=>[row.metricId,row.value]),[
      ['cloudflare.d1_analytics_rows_read','123'],['cloudflare.d1_analytics_rows_written','7'],
      ['cloudflare.daily_d1_billed_usage_cost','0.125']
    ]);
    assert.ok(archived.every(row=>row.observedAt >= to));
    assert.deepEqual(all('SELECT billed_cost, grain, charge_period_start FROM cost_records'), [
      {billed_cost:'0.125',grain:'daily',charge_period_start:from}
    ]);
  } finally {
    globalThis.fetch = fetcher;
    sqlite.close();
  }
});

test('Upstash collects account products once and all Redis databases across jobs', async () => {
  const now = new Date().toISOString();
  const {all,collect,env,queued,sqlite} = await fixture('upstash',{email:'example@example.com',apiKey:'fixture',databaseId:'legacy-db'});
  const ids = ['redis-a','redis-b','redis-c','redis-d','redis-e','redis-f'];
  const firstPageRequests: string[] = [];
  const list = async (input: RequestInfo | URL) => {
    const {pathname} = new URL(String(input));
    firstPageRequests.push(pathname);
    if (pathname === '/v2/vector/index/stats') return Response.json({billing:5.125,storage:1024});
    if (pathname === '/v2/search/stats') return Response.json({request:0});
    if (['/v2/qstash/users','/v2/vector/index','/v2/search'].includes(pathname)) return Response.json([]);
    assert.equal(pathname,'/v2/redis/databases');
    return Response.json(ids.map(database_id => ({database_id,database_name:database_id,rest_token:'discarded'})));
  };
  const fetcher = globalThis.fetch;
  try {
    await collect(now,list);
    assert.deepEqual(firstPageRequests.sort(),[
      '/v2/qstash/users','/v2/redis/databases','/v2/search','/v2/search/stats','/v2/vector/index','/v2/vector/index/stats'
    ]);
    assert.equal(queued.length,1);
    globalThis.fetch = async input => {
      const path = new URL(String(input)).pathname;
      const id = path.split('/').at(-1)!;
      assert.ok(ids.includes(id));
      return Response.json(path.includes('/stats/') ? {total_monthly_billing:0} : {database_id:id,db_disk_threshold:10});
    };
    for (let index = 0; index < queued.length; index++) {
      assert.ok(index < 3);
      await runCollection(env,queued[index]);
    }
    assert.equal(queued.length,2);
    assert.deepEqual(all("SELECT resource_id,value,currency FROM observations WHERE metric_id = 'upstash.monthly_cost' ORDER BY resource_id"),
      ids.map(id => ({resource_id:'redis/' + id,value:'0',currency:'USD'})));
    assert.deepEqual(all('SELECT reported_cost,billed_cost,billing_currency FROM cost_records'),
      ids.map(() => ({reported_cost:'0',billed_cost:null,billing_currency:'USD'})));
    assert.deepEqual(all(`SELECT metric_id,value,currency FROM metric_current
      WHERE coverage='account' ORDER BY metric_id`),[
      {metric_id:'upstash.search_requests',value:'0',currency:''},
      {metric_id:'upstash.vector_reported_cost',value:'5.125',currency:'USD'},
      {metric_id:'upstash.vector_storage_bytes',value:'1024',currency:''}
    ]);
    assert.deepEqual(all('SELECT status,collection_cursor FROM connections'),[{status:'connected',collection_cursor:null}]);
    assert.equal(all("SELECT * FROM collection_resources WHERE name = 'discarded'").length,0);
    const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0,10);
    const range = historyRange(day,day,'upstash');
    assert.ok(range);
    const db = (env as Env).DB;
    assert.equal(await queueBackfill(db,'c',range),true);
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      assert.equal(url.searchParams.get('period'),'7d');
      assert.ok(ids.includes(url.pathname.split('/').at(-1)!));
      return Response.json({dailybilling:[{x:day + 'T12:00:00Z',y:1.23}]});
    };
    for (let index = 2; index < 4; index++) {
      assert.equal(await enqueueConnection(env,'c'),'queued');
      await runCollection(env,queued[index]);
    }
    assert.equal((await getBackfill(db,'c'))?.status,'completed');
    assert.deepEqual(all("SELECT resource_id,value,currency FROM observations WHERE metric_id = 'upstash.previous_day_cost' ORDER BY resource_id"),
      ids.map(id => ({resource_id:'redis/' + id,value:'1.23',currency:'USD'})));
    assert.deepEqual(all("SELECT reported_cost,billed_cost FROM cost_records WHERE grain = 'daily'"),
      ids.map(() => ({reported_cost:'1.23',billed_cost:null})));
    assert.equal(all("SELECT * FROM metric_current WHERE metric_id = 'upstash.previous_day_cost'").length,0);
  } finally {
    globalThis.fetch = fetcher;
    sqlite.close();
  }
});

test('upstream Retry-After delays scheduled and manual collection on the same connection', async () => {
  const {all,collect,env,sqlite} = await fixture('resend');
  try {
    const started = Date.now();
    await collect(new Date(started).toISOString(),() => new Response(null,{status:429,headers:{'retry-after':'600'}}));
    const [state] = all('SELECT retry_count,retry_not_before,lease_token,last_error FROM connections');
    assert.equal(state?.retry_count,1);
    assert.ok(Number(state?.retry_not_before) >= started + 600_000);
    assert.equal(state?.lease_token,null);
    assert.equal(state?.last_error,'rate_limited');
    assert.equal(await enqueueConnection(env,'c',true),'unavailable');
    assert.equal(await enqueueConnection(env,'c'),'unavailable');
  } finally { sqlite.close(); }
});

test('the issued invoice list archives changes without repeating unchanged Linode and Vultr documents each day', async () => {
  for (const provider of ['linode','vultr']) {
    const {all,collect,sqlite} = await fixture(provider);
    using close = {[Symbol.dispose]:() => sqlite.close()};
    const upstream = (amount:number) => (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/v4/account/invoices') return Response.json({data:[{id:10,date:'2026-11-01T00:00:00',total:amount}],page:1,pages:1,results:1});
      if (url.pathname === '/v2/billing/history') return Response.json({billing_history:[{id:10,type:'invoice',date:'2026-11-01T00:00:00Z',amount}],
        meta:{total:1,links:{next:'',prev:''}}});
      if (url.pathname === '/v4/account') return Response.json({balance:0});
      if (url.pathname === '/v2/account') return Response.json({account:{balance:0}});
      if (url.pathname === '/v4/account/transfer') return new Response(null,{status:403});
      if (url.pathname === '/v2/account/bandwidth') return Response.json({bandwidth:{}});
      assert.fail(url.pathname);
    };
    await collect('2026-11-27T12:00:00.000Z',upstream(12));
    await collect('2026-11-28T12:00:00.000Z',upstream(12));
    await collect('2026-11-29T12:00:00.000Z',upstream(15));
    assert.deepEqual(all("SELECT value FROM observations WHERE resource_id='invoice/10' AND kind='cost' ORDER BY observed_at"),[
      {value:'12'},{value:'15'}
    ]);
    assert.deepEqual(all('SELECT billed_cost FROM cost_records'),[{billed_cost:'15'}]);
  }
});

test('Fastly keeps an unchanged invoice visible across snapshot compaction, backfill replay and invoice rollover', async (t) => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  t.mock.method(Date,'now',() => now);
  const {all,collect,db,env,queued,sqlite} = await fixture('fastly');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const invoice = {invoice_id:'10',customer_id:'testAccount',currency_code:'EUR',monthly_transaction_amount:12,
    billing_start_date:'2026-10-01T00:00:00Z',billing_end_date:'2026-11-01T00:00:00Z',invoice_posted_on:'2026-11-02T00:00:00Z',
    transaction_line_items:[{product_line:'Network',product_group:'Core',product_name:'Bandwidth',region:'Europe',amount:12}]};
  await collect('2026-11-30T14:00:00.000Z',{data:[invoice]});
  await collect('2026-11-30T14:01:00.000Z',{data:[invoice]});
  const interval = {from:'2026-10-01T00:00:00.000Z',to:'2026-11-01T00:00:00.000Z',fromDate:'2026-10-01',toDate:'2026-10-31'};
  const chartDb = {...db,batch:(statements:D1PreparedStatement[]) => Promise.all(statements.map(statement=>statement.all()))} as D1Database;
  const chart = () => loadDashboardSeries(chartDb,{connectionId:'c',sections:[],interval,page:1});
  assert.equal((await chart()).series.length,2);
  const range = historyRange('2026-10-31','2026-10-31','fastly',now)!;
  assert.equal(await queueBackfill(db,'c',range),true);
  assert.equal(await enqueueConnection(env,'c'),'queued');
  const fetcher = globalThis.fetch;
  globalThis.fetch = async () => Response.json({data:[invoice]});
  try {
    await runCollection(env,queued[0],() => '2026-11-30T15:00:01.000Z');
  } finally {
    globalThis.fetch = fetcher;
  }
  assert.equal((await getBackfill(db,'c'))?.status,'completed');
  assert.deepEqual(all('SELECT billed_cost,observed_at FROM cost_records'),[{billed_cost:'12',observed_at:'2026-11-30T15:00:01.000Z'}]);
  assert.deepEqual((await chart()).series.map(series=>series.samples[0]?.value),['12','12']);
  await collect('2026-11-30T15:02:00.000Z',{data:[{...invoice,invoice_id:'11',billing_start_date:'2026-11-01T00:00:00Z',
    billing_end_date:'2026-11-20T00:00:00Z',invoice_posted_on:'2026-11-21T00:00:00Z'}]});
  assert.deepEqual((await chart()).series.map(series=>series.samples[0]?.value),['12','12']);
});

test('Qdrant history retains the monthly metering report when the usage breakdown is rate-limited', async (t) => {
  const now = Date.parse('2026-11-30T15:00:00Z');
  const retryAt = new Date(now + 600_000);
  t.mock.method(Date,'now',() => now);
  const accountUuid = '00000000-0000-4000-8000-000000000001';
  const {all,db,env,sqlite,queued} = await fixture('qdrant',{accountUuid,apiKey:'fixture-key'});
  using close = {[Symbol.dispose]:() => sqlite.close()};
  sqlite.prepare('UPDATE connections SET due_at=? WHERE id=?').run(now + 3_600_000,'c');
  const requests: string[] = [];
  t.mock.method(globalThis,'fetch',async (input: URL) => {
    const path = input.pathname;
    requests.push(path);
    if (path.endsWith('/meterings')) {
      return Response.json({items:[{year:2026,month:10,currency:'EUR',amountMillicents:'499901'}]});
    }
    assert.ok(path.endsWith('/usage-breakdown'));
    return new Response(null,{status:429,headers:{'Retry-After':retryAt.toUTCString()}});
  });
  assert.equal(await queueBackfill(db,'c',{first:'2026-10-31',last:'2026-10-31'}),true);
  assert.equal(await enqueueConnection(env,'c'),'queued');
  assert.equal((queued[0] as {historyDate:string}).historyDate,'2026-10-31');
  await runCollection(env,queued[0]);
  assert.equal(requests.length,2);
  const history = await getBackfill(db,'c');
  assert.equal(history?.status,'pending');
  assert.equal(history?.error,'rate_limited');
  assert.deepEqual(all('SELECT retry_count,retry_not_before FROM connections'),[
    {retry_count:1,retry_not_before:+retryAt}
  ]);
  assert.deepEqual(all('SELECT grain,reported_cost,billed_cost,billing_currency FROM cost_records'),[
    {grain:'billing_cycle',reported_cost:'4.99901',billed_cost:null,billing_currency:'EUR'}
  ]);
});

test('a D1 account scan continues across jobs and removes obsolete current data only after its last page', async () => {
  const { sqlite, all, collect, queued } = await fixture('cloudflare', {
    accountId: 'a'.repeat(32), apiKey: 'fixture', databaseId: d1Id(101)
  });
  try {
    await collect('2026-11-29T10:00:00.000Z', d1List(1, 2, [d1Row(101), d1Row(102)]));
    const current = () => all('SELECT resource_id FROM metric_current').map(row => row.resource_id);
    const status = () => all('SELECT status, collection_cursor AS cursor FROM connections')[0]!;
    assert.equal(status().status, 'connected');
    assert.equal(current().length, 2);

    await collect('2026-11-29T11:00:00.000Z', d1List(1, 101, Array.from({ length: 100 }, (_, i) => d1Row(i + 1))));
    assert.equal(status().status, 'pending');
    assert.ok(status().cursor);
    assert.equal(queued.length, 1);
    assert.ok(current().includes('d1/' + d1Id(102)));

    const { uuid, name } = d1Row(101);
    await collect('2026-11-29T11:01:00.000Z', d1List(2, 101, [{ uuid, name: name + '-renamed' }]));
    assert.deepEqual(status(), { status: 'connected', cursor: null });
    assert.equal(current().length, 101);
    assert.ok(current().includes('d1/' + d1Id(101)));
    assert.ok(!current().includes('d1/' + d1Id(102)));
    assert.deepEqual(all("SELECT name FROM collection_resources WHERE resource_id = 'd1/" + d1Id(101) + "'"), [
      { name: 'database-101-renamed' }
    ]);

    await collect('2026-11-29T12:00:00.000Z', d1List(1, 0, []));
    assert.equal(status().status, 'connected');
    assert.equal(current().length, 0);
    assert.equal(all('SELECT * FROM collection_resources').length, 0);
    assert.equal(all('SELECT * FROM observations').length, 102);
  } finally { sqlite.close(); }
});

test('a failed D1 continuation preserves previous data and restarts inventory from the first page', async () => {
  const { sqlite, all, collect } = await fixture('cloudflare', { accountId: 'a'.repeat(32), apiKey: 'fixture' });
  try {
    await collect('2026-11-29T10:00:00.000Z', d1List(1, 1, [d1Row(102)]));
    await collect('2026-11-29T11:00:00.000Z', d1List(1, 101, Array.from({ length: 100 }, (_, i) => d1Row(i + 1))));
    await collect('2026-11-29T11:01:00.000Z', d1List(2, 101, [d1Row(1)]));
    assert.deepEqual(all('SELECT status, last_error AS error, collection_cursor AS cursor FROM connections'), [
      { status: 'partial', error: 'invalid_response', cursor: null }
    ]);
    assert.equal(all("SELECT value FROM metric_current WHERE resource_id = 'd1/" + d1Id(102) + "'").length, 1);
    await collect('2026-11-29T12:00:00.000Z', d1List(1, 1, [d1Row(103)]));
    assert.deepEqual(all('SELECT resource_id FROM metric_current'), [{ resource_id: 'd1/' + d1Id(103) }]);
  } finally { sqlite.close(); }
});

test('Cloudflare refreshes cost and inventory independently across inventory continuations', async () => {
  const accountId = 'a'.repeat(32);
  const { sqlite, all, collect } = await fixture('cloudflare', { accountId, apiKey: 'fixture' });
  const denied = () => new Response(null, { status: 403 });
  const pathname = (input: RequestInfo | URL) => new URL(String(input)).pathname;
  try {
    await collect('2026-11-29T10:00:00.000Z', (input: RequestInfo | URL) => {
      const path = pathname(input);
      if (path.endsWith('/d1/database')) return Response.json(d1List(1, 1, [d1Row(1)]));
      if (path.endsWith('/graphql')) return denied();
      return Response.json({ success: true, errors: [], result: [{
        BillingAccountId: accountId, BillingCurrency: 'USD', BillingPeriodStart: '2026-11-10T00:00:00Z',
        ChargeCategory: 'Usage', ChargePeriodStart: '2026-11-28T00:00:00Z', ChargePeriodEnd: '2026-11-29T00:00:00Z',
        BilledCost: 1.25
      }] });
    });
    assert.deepEqual(all("SELECT value FROM metric_current WHERE kind = 'cost'"), [{ value: '1.25' }]);

    await collect('2026-11-29T11:00:00.000Z', (input: RequestInfo | URL) => {
      const path = pathname(input);
      if (path.endsWith('/d1/database')) return Response.json(d1List(1, 101, Array.from({ length: 100 }, (_, i) => d1Row(i + 2))));
      if (path.endsWith('/billable-usage')) return denied();
      return Response.json({ data: { viewer: { accounts: [{
        accountTag: accountId, workers: [], d1: [{ sum: { rowsRead: 5, rowsWritten: 1 } }], r2: [], kv: []
      }] } } });
    });
    assert.deepEqual(all("SELECT value FROM metric_current WHERE kind = 'cost'"), [{ value:'1.25' }]);
    await collect('2026-11-29T11:01:00.000Z', (input: RequestInfo | URL) => {
      assert.ok(pathname(input).endsWith('/d1/database'));
      return Response.json(d1List(2, 101, [d1Row(102)]));
    });
    assert.deepEqual(all("SELECT value FROM metric_current WHERE metric_id = 'cloudflare.d1_analytics_rows_read'"), [{ value: '5' }]);
    assert.deepEqual(all("SELECT value FROM observations WHERE kind = 'cost'"), [{ value: '1.25' }]);
    assert.deepEqual(all("SELECT resource_id FROM collection_resources WHERE resource_id = 'd1/" + d1Id(1) + "'"), []);
    assert.deepEqual(all("SELECT status, last_error FROM connections"), [{ status: 'partial', last_error: 'unauthorized' }]);
    await collect('2026-11-29T12:00:00.000Z', denied);
    assert.deepEqual(all("SELECT value FROM metric_current WHERE metric_id = 'cloudflare.d1_analytics_rows_read'"), [{ value:'5' }]);
    assert.deepEqual(all("SELECT value FROM observations WHERE metric_id = 'cloudflare.d1_analytics_rows_read'"), [{ value: '5' }]);
    assert.equal(all('SELECT resource_id FROM collection_resources').length, 101);
  } finally { sqlite.close(); }
});

function resend(used: number, dailyReset: string | null, dailyLimit = 100) {
  return {
    object: 'usage',
    emails: {
      daily: { used, sent:used, received:0, limit: dailyLimit, resets_at: dailyReset },
      monthly: { used: 100, sent:100, received:0,limit:10_000 }
    }
  };
}

test('Resend quota uses provider resets and deduplicates each threshold for the entire window', async () => {
  const { sqlite, all, collect } = await fixture('resend');
  try {
    const reset = '2026-11-29T18:00:00.000Z';
    const events = () => all('SELECT threshold, amount, resolved_at AS resolvedAt FROM threshold_alerts ORDER BY CAST(threshold AS INTEGER), created_at');
    await collect('2026-11-29T10:00:00.000Z', resend(100, null));
    const observations = all("SELECT metric_id FROM metric_current WHERE metric_id GLOB 'resend.daily_*' OR metric_id GLOB 'resend.monthly_*' ORDER BY metric_id");
    assert.deepEqual(observations.map(row=>row.metric_id),['daily_emails','daily_limit','daily_received','daily_remaining','daily_sent',
      'monthly_emails','monthly_limit','monthly_received','monthly_remaining','monthly_sent'].map(key=>'resend.'+key));
    await collect('2026-11-29T11:00:00.000Z', resend(100, reset));
    assert.deepEqual(events(), [
      { threshold: '70', amount: '100', resolvedAt: null },
      { threshold: '90', amount: '100', resolvedAt: null },
      { threshold: '100', amount: '100', resolvedAt: null }
    ]);

    await collect('2026-11-29T12:00:00.000Z', resend(96, reset));
    assert.equal(events().filter((row) => row.resolvedAt === null).length, 3);
    await collect('2026-11-29T13:00:00.000Z', resend(94, reset));
    assert.equal(events().filter((row) => row.resolvedAt === null).length, 2);
    await collect('2026-11-29T14:00:00.000Z', resend(0, null));
    assert.equal(events().filter((row) => row.resolvedAt === null).length, 2);
    await collect('2026-11-29T15:00:00.000Z', resend(100, reset));
    assert.equal(events().length, 3);
    await collect('2026-11-29T18:10:00.000Z', resend(72, '2026-11-30T18:00:00.000Z'));
    assert.equal(events().length, 4);
    assert.equal(events().filter((row) => row.resolvedAt === null).length, 1);
  } finally { sqlite.close(); }
});

test('a stale lease cannot send or persist a quota threshold', async () => {
  const { sqlite, all, collect } = await fixture('resend');
  try {
    await collect('2026-11-29T11:00:00.000Z', resend(100, '2026-11-30T00:00:00.000Z'),
      () => sqlite.exec("UPDATE connections SET generation=1, lease_token='newer'"));
    assert.deepEqual(all('SELECT * FROM threshold_alerts'), []);
    assert.deepEqual(all('SELECT * FROM notification_outbox'), []);
  } finally { sqlite.close(); }
});

test('MailerSend requests and ElevenLabs characters use the provider-specific quota pair', async () => {
  const reset = '2026-11-30T00:00:00.000Z';
  const observedAt = '2026-11-29T11:00:00.000Z';
  const cases = [
    {
      provider: 'mailersend', response: { quota: 1000, remaining: 250, reset },
      metric: 'mailersend.daily_requests_used', unit: 'requests'
    },
    {
      provider: 'elevenlabs',
      response: { character_count: 750, character_limit: 1000, next_character_count_reset_unix: Date.parse(reset) / 1000 },
      metric: 'elevenlabs.characters_used', unit: 'characters'
    }
  ];
  for (const { provider, response, metric, unit } of cases) {
    const { sqlite, all, collect } = await fixture(provider);
    try {
      await collect(observedAt, response);
      assert.deepEqual(all('SELECT metric_id AS metric, unit, amount, period_end AS reset, threshold FROM threshold_alerts'),
        [{ metric, unit, amount: '750', reset, threshold: '70' }]);
    } finally { sqlite.close(); }
  }
});

test('budget alerts use an exact actual month-to-date series and identify the currency in the outbox', async () => {
  const { sqlite, db, env, all, collect } = await fixture('digitalocean');
  try {
    const report = (value: string, generated_at: string) => ({ month_to_date_usage: value, generated_at });
    await collect('2026-11-29T10:00:00.000Z', report('9', '2026-11-29T09:00:00.000Z'));
    const [target] = await budgetRuleSettings(db);
    assert.equal(target.currency, 'USD');
    assert.equal(await saveBudgetRule(db, { ...target, currency: 'JPY' }, '', '10', true), 'changed');
    assert.equal(await saveBudgetRule(db, target, '', '10.000000000000000001', true), 'saved');
    await saveNotificationChannel(env, 'slack', '', slack, true);
    await collect('2026-11-29T11:00:00.000Z', report('10.000000000000000000', '2026-11-29T10:00:00.000Z'));
    assert.deepEqual(all('SELECT * FROM threshold_alerts'), []);
    await collect('2026-11-29T12:00:00.000Z', report('10.000000000000000001', '2026-11-29T11:00:00.000Z'));
    assert.deepEqual(all('SELECT currency, amount, limit_value AS budget, resolved_at AS resolvedAt FROM threshold_alerts'), [
      { currency: 'USD', amount: '10.000000000000000001', budget: '10.000000000000000001', resolvedAt: null }
    ]);
    assert.equal(all('SELECT * FROM notification_outbox').length, 1);
    let message = '';
    await drainNotificationOutbox(env, 3, async (_url, init) => {
      message = JSON.parse(String(init!.body)).text;
      return new Response(null, { status: 204 });
    }, () => Date.parse('2026-11-29T12:00:00.000Z'));
    assert.match(message, /DigitalOcean/);
    assert.match(message, /USD\s10\.000000000000000001/);
    assert.match(message, /https:\/\/admin\.example\/alerts/);
    await collect('2026-11-29T13:00:00.000Z', { account_balance: '50' });
    assert.deepEqual(all('SELECT resolved_at FROM threshold_alerts'), [{ resolved_at: null }]);
    await collect('2026-11-29T14:00:00.000Z', report('9.49', '2026-11-29T13:00:00.000Z'));
    assert.deepEqual(all('SELECT resolved_at FROM threshold_alerts'), [{ resolved_at: '2026-11-29T14:00:00.000Z' }]);
    await collect('2026-12-01T11:00:00.000Z', report('11', '2026-11-30T23:00:00.000Z'));
    assert.equal(all('SELECT * FROM threshold_alerts').length, 1);
    await collect('2026-12-01T12:00:00.000Z', report('11', '2026-12-01T11:00:00.000Z'));
    assert.equal(all('SELECT * FROM threshold_alerts').length, 2);
  } finally { sqlite.close(); }
});

function openaiCost(date: string, value: string, currency = 'usd') {
  const start_time = Date.parse(date + 'T00:00:00.000Z') / 1_000;
  return {
    object: 'page', has_more: false, next_page: null, data: [
      { object: 'bucket', start_time, end_time: start_time + 86_400, results: [
        { object: 'organization.costs.result', amount: { value, currency } }
      ] }
    ]
  };
}

function openaiCostDays(...days: Array<[date: string, amount: string, currency?: string]>) {
  return { object: 'page', has_more: false, next_page: null, data: days.flatMap(day => openaiCost(...day).data) };
}

test('OpenAI budget rejects a day withdrawn by the same collection and uses restored or revised amounts once', async () => {
  const { sqlite, db, collect, all } = await fixture('openai');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  await collect('2026-11-02T10:00:00.000Z', openaiCost('2026-11-01', '100'));
  const [target] = await budgetRuleSettings(db);
  assert.equal(await saveBudgetRule(db, target, '', '101', false), 'saved');

  await collect('2026-11-03T10:00:00.000Z', openaiCost('2026-11-02', '10'));
  assert.deepEqual(all('SELECT amount FROM threshold_alerts'), []);
  assert.deepEqual(all('SELECT amount FROM budget_observations'), []);

  await collect('2026-11-03T10:10:00.000Z', openaiCostDays(['2026-11-01', '0'], ['2026-11-02', '10']));
  assert.deepEqual(all('SELECT amount FROM budget_observations'), [{ amount: '10' }]);
  await collect('2026-11-03T10:20:00.000Z', openaiCostDays(['2026-11-01', '100', 'eur'], ['2026-11-02', '10']));
  assert.deepEqual(all('SELECT amount FROM threshold_alerts'), []);
  await collect('2026-11-03T10:30:00.000Z', openaiCostDays(['2026-11-01', '91.000000000000000001'], ['2026-11-02', '10']));
  assert.deepEqual(all('SELECT amount FROM threshold_alerts'), [{ amount: '101.000000000000000001' }]);
});

test('OpenRouter cannot commit a daily budget if historical Activity was withdrawn after assessment', async () => {
  const { sqlite, db, collect, all } = await fixture('openrouter');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const reports = (date: string, amount: string) => (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/credits') return Response.json({ data: { total_credits: '1000', total_usage: '500' } });
    assert.equal(url.searchParams.get('date'), date);
    return Response.json({ data: [{ date, model: 'test/model', model_permaslug: 'test/model-v1', endpoint_id: 'fixture',
      provider_name: 'Fixture', usage: amount, byok_usage_inference: '0', requests: '1', prompt_tokens: '1',
      completion_tokens: '0', reasoning_tokens: '0', cached_tokens: '0' }] });
  };
  await collect('2026-11-02T10:00:00.000Z', reports('2026-11-01', '100'));
  const target = (await budgetRuleSettings(db)).find(row => row.metricId === 'openrouter.daily_inference_cost')!;
  assert.ok(target);
  assert.equal(await saveBudgetRule(db, target, '', '110', false), 'saved');
  await collect('2026-11-03T10:00:00.000Z', reports('2026-11-02', '5'));
  assert.deepEqual(all('SELECT amount FROM budget_observations'), [{ amount: '105' }]);

  const observedAt = '2026-11-03T10:20:00.000Z';
  const job = {connectionId:'c',generation:0,leaseToken:'race',observedAt};
  const point = { resourceId:'account',metricId:target.metricId,currency:'USD',kind:'cost',unit:'money',source:'api',
    quality:'actual',completeness:'complete',coverage:'account',value:'15',observedAt,
    periodStart:'2026-11-02T00:00:00.000Z',periodEnd:'2026-11-03T00:00:00.000Z' } as const;
  const writes = await thresholdAlertWrites(db,job,'openrouter',[point]);
  assert.ok(writes.length);
  // Simulate the final current-point write and ledger rows in the transaction, after an independent
  // correction of the older day. The cached budget must never advance from the earlier calculation.
  sqlite.exec("UPDATE connections SET lease_token='race'");
  sqlite.prepare("UPDATE metric_current SET value='15', observed_at=? WHERE metric_id=?").run(observedAt, target.metricId);
  sqlite.prepare("UPDATE cost_records SET reported_cost='15', observed_at=? WHERE charge_period_start=? AND metric_id=?")
    .run(observedAt,point.periodStart,target.metricId);
  sqlite.prepare("UPDATE openrouter_activity_receipts SET credit_amount='15', observed_at=? WHERE charge_date='2026-11-02'")
    .run(observedAt);
  sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
    charge_period_start,charge_period_end,metric_id,scope,grain,completeness,observed_at)
    VALUES ('c',json_array('openrouter/activity_absence','2026-11-01'),'openrouter/activity_absence','provider_api',
      'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint','USD',
      '2026-11-01T00:00:00.000Z','2026-11-02T00:00:00.000Z',?,'account','daily','unknown','2026-11-03T10:19:00.000Z')`)
    .run(target.metricId);
  await db.batch(writes);
  assert.deepEqual(all('SELECT amount FROM threshold_alerts'), []);
  assert.deepEqual(all('SELECT amount FROM budget_observations'), [{ amount: '105' }]);
});

test('a missing personal GitHub day on another connection withdraws active readings and cached monthly budgets', async () => {
  const {db,sqlite,collect} = await fixture('github',{username:'reader',githubUserId:'55',apiKey:'synthetic-token'});
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const metricId = 'github.daily_metered_cost';
  const cost = (amount:number) => (input:RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/user') return Response.json({login:'reader',id:55,type:'User'});
    const timePeriod = Object.fromEntries(url.searchParams);
    const usageItems = url.pathname.endsWith('/summary')
      ? [{product:'Actions',sku:'linux',unitType:'minutes',netAmount:amount}]
      : [{unitType:'ai-credits',netAmount:1}];
    return Response.json({user:'reader',timePeriod,usageItems});
  };
  await collect('2026-11-02T10:00:00.000Z',cost(12));
  const target = (await budgetRuleSettings(db)).find(row => row.metricId === metricId)!;
  assert.equal(await saveBudgetRule(db,target,'','20',false),'saved');
  await collect('2026-11-03T10:00:00.000Z',cost(5));
  const readBudget = async (at:string) => (await loadDashboardBudget(db,{now:new Date(at)})).rows[0]!.amount;
  assert.equal(await readBudget('2026-11-03T10:01:00.000Z'),'17');
  sqlite.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('peer','github','Peer','connected','2026-11-03',0)`);
  const absent = sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('peer',?,'github/personal-absence','provider_api','https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-a-user',
      (SELECT billing_account_key FROM cost_records WHERE connection_id='c' LIMIT 1),'USD',?,?,'user/55',?,'daily','account','unknown',?)`);
  const pendingReceipt = '2026-11-03T10:01:30.000Z';
  const point = {metricId,resourceId:'user/55',kind:'cost',unit:'money',currency:'USD',source:'api',quality:'actual',
    coverage:'account',completeness:'complete',observedAt:pendingReceipt,value:'50',
    periodStart:'2026-11-02T00:00:00.000Z',periodEnd:'2026-11-03T00:00:00.000Z'} as const;
  const pending = await thresholdAlertWrites(db,{connectionId:'c',generation:0,leaseToken:'pending',observedAt:pendingReceipt},'github',[point]);
  assert.ok(pending.length > 0);
  // An earlier receipt can commit after the cache was computed.
  absent.run('missing-first','2026-11-01T00:00:00.000Z','2026-11-02T00:00:00.000Z',metricId,'2026-11-02T10:02:00.000Z');
  // The peer marker arrived between computing this assessment and committing the candidate.
  sqlite.exec("SAVEPOINT candidate");
  sqlite.exec("UPDATE connections SET lease_token='pending' WHERE id='c'");
  sqlite.prepare("UPDATE metric_current SET value='50',observed_at=? WHERE connection_id='c' AND metric_id=?").run(pendingReceipt,metricId);
  for (const write of pending) await write.run();
  assert.equal(sqlite.prepare("SELECT amount FROM budget_observations WHERE metric_id=?").get(metricId)?.amount,'17');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM threshold_alerts WHERE metric_id=?").get(metricId)?.n,0);
  sqlite.exec("ROLLBACK TO candidate");
  sqlite.exec("RELEASE candidate");
  assert.equal(await readBudget('2026-11-03T10:03:00.000Z'),null);
  await collect('2026-11-03T10:04:00.000Z',cost(6));
  assert.equal(await readBudget('2026-11-03T10:05:00.000Z'),null);
  absent.run('missing-second','2026-11-02T00:00:00.000Z','2026-11-03T00:00:00.000Z',metricId,'2026-11-03T10:06:00.000Z');
  assert.equal((await budgetRuleSettings(db)).find(row => row.metricId === metricId)?.available,false);
  const query = {connectionId:'c',metricId,limit:10};
  assert.deepEqual(await queryMetrics(db,query),[]);
  assert.deepEqual(await queryMetrics(db,{...query,history:true}),[]);
  assert.ok((await queryMetrics(db,{...query,history:true,includeSupersededEvidence:true})).length);
  assert.equal((await loadRecentCostSamples(db)).results.some(row => row.metricId === metricId),false);
  const spend = await loadProviderSpend(db,'github',['c'],{now:new Date('2026-11-03T10:07:00Z')});
  assert.equal(spend.reported.some(row => row.metricId === metricId),false);
  const interval = {from:'2026-11-01T00:00:00.000Z',to:'2026-11-04T00:00:00.000Z',fromDate:'2026-11-01',toDate:'2026-11-03'};
  const chart = await loadDashboardSeries(db,{connectionId:'c',sections:[],interval,page:1});
  assert.ok(chart.series.some(row => row.metricId === 'github.daily_ai_credit_cost'));
  assert.equal(chart.series.some(row => row.metricId === metricId),false);
  // Restoring the previous day and fetching today's explicit zero rebuilds the budget at zero.
  sqlite.exec(`INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
      completeness,observed_at,period_start,period_end)
    SELECT connection_id,resource_id,metric_id,kind,'0',unit,currency,source,quality,coverage,completeness,
      '2026-11-03T10:08:00.000Z',period_start,period_end FROM observations WHERE metric_id='github.daily_metered_cost'
      AND period_start='2026-11-01T00:00:00.000Z' LIMIT 1`);
  await collect('2026-11-03T10:09:00.000Z',cost(0));
  assert.equal(await readBudget('2026-11-03T10:10:00.000Z'),'0');
});

test('dashboard budget uses the collector assessment as of its receipt and keeps zero distinct from unavailable', async () => {
  const {sqlite, db, collect, all} = await fixture('openai');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const dayOne = '2026-11-02T10:00:00.000Z', zeroAt = '2026-11-02T11:00:00.000Z';
  await collect(dayOne,openaiCost('2026-11-01','12'));
  const [target] = await budgetRuleSettings(db);
  assert.equal(await saveBudgetRule(db,target,'','1.000000000000000001',false),'saved');
  await collect(zeroAt,openaiCost('2026-11-01','0'));
  assert.deepEqual(all('SELECT amount,observed_at FROM budget_observations'),[{amount:'0',observed_at:zeroAt}]);
  const row = async (at: string) => (await loadDashboardBudget(db,{now:new Date(at)})).rows[0];
  assert.deepEqual(await row(zeroAt),{connectionId:'c',connectionLabel:'Private account',providerId:'openai',resourceId:target.resourceId,
    metricId:target.metricId,currency:'USD',threshold:'1.000000000000000001',amount:'0',difference:'1.000000000000000001',
    state:'ready',periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z',observedAt:zeroAt});
  const reading = async (at: string) => {
    const {state,amount,difference,observedAt} = await row(at);
    return [state,amount,difference,observedAt];
  };
  assert.deepEqual(await reading(dayOne),['waiting',null,null,null]);
  assert.deepEqual(await reading('2026-11-02T13:00:00.000Z'),['stale',null,null,zeroAt]);
  const next = '2026-11-03T10:00:00.000Z';
  await collect(next,openaiCostDays(['2026-11-01','0'],['2026-11-02','7.000000000000000002']));
  assert.deepEqual(await reading(next),['ready','7.000000000000000002','-6.000000000000000001',next]);
  const [{revision}] = all('SELECT revision FROM budget_rules');
  assert.equal(await saveBudgetRule(db,target,String(revision),'20',false),'saved');
  assert.deepEqual(await reading(next),['ready','7.000000000000000002','12.999999999999999998',next]);
  // The independent historical correction updates the normalized ledger, without waiting for a snapshot.
  const correction = '2026-11-03T10:05:00.000Z', refreshed = '2026-11-03T10:10:00.000Z';
  assert.equal(await queueBackfill(db,'c',{first:'2026-11-01',last:'2026-11-01'}),true);
  await collect(correction,openaiCost('2026-11-01','2'),undefined,correction,'2026-11-01');
  assert.deepEqual(await reading(correction),['ready','9.000000000000000002','10.999999999999999998',next]);
  await collect(refreshed,openaiCostDays(['2026-11-01','2'],['2026-11-02','7.000000000000000002']));
  assert.deepEqual(await reading(refreshed),['ready','9.000000000000000002','10.999999999999999998',refreshed]);
  assert.deepEqual(await reading('2026-12-01T00:00:00.000Z'),['waiting',null,null,null]);
  sqlite.exec("UPDATE connections SET status='paused'");
  assert.deepEqual(await reading(next),['paused',null,null,null]);
  sqlite.exec("UPDATE connections SET status='connected',generation=1");
  assert.deepEqual(await reading(next),['waiting',null,null,null]);
  sqlite.exec("UPDATE connections SET generation=0");
  const late = '2026-11-05T10:00:00.000Z';
  await collect(late,openaiCost('2026-11-04','100'));
  assert.deepEqual(await reading(late),['waiting',null,null,null]);
  const [{revision:updated}] = all('SELECT revision FROM budget_rules');
  assert.equal(await removeBudgetRule(db,target,String(updated)),true);
  assert.equal(await saveBudgetRule(db,target,'','20',false),'saved');
  assert.deepEqual(all('SELECT amount FROM budget_observations'),[]);
  assert.deepEqual(await reading(late),['waiting',null,null,null]);
});

test('budget assessment writes recheck the rule, lease, generation and current cost evidence inside the collector batch', async () => {
  const {sqlite,db,all,collect} = await fixture('digitalocean');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const initial = '2026-11-29T09:00:00.000Z', observedAt = '2026-11-29T10:00:00.000Z';
  await collect(initial,{month_to_date_usage:'10',generated_at:initial});
  const [target] = await budgetRuleSettings(db);
  assert.equal(await saveBudgetRule(db,target,'','5',false),'saved');
  const job = {connectionId:'c',generation:0,leaseToken:'lease',observedAt};
  const point = {resourceId:target.resourceId,metricId:target.metricId,currency:'USD',kind:'cost',unit:'money',
    source:'api',quality:'actual',completeness:'complete',coverage:'account',observedAt,providerUpdatedAt:initial,
    value:'3.000000000000000001',periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z'} as const;
  sqlite.exec("UPDATE connections SET lease_token='lease',status='connected',last_error=NULL");
  sqlite.prepare("UPDATE metric_current SET value=?,observed_at=? WHERE kind='cost'").run(point.value,observedAt);
  const writes = await thresholdAlertWrites(db,job,'digitalocean',[point]);
  const changes = [
    "UPDATE connections SET lease_token='other'", 'UPDATE connections SET generation=1', "UPDATE connections SET status='paused'",
    "UPDATE budget_rules SET revision='edited'", "UPDATE budget_rules SET measurement='daily'",
    "UPDATE metric_current SET value='3'", "UPDATE metric_current SET source='fixture'", "UPDATE metric_current SET quality='estimated'",
    "UPDATE metric_current SET coverage='resource'", "UPDATE metric_current SET currency='EUR'",
    "UPDATE metric_current SET period_end='2026-12-02'", "UPDATE metric_current SET provider_updated_at=NULL",
    "UPDATE metric_current SET observed_at='2026-11-29T11:00:00.000Z'"
  ];
  for (const change of changes) {
    sqlite.exec('SAVEPOINT state');
    sqlite.exec(change);
    // The production batch executes SQL prepared before a concurrent rules/lease change.
    for (const write of writes) await write.run();
    assert.deepEqual(all('SELECT amount FROM budget_observations'),[],change);
    sqlite.exec('ROLLBACK TO state');
    sqlite.exec('RELEASE state');
  }
  await db.batch(writes);
  assert.deepEqual(all('SELECT amount FROM budget_observations'),[{amount:point.value}]);
  for (const change of changes.slice(4)) {
    sqlite.exec('SAVEPOINT state');
    sqlite.exec(change);
    const {rows:[row]} = await loadDashboardBudget(db,{now:new Date(observedAt)});
    assert.deepEqual([row.state,row.amount,row.observedAt],['waiting',null,null],change);
    sqlite.exec('ROLLBACK TO state');
    sqlite.exec('RELEASE state');
  }
});

test('an entire previous UTC month received on day one cannot supply a current-month budget', async () => {
  const {sqlite,db,all,collect} = await fixture('openai');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  await collect('2026-11-02T10:00:00.000Z',openaiCost('2026-11-01','1'));
  const [target] = await budgetRuleSettings(db);
  assert.equal(await saveBudgetRule(db,target,'','100',false),'saved');
  const received = '2026-12-01T09:00:00.000Z';
  const closed = Array.from({length:30},(_,index): [string,string] =>
    [new Date(Date.UTC(2026,10,index + 1)).toISOString().slice(0,10),'1']);
  await collect(received,openaiCostDays(...closed));
  assert.deepEqual(all('SELECT period_start,observed_at,amount FROM budget_observations'),[
    {period_start:'2026-11-01T00:00:00.000Z',observed_at:received,amount:'30'}]);
  const {rows:[rule]} = await loadDashboardBudget(db,{now:new Date(received)});
  assert.deepEqual([rule.state,rule.amount,rule.observedAt,rule.periodStart],['waiting',null,null,'2026-12-01T00:00:00.000Z']);
});

test('a failed collection suppresses prior budget evidence and a partial collection can restore it',async () => {
  const {db,sqlite,collect} = await fixture('digitalocean');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const prior = '2026-11-29T10:00:00.000Z', receipt = '2026-11-29T10:10:01.000Z';
  const failed = '2026-11-29T10:20:00.000Z', recovered = '2026-11-29T10:30:01.000Z';
  await collect(prior,{month_to_date_usage:'1',generated_at:prior});
  const [target] = await budgetRuleSettings(db);
  assert.equal(await saveBudgetRule(db,target,'','2',false),'saved');
  const state = async (at: string) => {
    const {rows:[{state,amount,difference,observedAt}]} = await loadDashboardBudget(db,{now:new Date(at)});
    return [state,amount,difference,observedAt];
  };
  await collect(receipt,{month_to_date_usage:'1',generated_at:receipt});
  assert.deepEqual(await state(receipt),['ready','1','1',receipt]);
  await collect(failed,() => new Response(null,{status:503}));
  assert.deepEqual(await state(failed),['collection_error',null,null,receipt]);
  sqlite.exec('UPDATE connections SET last_attempt_at=NULL');
  assert.deepEqual(await state(failed),['collection_error',null,null,receipt]);
  sqlite.exec('DELETE FROM budget_observations');
  assert.deepEqual(await state(failed),['collection_error',null,null,null]);
  await collect('2026-11-29T10:30:00.000Z',{month_to_date_usage:'0',generated_at:recovered},undefined,recovered);
  // An independent endpoint can fail even though the current snapshot measured this cost.
  sqlite.exec("UPDATE connections SET status='partial',last_error='upstream_error'");
  assert.deepEqual(await state(recovered),['ready','0','2',recovered]);
});

test('dashboard budget preview picks exceeded bills within its bounded rule sample and omits synthetic sources', async () => {
  const {sqlite,db,collect} = await fixture('digitalocean');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const at = '2026-11-29T10:00:00.000Z';
  await collect('2026-11-29T09:00:00.000Z',{month_to_date_usage:'1',generated_at:'2026-11-29T09:00:00.000Z'});
  const [target] = await budgetRuleSettings(db);
  assert.equal(await saveBudgetRule(db,target,'','1',false),'saved');
  await collect(at,{month_to_date_usage:'1.000000000000000001',generated_at:at});
  const insert = sqlite.prepare("INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES (?,?,'example.cost','JPY','resource','daily','10',0,'initial')");
  for (let i = 0; i < 8; i++) insert.run('c','a' + i);
  sqlite.exec("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('a','fixture','Demo','connected','2026-01-01',0)");
  insert.run('a','a');
  const {rows,more} = await loadDashboardBudget(db,{now:new Date(at)});
  assert.equal(more,true);
  assert.equal(rows.length,8);
  assert.deepEqual(rows.map(row => row.resourceId),[target.resourceId,'a0','a1','a2','a3','a4','a5','a6']);
  assert.equal(rows[0].difference,'-0.000000000000000001');
  assert.ok(rows.every(row => row.providerId === 'digitalocean'));
});

test('daily billing replaces repeat samples and stops at a missing day, independently per currency', async () => {
  const { sqlite, db, all, collect } = await fixture('openai');
  try {
    await collect('2026-11-02T10:00:00.000Z', openaiCost('2026-11-01', '30'));
    const [target] = await budgetRuleSettings(db);
    assert.equal(await saveBudgetRule(db, target, '', '80', false), 'saved');

    await collect('2026-11-02T11:00:00.000Z', openaiCost('2026-11-01', '40'));
    await collect('2026-11-03T10:00:00.000Z', openaiCost('2026-11-02', '75', 'eur'));
    await collect('2026-11-04T10:00:00.000Z', openaiCost('2026-11-03', '100'));
    assert.deepEqual(all('SELECT * FROM threshold_alerts'), []);

    await collect('2026-12-02T10:00:00.000Z', openaiCost('2026-12-01', '40'));
    await collect('2026-12-02T11:00:00.000Z', openaiCost('2026-12-01', '45'));
    await collect('2026-12-03T10:00:00.000Z', openaiCostDays(['2026-12-01','45'],['2026-12-02','36']));
    assert.deepEqual(all('SELECT currency, amount, period_start AS periodStart FROM threshold_alerts'), [
      { currency: 'USD', amount: '81', periodStart: '2026-12-01T00:00:00.000Z' }
    ]);
  } finally { sqlite.close(); }
});

test('backdated provider snapshots cannot resolve a monthly budget alert', async () => {
  const { sqlite, db, all, collect } = await fixture('digitalocean');
  try {
    const report = (value: string, generated_at: string) => ({ month_to_date_usage: value, generated_at });
    await collect('2026-11-29T10:00:00.000Z', report('9', '2026-11-29T09:00:00.000Z'));
    const [target] = await budgetRuleSettings(db);
    assert.equal(await saveBudgetRule(db, target, '', '10', false), 'saved');
    await collect('2026-11-29T12:00:00.000Z', report('11', '2026-11-29T11:00:00.000Z'));
    await collect('2026-11-29T13:00:00.000Z', report('2', '2026-11-29T09:00:00.000Z'));
    await collect('2026-11-29T14:00:00.000Z', report('2', '2026-11-29T10:00:00.000Z'));
    assert.deepEqual(all('SELECT amount, resolved_at AS resolvedAt FROM threshold_alerts'), [{ amount: '11', resolvedAt: null }]);
  } finally { sqlite.close(); }
});

test('DigitalOcean uses the balance receipt time when the provider updates after the queued timestamp', async () => {
  const { sqlite, db, all, collect } = await fixture('digitalocean');
  try {
    const at = '2026-11-29T10:00:00.000Z';
    await collect(at, { month_to_date_usage: '9', generated_at: at });
    const [target] = await budgetRuleSettings(db);
    assert.equal(await saveBudgetRule(db, target, '', '10', true), 'saved');
    const generatedAt = '2026-11-29T11:00:01.000Z';
    const receivedAt = '2026-11-29T11:00:02.000Z';
    await collect('2026-11-29T11:00:00.000Z', { month_to_date_usage: '11', generated_at: generatedAt }, undefined, receivedAt);
    assert.deepEqual(all("SELECT value, observed_at, provider_updated_at FROM metric_current WHERE metric_id = 'digitalocean.month_to_date_usage'"),
      [{ value: '11', observed_at: receivedAt, provider_updated_at: generatedAt }]);
    assert.deepEqual(all('SELECT amount, created_at FROM threshold_alerts'), [{ amount: '11', created_at: receivedAt }]);
  } finally { sqlite.close(); }
});

test('custom quota settings, alert history and manual resolution share the outbox without consuming the test slot', async () => {
  const { sqlite, db, env, all, collect } = await fixture('resend');
  try {
    const initial = await quotaAlertSettings(db);
    assert.equal(await saveQuotaAlertSettings(db, initial.revision, '80,80', true), 'invalid');
    assert.equal(await saveQuotaAlertSettings(db, initial.revision, '80', true), 'saved');
    assert.equal(await saveQuotaAlertSettings(db, initial.revision, '100', true), 'changed');
    await saveNotificationChannel(env, 'slack', '', slack, true);
    const [{ revision }] = all("SELECT revision FROM notification_channels WHERE kind = 'slack'");
    const reset = '2026-11-30T00:00:00.000Z';
    const observedAt = '2026-11-29T11:00:00.000Z';
    await collect(observedAt, resend(82, reset));
    const [event] = await alerts(db);
    const [history] = await loadAlertHistory(db);
    assert.equal(history.critical, false);
    assert.equal(history.reading?.threshold, '80');
    assert.deepEqual(history.deliveries.map(({ channel, state }) => [channel, state]), [['slack', 'pending']]);
    assert.equal(event.kind, 'quota_threshold');
    assert.deepEqual(event.details, {
      providerId: 'resend', metricId: 'resend.daily_emails', resourceId: 'account', currency: null,
      unit: 'emails', amount: '82', limit: '100', threshold: '80', periodStart: null, periodEnd: reset
    });
    assert.equal(await queueNotificationTest(db, 'slack', String(revision), Date.parse(observedAt)), 'queued');
    assert.equal(all('SELECT * FROM notification_outbox').length, 2);
    await resolveAlert(db, event.id, '2026-11-29T11:10:00.000Z');
    await collect('2026-11-29T12:00:00.000Z', resend(94, reset));
    assert.equal((await alerts(db)).length, 1);
    assert.deepEqual((await loadAlertHistory(db))[0].deliveries, []);
    assert.equal((await alerts(db))[0].resolvedAt, '2026-11-29T11:10:00.000Z');
    assert.deepEqual(all('SELECT alert_id, threshold_alert_id FROM notification_outbox'), [{ alert_id: null, threshold_alert_id: null }]);
  } finally { sqlite.close(); }
});

test('stable balances are stored once per UTC day while current freshness and counters advance', async () => {
  const { sqlite, collect, all } = await fixture('openrouter');
  const total = { data: { total_credits: '100', total_usage: '25' } };
  try {
    await collect('2026-11-29T10:00:00.000Z', total);
    await collect('2026-11-29T11:00:00.000Z', total);
    assert.deepEqual(all(`
      SELECT kind, COUNT(*) AS samples FROM observations GROUP BY kind ORDER BY kind
    `), [{ kind: 'balance', samples: 1 }, { kind: 'counter', samples: 4 }]);
    assert.deepEqual(all("SELECT observed_at FROM metric_current WHERE kind = 'balance'"),
      [{ observed_at: '2026-11-29T11:00:00.000Z' }]);

    await collect('2026-11-30T00:00:00.000Z', total);
    assert.deepEqual(all("SELECT observed_at FROM observations WHERE kind = 'balance' ORDER BY observed_at"), [
      { observed_at: '2026-11-29T10:00:00.000Z' }, { observed_at: '2026-11-30T00:00:00.000Z' }
    ]);
  } finally { sqlite.close(); }
});

test('late snapshots remain in history and restore the latest compacted reading when needed', async () => {
  const { sqlite, collect, all } = await fixture('openrouter');
  const total = (value: string) => ({ data: { total_credits: '100', total_usage: value } });
  try {
    await collect('2026-11-29T10:00:00.000Z', total('25'));
    await collect('2026-11-29T12:00:00.000Z', total('25'));
    assert.deepEqual(all("SELECT value FROM observations WHERE kind = 'balance'"), [{ value: '75' }]);
    await collect('2026-11-29T11:00:00.000Z', total('50'));

    assert.deepEqual(all("SELECT observed_at, value FROM observations WHERE kind = 'balance' ORDER BY observed_at"), [
      { observed_at: '2026-11-29T10:00:00.000Z', value: '75' },
      { observed_at: '2026-11-29T11:00:00.000Z', value: '50' },
      { observed_at: '2026-11-29T12:00:00.000Z', value: '75' }
    ]);
    assert.deepEqual(all("SELECT observed_at, value FROM metric_current WHERE kind = 'balance'"),
      [{ observed_at: '2026-11-29T12:00:00.000Z', value: '75' }]);
    assert.deepEqual(all('SELECT last_collected_at FROM connections'),
      [{ last_collected_at: '2026-11-29T12:00:00.000Z' }]);
    await collect('2026-11-29T10:30:00.000Z', total('25'));
    assert.deepEqual(all("SELECT value FROM observations WHERE kind = 'balance' AND observed_at = '2026-11-29T10:30:00.000Z'"),
      [{ value: '75' }]);
  } finally { sqlite.close(); }
});

test('exact closed-period reports compact until the provider watermark or reporting window changes', async () => {
  const { sqlite, db, collect, all } = await fixture('anthropic');
  const report = (day: string, updatedAt: string) => {
    const starting_at = day + 'T00:00:00.000Z';
    const ending_at = new Date(Date.parse(starting_at) + 86_400_000).toISOString();
    return {
      has_more: false, next_page: null, data_refreshed_at: updatedAt,
      data: [{ starting_at, ending_at, group: {}, cost: { currency: 'USD', amount: '100', requests: '7' } }]
    };
  };
  try {
    await collect('2026-11-02T10:00:00.000Z', report('2026-11-01', '2026-11-02T08:00:00.000Z'));
    await collect('2026-11-02T11:00:00.000Z', report('2026-11-01', '2026-11-02T08:00:00.000Z'));
    const samples = () => all('SELECT kind, COUNT(*) AS samples FROM observations GROUP BY kind ORDER BY kind');
    assert.deepEqual(samples(), [{ kind: 'cost', samples: 1 }, { kind: 'period_total', samples: 1 }]);

    await collect('2026-11-02T12:00:00.000Z', report('2026-11-01', '2026-11-02T09:00:00.000Z'));
    await collect('2026-11-03T10:00:00.000Z', report('2026-11-02', '2026-11-03T08:00:00.000Z'));
    await collect('2026-11-04T10:00:00.000Z', report('2026-11-03', '2026-11-04T08:00:00.000Z'));
    await collect('2026-11-04T11:00:00.000Z', report('2026-11-03', '2026-11-04T08:00:00.000Z'));
    assert.deepEqual(samples(), [{ kind: 'cost', samples: 4 }, { kind: 'period_total', samples: 4 }]);
    const { loadCurrentForecasts } = await import('../src/lib/server/forecasts.ts');
    const forecasts = await loadCurrentForecasts(db, { now: new Date('2026-11-04T12:00:00.000Z') });
    assert.deepEqual(forecasts.rows[0]?.forecast, { amount: '30', currency: 'USD' });
  } finally { sqlite.close(); }
});

test('Anthropic queue persistence keeps the requested UTC day and the later cost report receipt', async t => {
  const queuedAt = '2026-11-30T23:59:59.000Z';
  const snapshotReceipt = '2026-12-01T00:00:01.000Z';
  const snapshotComplete = '2026-12-01T00:00:02.000Z';
  const historyReceipt = '2026-12-01T00:00:03.000Z';
  const snapshotWatermark = '2026-12-01T00:00:00.500Z';
  const historyWatermark = '2026-12-01T00:00:02.500Z';
  t.mock.method(Date,'now',()=>Date.parse(queuedAt));
  const {sqlite,db,env,collect,queued,all} = await fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  function response(start: string, end: string, watermark: string, queryStart: string): typeof fetch {
    return async input => {
      const url = new URL(String(input));
      assert.equal(url.searchParams.get('ending_at'),end);
      assert.equal(url.searchParams.get('starting_at'),queryStart);
      const cost = url.pathname.endsWith('/cost');
      return Response.json({has_more:false,next_page:null,data_refreshed_at:cost ? watermark : null,data:cost ? [{
        starting_at:start,ending_at:end,group:{},cost:{amount:'125',currency:'USD'}
      }] : []});
    };
  }
  const snapshot = response('2026-11-29T00:00:00.000Z','2026-11-30T00:00:00.000Z',snapshotWatermark,'2026-10-30T00:00:00.000Z');
  let receipts = 0;
  await collect(queuedAt,snapshot,undefined,()=>++receipts <= 2 ? snapshotReceipt : snapshotComplete);
  assert.equal(receipts,3);

  assert.equal(await queueBackfill(db,'c',{first:'2026-11-28',last:'2026-11-28'}),true);
  assert.equal(await enqueueConnection(env,'c'),'queued');
  const fetcher = globalThis.fetch;
  globalThis.fetch = response('2026-11-28T00:00:00.000Z','2026-11-29T00:00:00.000Z',historyWatermark,'2026-11-28T00:00:00.000Z');
  try { await runCollection(env,queued[0],()=>historyReceipt); }
  finally { globalThis.fetch = fetcher; }

  assert.equal((await getBackfill(db,'c'))?.status,'completed');
  assert.deepEqual(all('SELECT charge_period_start,observed_at,source_revision FROM cost_records ORDER BY charge_period_start'),[
    {charge_period_start:'2026-11-28T00:00:00.000Z',observed_at:historyReceipt,source_revision:historyWatermark},
    {charge_period_start:'2026-11-29T00:00:00.000Z',observed_at:snapshotReceipt,source_revision:snapshotWatermark}
  ]);
  assert.deepEqual(all("SELECT period_start,observed_at FROM metric_current WHERE metric_id='anthropic.daily_cost'"),[
    {period_start:'2026-11-29T00:00:00.000Z',observed_at:snapshotReceipt}
  ]);
  assert.deepEqual(all('SELECT last_collected_at FROM connections'),[{last_collected_at:snapshotComplete}]);
});

test('a live eligible Cost Analytics report opens only one durable daily incident via the scheduler', async t => {
  const now = '2026-12-02T15:00:00.000Z';
  const end = '2026-12-02T00:00:00.000Z';
  const start = '2026-12-01T00:00:00.000Z';
  t.mock.method(Date,'now',() => Date.parse(now));
  const {sqlite,env,collect,all} = await fixture('anthropic');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const ledger = sqlite.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,source_type,mapping_version,
    source_ref,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('c',?,?,'provider_api','anthropic/1',?,'USD',?,?,'2','anthropic.daily_cost','daily','account','complete',?)`);
  for (let day = 23; day < 30; day++) {
    const previous = '2026-11-' + day + 'T00:00:00.000Z';
    const close = '2026-11-' + (day + 1) + 'T00:00:00.000Z';
    ledger.run(previous,close,anthropicAnalyticsCostRef,previous,close,close);
  }
  await collect(now,async (input: string) => {
    const cost = new URL(input).pathname.endsWith('/cost');
    return Response.json({has_more:false,next_page:null,data_refreshed_at:cost ? end : null,data:cost ? [{
      starting_at:start,ending_at:end,group:{},cost:{amount:'1200',currency:'USD'}
    }] : []});
  });
  assert.deepEqual(all('SELECT pending_day FROM cost_anomaly_progress'),[{pending_day:'2026-12-01'}]);
  await runScheduler(env);
  await runScheduler(env);
  assert.deepEqual(all("SELECT opened_day,opening_assessment ->> '$.kind' AS kind FROM cost_anomaly_incidents"),[
    {opened_day:'2026-12-01',kind:'spike'}
  ]);
  assert.deepEqual(all('SELECT pending_day,last_assessed_day FROM cost_anomaly_progress'),[
    {pending_day:null,last_assessed_day:'2026-12-01'}
  ]);
});

test('a successful empty OCI collection clears the earlier live anomaly marker', async t => {
  let now = '2026-12-02T12:00:00.000Z';
  t.mock.method(Date,'now',() => Date.parse(now));
  const {privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
  const {sqlite,collect,all} = await fixture('oci',{
    tenancyOcid:'ocid1.tenancy.oc1..' + 'a'.repeat(60),
    userOcid:'ocid1.user.oc1..' + 'b'.repeat(60),region:'ap-tokyo-1',
    fingerprint:Array(16).fill('ab').join(':'),privateKey:privateKey.export({type:'pkcs8',format:'pem'}).toString()
  });
  using close = {[Symbol.dispose]:()=>sqlite.close()};
  sqlite.exec("UPDATE cost_anomaly_notification_settings SET oci_connection_id='c'");
  const groupBy = ['service','resourceId','currency'];
  await collect(now,{groupBy,items:[{
    timeUsageStarted:'2026-11-29T00:00:00.000Z',timeUsageEnded:'2026-11-30T00:00:00.000Z',
    service:'Compute',resourceId:'fixture',currency:'USD',computedAmount:20
  }]});
  assert.deepEqual(all('SELECT pending_day,pending_reported_cost FROM cost_anomaly_progress'),[
    {pending_day:'2026-11-29',pending_reported_cost:'20'}
  ]);
  now = '2026-12-02T13:00:00.000Z';
  await collect(now,{groupBy,items:[]});
  assert.deepEqual(all('SELECT pending_day,last_assessed_day FROM cost_anomaly_progress'),[
    {pending_day:null,last_assessed_day:null}
  ]);
  assert.deepEqual(all('SELECT reported_cost FROM cost_records'),[{reported_cost:'20'}]);
});

test('an empty OCI currency fallback supersedes the live marker in both collection modes', async t => {
  let now = '2026-12-02T12:00:00.000Z';
  t.mock.method(Date,'now',() => Date.parse(now));
  const {privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
  const credentials = {
    tenancyOcid:'ocid1.tenancy.oc1..' + 'a'.repeat(60),
    userOcid:'ocid1.user.oc1..' + 'b'.repeat(60),region:'ap-tokyo-1',
    fingerprint:Array(16).fill('ab').join(':'),privateKey:privateKey.export({type:'pkcs8',format:'pem'}).toString()
  };
  const day = '2026-11-29';
  const groupBy = ['service','resourceId','currency'];
  for (const mode of ['snapshot','history'] as const) {
    const {sqlite,db,collect,all} = await fixture('oci',credentials);
    using close = {[Symbol.dispose]:()=>sqlite.close()};
    sqlite.exec("UPDATE cost_anomaly_notification_settings SET oci_connection_id='c'");
    now = '2026-12-02T12:00:00.000Z';
    await collect(now,{groupBy,items:[{
      timeUsageStarted:day+'T00:00:00.000Z',timeUsageEnded:'2026-11-30T00:00:00.000Z',
      service:'Compute',resourceId:'fixture',currency:'USD',computedAmount:20
    }]});
    assert.deepEqual(all('SELECT pending_day FROM cost_anomaly_progress'),[{pending_day:day}]);
    if (mode === 'history') assert.equal(await queueBackfill(db,'c',{first:day,last:day}),true);
    now = '2026-12-02T13:00:00.000Z';
    let pages = 0;
    let fallbacks = 0;
    await collect(now,(_input: RequestInfo | URL,init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.groupBy.length === 1) {
        assert.deepEqual(body.groupBy,['currency']);
        fallbacks++;
        return Response.json({groupBy:['currency'],items:[]});
      }
      assert.deepEqual(body.groupBy,groupBy);
      return Response.json({groupBy,items:[]},{headers:{'opc-next-page':'detail-' + ++pages}});
    },undefined,now,mode === 'history' ? day : undefined);
    assert.equal(pages,8);
    assert.equal(fallbacks,1);
    assert.deepEqual(all('SELECT pending_day,last_assessed_day FROM cost_anomaly_progress'),[
      {pending_day:null,last_assessed_day:null}
    ],mode);
  }
});

test('active cost readings retain distinct observation timestamps for project attribution', async () => {
  const { sqlite, collect, all } = await fixture('digitalocean');
  const payload = { account_balance: '50', month_to_date_usage: '8', generated_at: '2026-11-29T09:00:00.000Z' };
  try {
    await collect('2026-11-29T10:00:00.000Z', payload);
    await collect('2026-11-29T11:00:00.000Z', payload);
    assert.deepEqual(all('SELECT kind, COUNT(*) AS samples FROM observations GROUP BY kind ORDER BY kind'),
      [{ kind: 'balance', samples: 1 }, { kind: 'cost', samples: 2 }]);
  } finally { sqlite.close(); }
});

test('compacted quota readings still evaluate thresholds and retain reported reset boundaries', async () => {
  const { sqlite, db, collect, all } = await fixture('resend');
  const reset = '2026-11-29T12:00:00.000Z';
  try {
    await collect('2026-11-29T10:00:00.000Z', resend(25, reset));
    assert.equal(await saveQuotaAlertSettings(db, 'initial', '20', false), 'saved');
    await collect('2026-11-29T11:00:00.000Z', resend(25, reset));
    assert.deepEqual(all('SELECT threshold, created_at AS createdAt FROM threshold_alerts'),
      [{ threshold: '20', createdAt: '2026-11-29T11:00:00.000Z' }]);
    await collect('2026-11-29T12:00:00.000Z', resend(25, reset));
    assert.deepEqual(all("SELECT last_error FROM connections"),[{last_error:'invalid_response'}]);
    assert.deepEqual(all("SELECT observed_at, reset_at FROM metric_current WHERE metric_id='resend.daily_emails'"),
      [{observed_at:'2026-11-29T11:00:00.000Z',reset_at:reset}]);
    await collect('2026-11-29T13:00:00.000Z', resend(25, '2026-11-30T12:00:00.000Z'));
    assert.deepEqual(all(`
      SELECT observed_at AS observedAt, COUNT(*) AS samples
      FROM observations WHERE metric_id IN ('resend.daily_emails', 'resend.daily_limit')
      GROUP BY observed_at ORDER BY observed_at
    `), [
      { observedAt: '2026-11-29T10:00:00.000Z', samples: 2 },
      { observedAt: '2026-11-29T13:00:00.000Z', samples: 2 }
    ]);
  } finally { sqlite.close(); }
});

const awsCredentials = {accessKeyId:'AKIA' + 'A'.repeat(16),secretAccessKey:'s'.repeat(40)};
const awsPlan = {accountId:'111122223333', accountPlanType:'FREE', accountPlanStatus:'ACTIVE',
  accountPlanExpirationDate:'2026-12-10T00:00:00Z',accountPlanRemainingCredits:{unit:'USD',amount:15}};
function awsFetch(usage: (token?:string) => Record<string,unknown>): typeof fetch {
  return async (_input,init) => {
    const target = new Headers(init?.headers).get('x-amz-target');
    const output = target === 'AWSFreeTierService.GetAccountPlanState' ? awsPlan : usage(JSON.parse(String(init?.body)).nextToken);
    return new Response(JSON.stringify(output),{headers:{'content-type':'application/x-amz-json-1.0'}});
  };
}

test('delayed AWS snapshot dates the live month, expiration and inventory from dispatch', async t => {
  const dispatch = '2026-12-01T00:00:01.000Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse(dispatch)});
  const {sqlite,all,collect} = await fixture('aws',awsCredentials);
  try {
    await collect('2026-11-30T23:59:59.000Z',awsFetch(() => ({freeTierUsages:[
      {service:'EC2',unit:'Hrs',actualUsageAmount:2,limit:5}
    ]})));
    assert.deepEqual(all("SELECT observed_at,period_start,period_end FROM metric_current WHERE metric_id='aws.free_tier_used'"),[
      {observed_at:dispatch,period_start:'2026-12-01T00:00:00.000Z',period_end:'2027-01-01T00:00:00.000Z'}
    ]);
    assert.deepEqual(all("SELECT value FROM metric_current WHERE metric_id='aws.plan_seconds_remaining'"),[{value:'777599'}]);
    assert.deepEqual(all('SELECT seen_at FROM collection_resources'),[{seen_at:dispatch}]);
    assert.deepEqual(all('SELECT last_collected_at,resource_inventory_at FROM connections'),[
      {last_collected_at:dispatch,resource_inventory_at:dispatch}
    ]);
  } finally { sqlite.close(); }
});

test('AWS aborts a read straddling the UTC month before publishing either page or cleaning prior data', async t => {
  const before = '2026-11-30T23:59:58.000Z';
  t.mock.timers.enable({apis:['Date'],now:Date.parse(before)});
  const {sqlite,all,collect} = await fixture('aws',awsCredentials);
  try {
    const offer = {service:'EC2',unit:'Hrs',actualUsageAmount:1};
    await collect(before,awsFetch(() => ({freeTierUsages:[offer]})));
    t.mock.timers.tick(1000);
    await collect('2026-11-30T23:59:59.000Z',awsFetch(token => {
      if (!token) return {freeTierUsages:[{...offer,service:'Page One'}],nextToken:'second'};
      t.mock.timers.tick(2000);
      return {freeTierUsages:[{...offer,service:'Page Two'}]};
    }));
    assert.deepEqual(all('SELECT seen_at FROM collection_resources'),[{seen_at:before}]);
    assert.deepEqual(all('SELECT DISTINCT observed_at FROM observations'),[{observed_at:before}]);
    assert.deepEqual(all('SELECT status,last_collected_at FROM connections'),[{status:'partial',last_collected_at:before}]);
    assert.ok(Number(all('SELECT retry_not_before AS retry FROM connections')[0]!.retry) > Date.now());
  } finally { sqlite.close(); }
});

for (const measured of [false,true]) {
  test('AWS saves a multi-megabyte ' + (measured ? 'metric and inventory' : 'inventory-only') + ' report inside D1 binding limits',async t => {
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-01T00:00:00Z')});
    const {sqlite,all,collect} = await fixture('aws',awsCredentials);
    try {
      sqlite.limits.length = 2_000_000;
      // Eight offers fit a 256 KiB wire page. Percent-encoding their identity expands each code point to 12 bytes.
      const component = '🌐'.repeat(1024);
      await collect(new Date().toISOString(),awsFetch(token => {
        const page = Number(token ?? '0');
        const offers = Array.from({length:8},(_,index) => ({
          service:component,unit:component,region:component,freeTierType:component,operation:component,
          description:component,usageType:String(page * 8 + index) + component.slice(8),
          ...(measured ? {actualUsageAmount:1} : {})
        }));
        return {freeTierUsages:offers,...(page < 2 ? {nextToken:String(page + 1)} : {})};
      }));
      assert.deepEqual(all('SELECT status,last_error FROM connections'),[{status:'connected',last_error:null}]);
      assert.deepEqual(all('SELECT COUNT(*) AS n FROM collection_resources'),[{n:24}]);
      assert.deepEqual(all("SELECT COUNT(*) AS n FROM metric_current WHERE metric_id='aws.free_tier_used'"),[{n:measured ? 24 : 0}]);
      assert.deepEqual(all("SELECT value FROM metric_current WHERE metric_id='aws.free_plan_credits'"),[{value:'15'}]);
    } finally { sqlite.close(); }
  });
}

test('Venice clears a retired current DIEM quota only after the balance source confirms absence', async () => {
  const {collect,all,sqlite} = await fixture('venice');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  async function snapshot(received: string, balance: number | null | Response) {
    await collect(received,(input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/balance')) {
        if (balance instanceof Response) return balance;
        return Response.json({canConsume:true,consumptionCurrency:balance === null ? 'USD' : 'DIEM',
          balances:{usd:0,diem:balance,bundledCredits:null,earnedCredits:null},diemEpochAllocation:balance === null ? 0 : 10});
      }
      if (url.pathname.endsWith('/usage-history')) return Response.json({data:[],nextCursor:null});
      const date = url.searchParams.get('startDate');
      return Response.json({lookback:date+':'+date,byDate:[],byModel:[],byKey:[]});
    });
  }
  const current = 'SELECT metric_key,used,quota_limit FROM quota_windows';
  await snapshot('2026-11-30T10:15:00.000Z',8);
  assert.deepEqual(all(current),[{metric_key:'venice.diem_balance',used:'2',quota_limit:'10'}]);
  await snapshot('2026-11-30T10:25:00.000Z',new Response(null,{status:503}));
  assert.deepEqual(all(current),[{metric_key:'venice.diem_balance',used:'2',quota_limit:'10'}]);
  await snapshot('2026-11-30T10:35:00.000Z',null);
  assert.deepEqual(all(current),[]);
  assert.deepEqual(all("SELECT value FROM observations WHERE metric_id = 'venice.diem_balance'"),[{value:'8'}]);
});

test('Cloudflare dated billing history reconciles a saved budget, hysteresis and pending deliveries', async () => {
  const accountId = 'a'.repeat(32);
  const {all,collect,sqlite} = await fixture('cloudflare',{apiKey:'fixture',accountId});
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const metric = 'cloudflare.daily_billed_usage_cost';
  const anchor = '2026-12-01T00:00:00.000Z';
  sqlite.prepare("INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('c','account',?,'USD','account','daily','100',1,'initial')").run(metric);
  sqlite.exec("INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','r','fixture',1)");
  async function revise(date:string,at:string,amount:string|null) {
    const start = date + 'T00:00:00.000Z';
    const end = new Date(Date.parse(start) + 86_400_000).toISOString();
    sqlite.prepare("INSERT OR REPLACE INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('c',?,?,'pending')")
      .run(date,date);
    const billingReads:string[] = [];
    await collect(at,(input:RequestInfo | URL,init?:RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/graphql')) {
        return Response.json({data:{viewer:{accounts:[{accountTag:accountId,workers:[],d1:[],r2:[],kv:[],bandwidth:[]}]}}});
      }
      if (url.pathname.endsWith('/billable-usage/info')) {
        billingReads.push('info');
        return cloudflareBillableUsageInfo(url,init,accountId,anchor);
      }
      assert.ok(url.pathname.endsWith('/billable-usage'));
      assert.equal(url.searchParams.get('to'),end.slice(0,10));
      billingReads.push('usage');
      const result = amount === null ? [] : [{BillingAccountId:accountId,BillingCurrency:'USD',BillingPeriodStart:anchor,
        ChargeCategory:'Usage',SubscriptionId:cloudflareFixtureSubscription,ChargePeriodStart:start,ChargePeriodEnd:end,BilledCost:amount,ServiceName:'Workers'}];
      return Response.json({success:true,errors:[],result});
    },undefined,at,date);
    assert.deepEqual(billingReads,['info','usage']);
  }
  const history = () => all("SELECT amount,resolved_at FROM threshold_alerts WHERE kind='budget_threshold'");
  const cache = () => all('SELECT amount,point_value,point_period_end FROM budget_observations');
  const pending = () => all("SELECT id FROM notification_outbox WHERE state='pending' AND threshold_alert_id IS NOT NULL").length;
  const december1 = '2026-12-01', december2 = '2026-12-02', through = '2026-12-03T00:00:00.000Z';
  await revise(december1,'2026-12-02T09:00:00.000Z','60.000000000000000001');
  assert.deepEqual(history(),[]);
  assert.deepEqual(cache(),[{amount:'60.000000000000000001',point_value:'60.000000000000000001',point_period_end:december2+'T00:00:00.000Z'}]);
  await revise(december2,'2026-12-03T09:00:00.000Z','39.999999999999999999');
  assert.deepEqual(history(),[{amount:'100',resolved_at:null}]);
  assert.match(String(all('SELECT id FROM threshold_alerts')[0]?.id),/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(pending(),1);
  await revise(december1,'2026-12-03T10:00:00.000Z','58');
  assert.deepEqual(history(),[{amount:'97.999999999999999999',resolved_at:null}]);
  assert.deepEqual(cache(),[{amount:'97.999999999999999999',point_value:'39.999999999999999999',point_period_end:through}]);
  await revise(december1,'2026-12-03T11:00:00.000Z',null);
  assert.equal(pending(),0);
  assert.deepEqual(cache(),[]);
  assert.deepEqual(history(),[{amount:'97.999999999999999999',resolved_at:null}]);
  const recovery = '2026-12-03T12:00:00.000Z';
  await revise(december1,recovery,'55.000000000000000001');
  assert.deepEqual(history(),[{amount:'95',resolved_at:recovery}]);
  await revise(december1,'2026-12-03T13:00:00.000Z','80');
  assert.deepEqual(history(),[{amount:'95',resolved_at:recovery}]);
  assert.equal(pending(),0);
  assert.deepEqual(all('SELECT cloudflare_daily_billing_enabled FROM cost_anomaly_notification_settings'),[{cloudflare_daily_billing_enabled:0}]);
});

test('Cloudflare automatic billing reconciles product and account rules from one opted-in dated attempt', async t => {
  const observedAt = '2026-12-02T10:00:00.000Z';
  t.mock.method(Date,'now',()=>Date.parse(observedAt));
  const accountId = 'b'.repeat(32);
  const {all,collect,sqlite} = await fixture('cloudflare',{apiKey:'fixture',accountId});
  using close = {[Symbol.dispose]:() => sqlite.close()};
  sqlite.exec(`UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='c',cloudflare_daily_billing_enabled=1;
    INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES
      ('c','account','cloudflare.daily_billed_usage_cost','USD','account','daily','7',1,'a'),
      ('c','account','cloudflare.daily_workers_billed_usage_cost','USD','account','daily','4',0,'b');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','r','fixture',1)`);
  const anchor = '2026-12-01T00:00:00.000Z';
  const datedBillingReads:string[] = [];
  await collect(observedAt,(input:RequestInfo | URL,init?:RequestInit) => {
    const url = new URL(String(input));
    const {pathname,searchParams} = url;
    if (pathname.endsWith('/graphql')) {
      return Response.json({data:{viewer:{accounts:[{accountTag:accountId,workers:[],d1:[],r2:[],kv:[],bandwidth:[]}]}}});
    }
    if (pathname.endsWith('/d1/database')) return Response.json(d1List(1,0,[]));
    if (pathname.endsWith('/r2/metrics')) return Response.json({success:true,errors:[],result:{}});
    if (pathname.endsWith('/billable-usage/info')) {
      datedBillingReads.push('info');
      return cloudflareBillableUsageInfo(url,init,accountId,anchor);
    }
    assert.ok(pathname.endsWith('/billable-usage'));
    if (!searchParams.has('from')) return Response.json({success:true,errors:[],result:[]});
    datedBillingReads.push('usage');
    const common = {BillingAccountId:accountId,BillingCurrency:'USD',BillingPeriodStart:anchor,
      ChargeCategory:'Usage',SubscriptionId:cloudflareFixtureSubscription,ChargePeriodStart:anchor,ChargePeriodEnd:'2026-12-02T00:00:00.000Z'};
    return Response.json({success:true,errors:[],result:[
      {...common,ServiceName:'Workers',BilledCost:'4'}, {...common,ServiceName:'D1',BilledCost:'3'}
    ]});
  });
  assert.deepEqual(datedBillingReads,['info','usage']);
  assert.deepEqual(all('SELECT state FROM cloudflare_daily_billing_run'),[{state:'recorded'}]);
  assert.deepEqual(all("SELECT metric_id,amount FROM threshold_alerts WHERE kind='budget_threshold' ORDER BY metric_id"),[
    {metric_id:'cloudflare.daily_billed_usage_cost',amount:'7'},{metric_id:'cloudflare.daily_workers_billed_usage_cost',amount:'4'}
  ]);
  assert.deepEqual(all('SELECT a.metric_id FROM notification_outbox o JOIN threshold_alerts a ON a.id=o.threshold_alert_id'),[
    {metric_id:'cloudflare.daily_billed_usage_cost'}
  ]);
});

test('Cloudflare rechecks the rule, lease, winning receipt, and each currency proof after pre-reading the month', async () => {
  const {all,db,sqlite} = await fixture('cloudflare');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const metric = 'cloudflare.daily_billed_usage_cost';
  const anchor = '2026-12-01T00:00:00.000Z', firstDate = '2026-12-01', secondDate = '2026-12-02';
  const original = '2026-12-02T09:00:00.000Z', now = '2026-12-03T09:00:00.000Z';
  const job = {connectionId:'c',generation:0,leaseToken:'fixture',historyDate:secondDate};
  const receipt = {date:secondDate,observedAt:now,account:'payer',zoneCharges:null,charges:JSON.stringify([
    ['USD',metric,'4',anchor,false],['EUR',metric,'8',anchor,false]
  ])};
  sqlite.exec(`UPDATE connections SET lease_token='fixture';
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('peer','cloudflare','P','connected','fixture',0);
    INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('c','2026-12-02','2026-12-02','pending');
    INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES
      ('c','account','cloudflare.daily_billed_usage_cost','USD','account','daily','7',1,'usd-rule'),
      ('c','account','cloudflare.daily_billed_usage_cost','EUR','account','daily','10',1,'eur-rule')`);
  const insert = sqlite.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,'payer',?)`);
  const firstCharges = JSON.stringify([['USD',metric,'3',anchor,false],['EUR',metric,'2',anchor,false]]);
  insert.run('c',firstDate,original,firstCharges);
  const plan = await cloudflareBudgetAlertWrites(db,job,receipt);
  const writes = [...preparedCloudflareBillingReceiptWrites(db,job,receipt),...plan];
  // A finished history job or a released lease cannot create any events.
  sqlite.exec("UPDATE connection_backfills SET status='completed'");
  await db.batch(writes);
  sqlite.exec("UPDATE connection_backfills SET status='pending'; UPDATE connections SET lease_token='replacement'");
  await db.batch(writes);
  assert.deepEqual(all('SELECT amount FROM threshold_alerts'),[]);
  sqlite.exec("UPDATE connections SET lease_token='fixture'");
  // Even at a tied instant the previously accepted financial payload wins.
  insert.run('c',secondDate,now,'[]');
  await db.batch(writes);
  assert.deepEqual(all('SELECT amount FROM budget_observations'),[]);
  sqlite.prepare('DELETE FROM cloudflare_daily_billing_receipts WHERE connection_id=? AND charge_date=?').run('c',secondDate);
  // A concurrent change invalidates just its currency, across all days and every proposed rule.
  insert.run('peer',firstDate,now,JSON.stringify([['USD',metric,'0',anchor,false],['EUR',metric,'2',anchor,false]]));
  sqlite.exec("UPDATE budget_rules SET revision='changed' WHERE currency='EUR'");
  await db.batch(writes);
  assert.deepEqual(all('SELECT amount FROM threshold_alerts'),[]);
  assert.deepEqual(all('SELECT amount FROM budget_observations'),[]);
  sqlite.exec("UPDATE budget_rules SET revision='eur-rule' WHERE currency='EUR'");
  await db.batch(writes);
  assert.deepEqual(all('SELECT currency,amount FROM threshold_alerts'),[{currency:'EUR',amount:'10'}]);
  assert.deepEqual(all('SELECT currency,amount FROM budget_observations'),[{currency:'EUR',amount:'10'}]);
  // A late replay of an older month does not plan a current-month event.
  assert.deepEqual(await cloudflareBudgetAlertWrites(db,{...job,historyDate:'2026-11-30'},{...receipt,date:'2026-11-30'}),[]);
});

test('Cloudflare preserves a queued alert when a peer restores an earlier day during a later-day correction', async () => {
  const {all,db,sqlite} = await fixture('cloudflare');
  using close = {[Symbol.dispose]:() => sqlite.close()};
  const metric = 'cloudflare.daily_billed_usage_cost';
  const anchor = '2026-12-01T00:00:00.000Z', firstDate = '2026-12-01', secondDate = '2026-12-02';
  sqlite.exec(`UPDATE connections SET lease_token='fixture';
    INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('peer','cloudflare','P','connected','fixture',0);
    INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('c','2026-12-02','2026-12-02','pending');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','fixture',1);
    INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('c','account','cloudflare.daily_billed_usage_cost','USD','account','daily','10',1,'rule')`);
  const charge = (amount:string) => JSON.stringify([['USD',metric,amount,anchor,false]]);
  const put = sqlite.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
    (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,'payer',?)`);
  put.run('c',firstDate,'2026-12-02T09:00:00.000Z',charge('7'));
  const job = {connectionId:'c',generation:0,leaseToken:'fixture',historyDate:secondDate};
  const plan = async (observedAt:string,amount:string) => {
    const receipt = {account:'payer',date:secondDate,observedAt,charges:charge(amount),zoneCharges:null};
    return [...preparedCloudflareBillingReceiptWrites(db,job,receipt),...await cloudflareBudgetAlertWrites(db,job,receipt)];
  };
  await db.batch(await plan('2026-12-03T09:00:00.000Z','5'));
  const pending = () => all("SELECT state FROM notification_outbox WHERE threshold_alert_id IS NOT NULL");
  assert.deepEqual(pending(),[{state:'pending'}]);

  put.run('peer',firstDate,'2026-12-03T10:00:00.000Z',charge('0'));
  const correction = await plan('2026-12-03T11:00:00.000Z','6');
  put.run('peer',firstDate,'2026-12-03T11:01:00.000Z',charge('7'));
  await db.batch(correction);
  assert.deepEqual(pending(),[{state:'pending'}]);
  assert.deepEqual(all('SELECT amount FROM budget_observations'),[{amount:'12'}]);
  const current = await loadDashboardBudget(db,{now:new Date('2026-12-03T11:02:00.000Z')});
  assert.equal(current.rows[0]?.amount,'13');
});
