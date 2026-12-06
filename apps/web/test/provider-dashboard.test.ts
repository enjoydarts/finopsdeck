import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { measurementWindow } from '../src/lib/server/measurement-window.ts';
import { providerDashboardDates, loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';

const interval = { from:'2026-11-10T15:00:00.000Z',to:'2026-11-13T15:00:00.000Z',fromDate:'2026-11-11',toDate:'2026-11-13' };
const metric = 'cloudflare.daily_r2_billed_usage_cost';
const sections = [{id:'billing',label:'billing',metrics:[{id:metric,chart:'bar',grain:'daily'}]}] as const;

function fixture(maxBindBytes = Infinity) {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('one','cloudflare','First','connected','2026-01-01',0),('two','cloudflare','Second','connected','2026-01-01',0);`);
  const db = {
    prepare(query: string, args: SQLInputValue[] = []) {
      return { bind: (...values: SQLInputValue[]) => {
        assert.ok(values.every(value => typeof value !== 'string' || Buffer.byteLength(value) <= maxBindBytes), 'D1 argument exceeds size limit');
        return db.prepare(query,values);
      },
        all: () => ({results:sql.prepare(query).all(...args)}) };
    },
    batch(statements: { all():unknown }[]) { return statements.map(statement => statement.all()); }
  };
  function record({value, id = 'one', metricId = metric, currency = 'USD', resource = 'db/1', coverage = 'resource',
    kind = 'cost', quality = 'actual', observed = '2026-11-29T12:00:00.000Z', reportedDate = '2026-11-11'}:
    {value:string;id?:string;metricId?:string;currency?:string;resource?:string;coverage?:string;kind?:string;quality?:string;observed?:string;reportedDate?:string}) {
    sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
      coverage,completeness,observed_at,reported_date) VALUES (?,?,?,?,?,'money',?,'api',?,?,'complete',?,?)`)
      .run(id,resource,metricId,kind,value,currency,quality,coverage,observed,reportedDate);
  }
  function bill({key, value, id = 'one', metricId = metric, currency = 'USD', account = 'billing-one',
    observed = '2026-11-29T12:00:00.000Z', revision = null, day = '2026-11-11', end,
    grain = 'daily', axis = 'billed'}: {
      key:string;value:string;id?:string;metricId?:string;currency?:string;account?:string|null;
      observed?:string;revision?:string|null;day?:string;end?:string;grain?:string;axis?:'billed'|'contracted'|'reported';
    }) {
    const start = day + 'T00:00:00.000Z';
    const periodEnd = end ?? new Date(Date.parse(start) + 86_400_000).toISOString();
    sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,billed_cost,contracted_cost,
      reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'cloudflare/1','provider_api','billable-usage',?,?,?,?,?,?,?,?,?,'account','unknown',?)`)
      .run(id,key,revision,account,currency,start,periodEnd,axis === 'billed' ? value : null,
        axis === 'contracted' ? value : null,axis === 'billed' ? null : value,metricId,grain,observed);
  }
  return {db:db as unknown as D1Database, record, bill, sql};
}

test('one-sided provider date ranges anchor rolling and monthly windows to the selected end', () => {
  const now = new Date('2026-12-01T07:00:00.000Z');
  const dates = (filters:{from?:string;to?:string},monthly = false,provider = 'oci') =>
    providerDashboardDates(provider,monthly,filters,'America/Los_Angeles',now);
  assert.deepEqual(dates({to:'2025-05-12'}),{fromDate:'2025-04-13',toDate:'2025-05-12'});
  assert.deepEqual(dates({to:'2025-05-12'},true),{fromDate:'2025-04-01',toDate:'2025-05-12'});
  assert.deepEqual(dates({to:'2025-05-12'},false,'openai'),{fromDate:'2025-04-10',toDate:'2025-05-12'});
  assert.deepEqual(dates({from:'2027-01-01'}),{fromDate:'2027-01-01',toDate:'2027-01-01'});
  assert.deepEqual(dates({}),{fromDate:'2026-11-01',toDate:'2026-11-30'});
});

test('Kimi current charts require a wallet from the active payer epoch and keep dated history available', async () => {
  const {db,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'moonshot' WHERE id = 'one'");
  const payerA = 'a'.repeat(64);
  const payerB = 'b'.repeat(64);
  const adminMetric = 'moonshot.admin_available_balance';
  const inferenceMetric = 'moonshot.available_balance';
  const first = '2026-11-11T00:00:00.000Z';
  const switched = '2026-11-11T04:00:00.000Z';
  const recovered = '2026-11-11T04:30:00.000Z';
  const intermediate = '2026-11-11T05:00:00.000Z';
  const next = '2026-11-12T04:30:00.000Z';
  const unknown = '2026-11-12T05:30:00.000Z';
  const checkpoint = (payer:string,stamp:string) => sql.prepare(`INSERT INTO moonshot_forecast_payers VALUES ('one',?,'USD',?)
    ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key, observed_at=excluded.observed_at`).run(payer,stamp);
  const receipt = (payer:string,stamp:string) => sql.prepare(`INSERT INTO moonshot_wallet_receipts VALUES ('one',0,?,'USD',?,'2026-11-10')
    ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key, observed_at=excluded.observed_at`).run(payer,stamp);
  const current = (metricId:string,value:string,stamp:string) => {
    for (const table of ['observations','metric_current']) {
      sql.prepare(`INSERT OR REPLACE INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,currency,
        source,quality,coverage,completeness,observed_at)
        VALUES ('one','account',?,'balance',?,'money','USD','api','actual','account','complete',?)`).run(metricId,value,stamp);
    }
  };
  const read = async (currentMoonshotWallet:boolean) => Object.fromEntries((await loadDashboardSeries(db,{
    connectionId:'one',sections:[],interval,page:1,currentMoonshotWallet
  })).series.map(row=>[row.metricId,row.samples.map(sample=>sample.value)]));

  current(adminMetric,'8',first);
  current(inferenceMetric,'14',first);
  receipt(payerA,first);
  assert.deepEqual(await read(true),{[adminMetric]:['8'],[inferenceMetric]:['14']},'legacy wallet');
  checkpoint(payerA,first);
  assert.deepEqual(await read(true),{[adminMetric]:['8'],[inferenceMetric]:['14']});
  checkpoint(payerB,switched);
  assert.deepEqual(await read(true),{[inferenceMetric]:['14']});
  assert.deepEqual(await read(false),{[adminMetric]:['8'],[inferenceMetric]:['14']});

  receipt(payerB,recovered);
  current(adminMetric,'0',recovered);
  assert.deepEqual(await read(true),{[adminMetric]:['0'],[inferenceMetric]:['14']});
  current(adminMetric,'18',intermediate);
  receipt(payerB,next);
  current(adminMetric,'16',next);
  assert.deepEqual(await read(true),{[adminMetric]:['16'],[inferenceMetric]:['14']},
    'a later verified observation cannot authenticate earlier samples');
  assert.deepEqual(await read(false),{[adminMetric]:['8','0','18','16'],[inferenceMetric]:['14']});

  current(adminMetric,'99',unknown);
  assert.deepEqual(await read(true),{[inferenceMetric]:['14']},'latest observation lacks the exact wallet proof');
  assert.deepEqual(await read(false),{[adminMetric]:['8','0','18','16','99'],[inferenceMetric]:['14']});
});

test('replacement receipt currencies apply to chart discovery and individual samples for each window', async () => {
  const {db,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'scaleway' WHERE id = 'one'");
  const monthly = 'scaleway.current_month_consumption';
  const insert = (table:string,month:string,currency:string,value:string,at:string) => {
    const start = month + '-01T00:00:00.000Z';
    const end = new Date(Date.UTC(Number(month.slice(0,4)),Number(month.slice(5)),1)).toISOString();
    sql.prepare(`INSERT INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
      completeness,observed_at,period_start,period_end) VALUES ('one','account',?,'cost',?,'money',?,'api','actual','account',
      'complete',?,?,?)`).run(monthly,value,currency,at,start,end);
  };
  insert('observations','2026-10','JPY','6','2026-10-15T00:00:00.000Z');
  insert('observations','2026-11','JPY','9','2026-11-14T00:00:00.000Z');
  insert('observations','2026-11','EUR','0','2026-11-15T00:00:00.000Z');
  insert('metric_current','2026-11','USD','-1','2026-11-15T00:00:00.000Z');
  const query = {connectionId:'one',sections,interval:{fromDate:'2026-10-01',toDate:'2026-11-30',
    from:'2026-10-01T00:00:00.000Z',to:'2026-12-01T00:00:00.000Z'},page:1};
  const all = await loadDashboardSeries(db,query);
  assert.deepEqual(all.series.map(row => [row.currency,row.samples.map(sample => sample.value)]),[
    ['EUR',['0']],['JPY',['6']],['USD',['-1']]
  ]);
  const november = {...query.interval,from:'2026-11-01T00:00:00.000Z',fromDate:'2026-11-01'};
  assert.equal((await loadDashboardSeries(db,{...query,interval:november,currency:'JPY'})).totalPages,0);
});

test('Cloudflare account charts show saved daily billable usage once per date, in original currency', async () => {
  const {db,record,bill,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  bill({key:'before',day:'2026-11-10',value:'380'});
  bill({key:'base',value:'17'});
  bill({key:'correction',value:'-0.1234567890123456789',revision:'2026-11-30T12:00:00.000Z'});
  bill({key:'zero',day:'2026-11-12',value:'0'});
  bill({key:'contracted',day:'2026-11-13',value:'0.03',axis:'contracted'});
  bill({key:'future',day:'2026-11-14',value:'300'});
  bill({key:'foreign-currency',currency:'EUR',value:'11.6'});
  bill({key:'other-connection',id:'two',value:'99'});
  bill({key:'monthly-snapshot',value:'38',grain:'billing_cycle'});
  bill({key:'invalid-period',value:'38',end:'2026-11-12T12:00:00.000Z'});
  bill({key:'unidentified-charge',value:'38',account:null,currency:'JPY'});
  bill({key:'unattributed-axis',value:'38',axis:'reported',currency:'GBP'});
  record({value:'-0.1234567890123456789',resource:'account',coverage:'account',observed:'2026-11-30T12:00:00.000Z'});
  record({value:'23',resource:'account',coverage:'account',reportedDate:'2026-11-12',currency:'EUR'});
  record({value:'80',resource:'db/1'});
  const connections = [{id:'one'}];
  const resources = await loadProviderDashboardResources(db,'cloudflare',connections);
  const result = await loadDashboardSeries(db,{resources,includeCloudflareDailyCosts:true,sections,interval,page:1});
  assert.deepEqual(result.series.map(({connectionId,currency,quality,coverage}) => [connectionId,currency,quality,coverage]),[
    ['one','EUR','actual','account'], ['one','USD','actual','account']
  ]);
  assert.deepEqual(result.series[0]?.samples.map(({value}) => value),['11.6','23']);
  assert.deepEqual(result.series[1]?.samples.map(({at,value,calendarDate,completeness}) => [at,value,calendarDate,completeness]),[
    ['2026-11-11T00:00:00.000Z','-0.1234567890123456789',true,'unknown'],
    ['2026-11-12T00:00:00.000Z','0',true,'unknown'],
    ['2026-11-13T00:00:00.000Z','0.03',true,'unknown']
  ]);
  const euros = await loadDashboardSeries(db,{resources,includeCloudflareDailyCosts:true,sections,interval,page:1,currency:'EUR'});
  assert.deepEqual(euros.series.map(series => [series.currency,series.samples.map(sample => sample.value)]),[['EUR',['11.6','23']]]);
  assert.equal(euros.totalPages,1);
  const resource = await loadDashboardSeries(db,{connectionId:'one',resourceId:'db/1',sections,interval,page:1});
  assert.deepEqual(resource.series[0]?.samples.map(({value}) => value),['80']);
});

test('currency-filtered pages exclude superseded Northflank reports and unrelated resource groups', async () => {
  const {db,record,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'northflank' WHERE id = 'one'");
  for (const currency of ['USD','EUR']) {
    record({metricId:'northflank.daily_cost',value:'1',resource:'account',coverage:'account',currency});
  }
  sql.exec(`UPDATE observations SET period_start = '2026-11-11T00:00:00.000Z',period_end = '2026-11-12T00:00:00.000Z';
    INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
      charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    SELECT connection_id,json_array(metric_id,resource_id,period_start,period_end),'northflank/1','provider_api','usage',currency,
      period_start,period_end,value,metric_id,'daily','account','complete',observed_at FROM observations WHERE currency = 'EUR'`);
  for (let index = 0; index < 30; index++) {
    record({metricId:'resource.amount',value:'2',resource:'resource/' + index,currency:'GBP'});
  }
  record({metricId:'resource.amount',value:'0',resource:'resource/last',currency:'EUR'});
  const query = {providerId:'northflank',connections:[{id:'one'}],interval,sections,page:8};
  const obsolete = await loadDashboardSeries(db,{...query,currency:'USD'});
  assert.equal(obsolete.totalPages,0);
  const page = await loadDashboardSeries(db,{...query,currency:'EUR',resourcePageOnly:true});
  assert.equal(page.totalPages,1);
  assert.equal(page.page,1);
  assert.deepEqual(page.series.map(row => row.resourceId),['resource/last']);
});

test('Cloudflare chart supersedes obsolete product partitions while keeping each day and currency independent', async () => {
  const {db,record,bill,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  const aggregate = 'cloudflare.daily_billed_usage_cost';
  const workers = 'cloudflare.daily_workers_billed_usage_cost';
  const revision = '2026-11-30T12:00:00.000Z';
  bill({key:'old-r2',value:'130'});
  bill({key:'new-aggregate',metricId:aggregate,value:'8',revision});
  bill({key:'same-revision-product',metricId:workers,value:'8',revision});
  bill({key:'old-aggregate',metricId:aggregate,day:'2026-11-12',value:'122'});
  bill({key:'new-r2',day:'2026-11-12',value:'3',revision});
  bill({key:'new-workers',metricId:workers,day:'2026-11-12',value:'4',revision});
  record({value:'130',resource:'account',coverage:'account'});
  record({value:'122',resource:'account',coverage:'account',metricId:aggregate,reportedDate:'2026-11-12'});
  const resources = await loadProviderDashboardResources(db,'cloudflare',[{id:'one'}]);
  const result = await loadDashboardSeries(db,{resources,includeCloudflareDailyCosts:true,sections,interval,page:1});
  assert.deepEqual(Object.fromEntries(result.series.map(series => [
    series.metricId,series.samples.map(({at,value}) => [at.slice(0,10),value])
  ])),{
    [aggregate]:[['2026-11-11','8']],
    [metric]:[['2026-11-12','3']],
    [workers]:[['2026-11-12','4']]
  });
});

test('Cloudflare manual history follows the same UTC dates as the ledger in a western timezone', async () => {
  const {db,sql,bill} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  const insert = sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('one','account',?,'cost',?,'money','USD','api','actual','account','unknown','2026-11-29T12:00:00.000Z',?,?)`);
  insert.run(metric,'14','2026-11-13T00:00:00.000Z','2026-11-14T00:00:00.000Z');
  insert.run(metric,'15','2026-11-14T00:00:00.000Z','2026-11-15T00:00:00.000Z');
  bill({key:'ledger',day:'2026-11-13',value:'6.25',metricId:'cloudflare.daily_workers_billed_usage_cost'});
  // A different currency without a matching ledger revision remains visible on the same UTC date.
  sql.exec("UPDATE observations SET currency = 'EUR' WHERE value = '14'");
  const resources = await loadProviderDashboardResources(db,'cloudflare',[{id:'one'}]);
  const result = await loadDashboardSeries(db,{resources,includeCloudflareDailyCosts:true,sections,page:1,
    interval:{from:'2026-11-13T08:00:00.000Z',to:'2026-11-14T08:00:00.000Z',fromDate:'2026-11-13',toDate:'2026-11-13'}});
  assert.deepEqual(result.series.map(series => [series.currency,series.samples.map(({at,calendarDate,value}) =>
    [at,calendarDate,value])]),[['EUR',[['2026-11-13T00:00:00.000Z',true,'14']]],['USD',[['2026-11-13T00:00:00.000Z',true,'6.25']]]]);
});

