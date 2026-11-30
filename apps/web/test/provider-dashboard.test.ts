import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadDashboardSeries, loadProviderDashboardResources } from '../src/lib/server/provider-dashboard.ts';

const interval = { from:'2026-11-10T15:00:00.000Z',to:'2026-11-13T15:00:00.000Z',fromDate:'2026-11-11',toDate:'2026-11-13' };
const metric = 'cloudflare.daily_r2_billed_usage_cost';
const sections = [{id:'billing',label:'billing',metrics:[{id:metric,chart:'bar',grain:'daily'}]}] as const;

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('one','cloudflare','First','connected','2026-01-01',0),('two','cloudflare','Second','connected','2026-01-01',0);`);
  const db = {
    prepare(query: string, args: SQLInputValue[] = []) {
      return { bind: (...values: SQLInputValue[]) => db.prepare(query,values),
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
  return {db:db as unknown as D1Database, record, sql};
}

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