test('Anthropic evidence charts retain the reported UTC dates at the edges of the selected range', async () => {
  const {db,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'anthropic' WHERE id = 'one'");
  const insert = sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('one','account','anthropic.daily_cost','cost',?,'money','USD','api','actual','account','complete','2026-11-29T12:00:00.000Z',?,?)`);
  insert.run('21','2026-11-13T00:00:00.000Z','2026-11-14T00:00:00.000Z');
  insert.run('29','2026-11-14T00:00:00.000Z','2026-11-15T00:00:00.000Z');
  const resources = await loadProviderDashboardResources(db,'anthropic',[{id:'one'}]);
  const result = await loadDashboardSeries(db,{resources,sections:[],page:1,
    interval:{from:'2026-11-13T08:00:00.000Z',to:'2026-11-14T08:00:00.000Z',fromDate:'2026-11-13',toDate:'2026-11-13'}});
  assert.deepEqual(result.series[0]?.samples.map(({at,calendarDate,value}) => [at,calendarDate,value]),
    [['2026-11-13T00:00:00.000Z',true,'21']]);
});

test('OCI evidence charts use inclusive UTC charge dates for account, service and resource costs', async () => {
  const {db,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'oci' WHERE id = 'one'");
  const insert = sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('one',?,?,'cost',?,'money','USD','api','actual',?,'complete','2026-11-29T12:00:00.000Z',?,?)`);
  const metrics = [
    ['oci.daily_cost','account','account'],
    ['oci.daily_service_cost','resource','service/Storage'],
    ['oci.daily_resource_cost','resource','resource/volume']
  ] as const;
  const boundary = (day: number) => `2026-11-${day}T00:00:00.000Z`;
  for (const [metricId,coverage,resourceId] of metrics) {
    for (const day of [12,13,14,15]) insert.run(resourceId,metricId,String(day),coverage,boundary(day),boundary(day + 1));
  }
  const resources = await loadProviderDashboardResources(db,'oci',[{id:'one'}]);
  const fromDate = '2026-11-13';
  const toDate = '2026-11-14';
  for (const timeZone of ['America/Los_Angeles','Asia/Tokyo']) {
    const bounds = measurementWindow(fromDate,toDate,timeZone);
    assert.ok(bounds?.from && bounds.to);
    for (const [metricId,coverage,resourceId] of metrics) {
      const scopedResources = resources.filter(row => row.scope === coverage &&
        (coverage === 'account' || row.resourceId === resourceId));
      const result = await loadDashboardSeries(db,{resources:scopedResources,sections:[],page:1,
        interval:{from:bounds.from,to:bounds.to,fromDate,toDate}});
      assert.deepEqual(result.series.map(row => row.metricId),[metricId]);
      assert.deepEqual(result.series[0]?.samples.map(({at,calendarDate,value}) => [at,calendarDate,value]),
        [[boundary(13),true,'13'],[boundary(14),true,'14']],`${timeZone}, ${metricId}`);
    }
  }
});

test('provider chart preserves original metric series and latest corrections for an imported calendar date',async () => {
  const { db,record,sql } = fixture();
  try {
    record({value:'101'});
    record({value:'-12.34567890123456789',observed:'2026-11-30T12:00:00.000Z'});
    record({value:'0',reportedDate:'2026-11-13',observed:'2026-11-29T12:01:00.000Z'});
    record({value:'8',currency:'EUR'});
    record({value:'9',quality:'estimated',observed:'2026-11-29T12:02:00.000Z'});
    record({value:'17',id:'two'});
    record({value:'1',reportedDate:'2026-11-14',observed:'2026-11-29T12:03:00.000Z'});
    record({value:'96',coverage:'account',observed:'2026-11-29T13:00:00.000Z'});
    record({value:'0',quality:'unavailable',observed:'2026-11-29T13:01:00.000Z'});
    record({value:'',reportedDate:'2026-11-12',observed:'2026-11-29T13:02:00.000Z'});
    const result = await loadDashboardSeries(db,{connectionId:'one',resourceId:'db/1',sections,interval,page:1});
    assert.equal(result.series.length,3);
    const actual = result.series.find(series => series.currency === 'USD' && series.quality === 'actual');
    assert.deepEqual(actual?.samples.map(sample => [sample.at,sample.calendarDate,sample.value]),[
      ['2026-11-11T00:00:00.000Z',true,'-12.34567890123456789'], ['2026-11-13T00:00:00.000Z',true,'0']
    ]);
    assert.equal(result.series.find(series => series.currency === 'EUR')?.samples[0]?.value,'8');
    assert.equal(result.series.find(series => series.quality === 'estimated')?.samples[0]?.value,'9');
  } finally { sql.close(); }
});

test('Fastly invoice charts and product detail follow the current source document revision', async () => {
  const {db,record,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'fastly' WHERE id = 'one'");
  const invoice = 'fastly.invoiced_amount';
  const detail = 'fastly.invoiced_product_region_amount';
  const revised = '2026-11-30T12:00:00.000Z';
  record({metricId:invoice,value:'25',resource:'invoice/123',coverage:'account'});
  record({metricId:invoice,value:'12',resource:'invoice/123',coverage:'account',observed:revised,reportedDate:'2026-11-12'});
  record({metricId:detail,value:'25',resource:'invoice-product-region/123/cdn/platform/old/eu'});
  record({metricId:detail,value:'12',resource:'invoice-product-region/123/cdn/platform/new/eu',observed:revised,reportedDate:'2026-11-12'});
  sql.exec(`INSERT INTO collection_resources VALUES
    ('one','invoice-product-region/123/cdn/platform/old/eu','Retired charge','2026-11-29T12:00:00.000Z'),
    ('one','invoice-product-region/123/cdn/platform/new/eu','Revised charge','2026-11-30T12:00:00.000Z')`);
  sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_currency,billed_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('one','["fastly.invoiced_amount","invoice/123"]','fastly/2','provider_api','source','USD','12','invoice/123',?,
      'billing_cycle','resource','complete',?)`).run(invoice,revised);
  const result = await loadDashboardSeries(db,{connectionId:'one',sections:[],interval,page:1});
  const samples = Object.fromEntries(result.series.map(series=>[series.resourceId,series.samples.map(sample=>sample.value)]));
  assert.deepEqual(samples,{'invoice/123':['12'],'invoice-product-region/123/cdn/platform/new/eu':['12']});
  const resources = await loadProviderDashboardResources(db,'fastly',[{id:'one'}]);
  assert.deepEqual(resources.map(({resourceId,resourceName})=>[resourceId,resourceName]),[
    ['','First'],['invoice-product-region/123/cdn/platform/new/eu','Revised charge']
  ]);
  assert.equal(sql.prepare('SELECT count(*) AS count FROM observations').get()?.count,4);
});

test('one Aiven collection preserves distinct invoice periods on the same resource chart',async () => {
  const {db,sql} = fixture();
  try {
    sql.exec("UPDATE connections SET provider_id = 'aiven' WHERE id = 'one'");
    const metricId = 'aiven.invoice_service_cost';
    const resourceId = 'service/example/warehouse';
    const from = '2026-11-11T00:00:00.000Z';
    const firstEnd = '2026-11-12T00:00:00.000Z';
    const secondEnd = '2026-11-13T00:00:00.000Z';
    const observed = '2026-11-29T00:00:00.000Z';
    const add = sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
      coverage,completeness,observed_at,period_start,period_end)
      VALUES ('one',?,?,'cost',?,'money','USD','api','actual','resource','complete',?,?,?) ON CONFLICT DO NOTHING`);
    for (const [end,value] of [[firstEnd,'10.1'],[secondEnd,'32.4'],[firstEnd,'999']]) {
      add.run(resourceId,metricId,value,observed,from,end);
    }
    add.run(resourceId,metricId,'-1.1','2026-11-30T00:00:00.000Z',from,firstEnd);
    assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM observations').get()?.count,3);
    const resources = await loadProviderDashboardResources(db,'aiven',[{id:'one'}],resourceId);
    const result = await loadDashboardSeries(db,{resources,sections:[],interval,page:1});
    assert.equal(result.series.length,1);
    assert.deepEqual(result.series[0]?.samples.map(point => [point.periodStart,point.periodEnd,point.value]),[
      [from,firstEnd,'-1.1'],[from,secondEnd,'32.4']
    ]);
  } finally {sql.close();}
});

test('one noisy metric does not crowd out other metric series, including undeclared legacy metrics',async () => {
  const { db,record,sql } = fixture();
  try {
    for(let index = 0; index < 14; index++) record({value:'1',resource:'db/' + String(index).padStart(2,'0')});
    record({value:'7',metricId:'cloudflare.removed_metric',resource:'db/99'});
    const first = await loadDashboardSeries(db,{connectionId:'one',sections,interval,page:1});
    assert.equal(first.hasNext,true);
    const second = await loadDashboardSeries(db,{connectionId:'one',sections,interval,page:2});
    assert.ok(second.series.some(series => series.section === 'other' && series.metricId === 'cloudflare.removed_metric'));
    assert.equal(second.hasNext,false);
  } finally { sql.close(); }
});

test('Qdrant charts exclude legacy credit drawdowns with inferred currency after migration', async () => {
  const {db,record,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'qdrant' WHERE id = 'one'");
  const metricId = 'qdrant.monthly_prepaid_credits_used';
  const visible = 'qdrant.monthly_metered_cost';
  const resource = 'account/00000000-0000-4000-8000-000000000001';
  record({metricId,value:'30',coverage:'account',kind:'period_total',resource});
  record({metricId:visible,value:'42',coverage:'account',resource});
  sql.exec(`INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
    coverage,completeness,observed_at,reported_date) SELECT connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at,reported_date FROM observations`);
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0031_qdrant_funding_provenance.sql',import.meta.url),'utf8'));
  const resources = await loadProviderDashboardResources(db,'qdrant',[{id:'one'}]);
  const result = await loadDashboardSeries(db,{resources,sections:[],interval,page:1});
  assert.deepEqual(result.series.map(series => series.metricId),[visible]);
  for (const table of ['observations','metric_current']) {
    assert.deepEqual({...sql.prepare(`SELECT value,quality,completeness FROM ${table} WHERE metric_id = ?`).get(metricId)},
      {value:'30',quality:'unavailable',completeness:'unknown'});
  }
});

test('Upstash combines matching database IDs and their history across allowed connections only', async () => {
  const {db,record,sql} = fixture();
  try {
    sql.exec(`UPDATE connections SET provider_id = 'upstash';
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
        ('outside','upstash','Unauthorized','connected','2026-01-01',0),
        ('wrong','cloudflare','Other provider','connected','2026-01-01',0);
      INSERT INTO collection_resources VALUES
        ('one','redis/a','Shared Name','2026-11-01'), ('two','redis/b','Shared Name','2026-11-01');`);
    const options = {resource:'redis/a',metricId:'upstash.bill'};
    record({...options,value:'12',observed:'2026-11-12T00:00:00Z'});
    record({...options,id:'two',value:'30',observed:'2026-11-13T00:00:00Z'});
    record({...options,value:'14',reportedDate:'2026-11-12',observed:'2026-11-12T12:00:00Z'});
    record({...options,id:'outside',value:'900'});
    record({...options,id:'wrong',value:'999'});
    record({...options,value:'22',metricId:'upstash.commands',kind:'usage'});
    record({...options,value:'35',coverage:'account',observed:'2026-11-29T12:01:00Z'});
    record({...options,value:'43',coverage:'account',id:'two',observed:'2026-11-29T12:01:00Z'});
    const allowed = [{id:'one'},{id:'two'},{id:'wrong'}];
    const resources = await loadProviderDashboardResources(db,'upstash',allowed);
    assert.deepEqual(resources.filter(row => row.scope === 'account').map(row => row.connectionIds),[['one'],['two']]);
    assert.deepEqual(resources.filter(row => row.scope === 'resource').map(row => [row.resourceId,row.resourceName,row.connectionIds]),[
      ['redis/a','Shared Name',['one','two']],['redis/b','Shared Name',['two']]
    ]);
    const selected = await loadProviderDashboardResources(db,'upstash',allowed,'redis/a');
    assert.equal(selected.length,1);
    const charts = await loadDashboardSeries(db,{resources:selected,sections:[],interval,page:1});
    assert.deepEqual(charts.series.map(row => [row.connectionId,row.metricId,row.samples.map(sample => sample.value)]),[
      ['one','upstash.bill',['30','14']],['one','upstash.commands',['22']]
    ]);
    const accounts = await loadDashboardSeries(db,{resources:resources.filter(row => row.scope === 'account'),sections:[],interval,page:1});
    const nextAccounts = await loadDashboardSeries(db,{resources:resources.filter(row => row.scope === 'account'),sections:[],interval,page:2});
    assert.deepEqual([...accounts.series,...nextAccounts.series].map(row => [row.connectionId,row.samples[0]?.value]),[['one','35'],['two','43']]);
    assert.deepEqual(await loadProviderDashboardResources(db,'upstash',[{id:'wrong'}]),[]);
  } finally { sql.close(); }
});

test('other providers keep identical resource IDs connection scoped across chart pages', async () => {
  const {db,record,sql} = fixture();
  try {
    sql.exec("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES ('three','cloudflare','Third','connected','2026-01-01',0)");
    for (const connection of ['one','two','three']) {
      for (let index = 0; index < 7; index++) record({id:connection,metricId:'metric' + index,value:connection === 'one' ? '1' : connection === 'two' ? '2' : '3'});
    }
    const resources = await loadProviderDashboardResources(db,'cloudflare',[{id:'one'},{id:'two'},{id:'three'}]);
    assert.deepEqual(resources.map(row => row.connectionIds),[['one'],['three'],['two']]);
    const first = await loadDashboardSeries(db,{resources,sections:[],interval,page:1});
    const second = await loadDashboardSeries(db,{resources,sections:[],interval,page:2});
    assert.equal(first.hasNext,true);
    const third = await loadDashboardSeries(db,{resources,sections:[],interval,page:3});
    assert.equal(first.totalPages,3);
    assert.equal(second.page,2);
    assert.equal(second.hasNext,true);
    assert.equal(third.hasNext,false);
    assert.equal(first.series.length,7);
    assert.equal(second.series.length,7);
    const charts = [...first.series,...second.series,...third.series];
    assert.equal(new Set(charts.map(row => row.id)).size,21);
    assert.deepEqual(charts.map(row => row.samples[0]?.value),[...Array(7).fill('1'),...Array(7).fill('3'),...Array(7).fill('2')]);
  } finally { sql.close(); }
});

test('inventory and oversized resource pages retain their final entries', async () => {
  const {db,record,sql} = fixture();
  try {
    const insert = sql.prepare('INSERT INTO collection_resources VALUES (?,?,?,?)');
    for (let index = 0; index < 257; index++) insert.run('one','db/' + index,'Resource ' + index,'2026-11-01');
    const resources = await loadProviderDashboardResources(db,'cloudflare',[{id:'one'}]);
    assert.equal(resources.length,257);
    for (let index = 0; index < 25; index++) record({metricId:'metric' + index,value:'1'});
    const first = await loadDashboardSeries(db,{resources,sections:[],interval,page:1});
    const second = await loadDashboardSeries(db,{resources,sections:[],interval,page:2});
    const outOfRange = await loadDashboardSeries(db,{resources,sections:[],interval,page:999999});
    const filtered = await loadDashboardSeries(db,{resources,sections,section:'billing',interval,page:2});
    assert.equal(first.series.length,24);
    assert.equal(first.totalPages,2);
    assert.equal(first.hasNext,true);
    assert.equal(second.series.length,1);
    assert.equal(second.hasNext,false);
    assert.equal(new Set([...first.series,...second.series].map(row => row.metricId)).size,25);
    assert.equal(outOfRange.page,2);
    assert.deepEqual(outOfRange.series,second.series);
    assert.deepEqual(filtered,{page:1,totalPages:0,series:[],hasNext:false});
  } finally { sql.close(); }
});

test('billing resource pages stay bounded for a large history and keep historical drilldown', async () => {
  const {db,record,sql} = fixture(2_000_000);
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'upcloud' WHERE id = 'one'");
  const old = 'resource/' + 'x'.repeat(340) + '/00001';
  const metricId = 'upcloud.monthly_resource_usage_cost';
  sql.prepare(`WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM sequence WHERE n < 6500)
    INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
      coverage,completeness,observed_at,reported_date)
    SELECT 'one',? || printf('%05d',n),?,'cost','9','money','USD','api','actual','resource','complete',
      '2026-11-29T12:00:00.000Z','2026-09-15' FROM sequence`).run(old.slice(0,-5),metricId);
  record({resource:'resource/b',metricId,value:'2'});
  record({resource:'resource/a',metricId,value:'1'});
  record({resource:'resource/c',id:'two',metricId,value:'999'});
  sql.exec("INSERT INTO collection_resources VALUES ('one','resource/a','A named resource','2026-11-01')");

  const options = {providerId:'upcloud',connections:[{id:'one'},{id:'two'}],sections:[],interval};
  const first = await loadDashboardSeries(db,{...options,page:1});
  assert.equal(first.totalPages,2);
  assert.deepEqual(first.series.map(row => [row.resourceId,row.resourceName,row.samples[0]?.value]),[
    ['resource/a','A named resource','1']
  ]);
  const second = await loadDashboardSeries(db,{...options,page:2});
  assert.deepEqual(second.series.map(row => row.resourceId),['resource/b']);

  const history = {...interval,from:'2026-09-01T00:00:00.000Z',fromDate:'2026-09-01'};
  const final = await loadDashboardSeries(db,{...options,interval:history,page:999999});
  assert.equal(final.page,6502);
  assert.equal(final.totalPages,6502);
  assert.equal(final.hasNext,false);
  assert.deepEqual(final.series.map(row => row.resourceId),[old.slice(0,-5) + '06500']);

  const explicit = await loadProviderDashboardResources(db,'upcloud',options.connections,old);
  assert.deepEqual(explicit.map(row => row.resourceId),[old]);
  const drilldown = await loadDashboardSeries(db,{resources:explicit,sections:[],interval:history,page:1});
  assert.deepEqual(drilldown.series[0]?.samples.map(row => [row.at,row.value]),[['2026-09-15T00:00:00.000Z','9']]);
});

test('cancelled Leaseweb documents and earlier affected month totals are absent from chart pages', async () => {
  const {db,record,sql} = fixture();
  using close = {[Symbol.dispose]:() => sql.close()};
  sql.exec("UPDATE connections SET provider_id = 'leaseweb' WHERE id = 'one'");
  const cancelled = 'invoice/cancelled';
  record({metricId:'leaseweb.invoice_total',resource:cancelled,value:'100'});
  record({metricId:'leaseweb.invoice_total',resource:'invoice/current',value:'75'});
  sql.exec(`INSERT INTO collection_resources VALUES ('one','invoice/cancelled','Old invoice','2026-11-29');
    INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
      coverage,completeness,observed_at,period_start,period_end)
      VALUES ('one','account','leaseweb.monthly_invoice_total','cost','175','money','USD','api','actual','account','complete',
        '2026-11-29T12:00:00.000Z','2026-11-11T00:00:00.000Z','2026-11-13T00:00:00.000Z');
    INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES ('one','cancelled','leaseweb/cancelled_invoice','provider_api','source','USD','invoice/cancelled',
        'leaseweb.invoice_total','billing_cycle','resource','complete','2026-11-30T00:00:00.000Z')`);
  const connections = [{id:'one'}];
  const selected = await loadProviderDashboardResources(db,'leaseweb',connections,cancelled);
  assert.deepEqual(selected,[]);
  const chart = await loadDashboardSeries(db,{providerId:'leaseweb',connections,sections:[],interval,page:1});
  assert.equal(chart.totalPages,1);
  assert.deepEqual(chart.series.map(row => [row.resourceId,row.samples[0]?.value]),[['invoice/current','75']]);
  const explicit = await loadDashboardSeries(db,{connectionId:'one',resourceId:cancelled,sections:[],interval,page:1});
  assert.deepEqual(explicit.series,[]);
});

test('Cloudflare charts use the dated receipt partition and withhold stale observations on an empty day',async()=>{
  const {db,sql,bill,record}=fixture();
  using close={[Symbol.dispose]:()=>sql.close()};
  const day='2026-11-11',seen='2026-11-15T10:00:00.000Z',later='2026-11-16T10:00:00.000Z';
  bill({key:'dated',value:'7',observed:seen});
  sql.exec("UPDATE cost_records SET completeness='complete' WHERE source_record_key='dated'");
  bill({key:'later',value:'22',observed:later});
  bill({key:'other-currency',value:'15',currency:'EUR',observed:later});
  record({resource:'account',coverage:'account',currency:'EUR',value:'40',observed:later});
  record({resource:'account',coverage:'account',value:'77',reportedDate:'2026-11-12'});
  const receipt=sql.prepare('INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)');
  receipt.run('one',day,seen,'billing-one',JSON.stringify([['USD',metric,'7',null,false]]));
  receipt.run('one','2026-11-12',later,null,'[]');
  const resources=await loadProviderDashboardResources(db,'cloudflare',[{id:'one'}]);
  const query={resources,includeCloudflareDailyCosts:true,sections,interval,page:1};
  const {series}=await loadDashboardSeries(db,query);
  assert.deepEqual(series.map(r=>[r.currency,r.samples.map(s=>s.value)]),[['USD',['7']]]);
  assert.deepEqual((await loadDashboardSeries(db,{...query,currency:'EUR'})).series,[]);
});
