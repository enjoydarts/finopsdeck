import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { anthropicAnalyticsCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCostChanges } from '../src/lib/server/cost-changes.ts';
import { loadDailyCostEvidence } from '../src/lib/server/daily-cost-evidence.ts';

const now = new Date('2026-12-06T15:00:00.000Z');
const ociRef = 'https://docs.oracle.com/en-us/iaas/Content/Billing/Concepts/costanalysisoverview.htm';
const midnight = (date: string) => date + 'T00:00:00.000Z';
const tomorrow = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString();

function fixture(provider: 'oci'|'anthropic') {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const db = {prepare(query: string) { return {
    bind: (...values: SQLInputValue[]) => ({
      all: () => ({results:sql.prepare(query).all(...values)}),
      first: () => sql.prepare(query).get(...values) ?? null
    })
  }; }} as unknown as D1Database;
  function connect(id = 'one') {
    sql.prepare("INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES (?,?,?,'connected','2026-01-01',0)")
      .run(id,provider,id);
  }
  function reading({date, amount, key = date, currency = 'USD', id = 'one', observedAt = now.toISOString(),
    account = provider === 'oci' ? 'tenancy-one' : null, source = provider === 'oci' ? ociRef : anthropicAnalyticsCostRef,
    revision = provider === 'oci' ? null : tomorrow(date), completeness = 'complete'}: {
      date:string; amount:string; key?:string; currency?:string; id?:string; account?:string|null; source?:string;
      revision?:string|null; observedAt?:string; completeness?:string;
    }) {
    sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,source_type,mapping_version,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(id,key,revision,provider + '/1',source,account,currency,midnight(date),tomorrow(date),amount,provider + '.daily_cost',
        completeness,observedAt);
  }
  function detail(date: string, metric: string, resource: string, amount: string, receipt = now.toISOString()) {
    sql.prepare(`INSERT INTO observations (connection_id,metric_id,resource_id,kind,unit,value,currency,source,quality,coverage,completeness,
      period_start,period_end,observed_at) VALUES ('one',?,?,'cost','money',?,'USD','api','actual','resource','complete',?,?,?)`)
      .run(metric,resource,amount,midnight(date),tomorrow(date),receipt);
  }
  return {db,sql,connect,reading,detail,[Symbol.dispose]:() => sql.close()};
}

test('latest Anthropic revisions, reported zero, negative costs and historical project weights reconcile exactly', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'0'});
  f.reading({date:'2026-12-05',amount:'2'});
  f.reading({date:'2026-12-05',key:'correction',amount:'-0.1234567890123456789',revision:'2026-12-06T12:00:00.000Z'});
  f.reading({date:'2026-12-06',amount:'99',revision:null});
  f.reading({date:'2026-12-05',key:'euros',currency:'EUR',amount:'102'});
  f.sql.exec(`INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
    VALUES ('one','x','Former project',5000,'2026-01-01T00:00:00.000Z','2026-12-05T00:00:00.000Z'),
      ('one','x','Current project',2500,'2026-12-05T00:00:00.000Z',NULL)`);
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.comparisons.map(({currency,current,previous,delta}) => ({currency,current,previous,delta})),
    [{currency:'USD',current:'-0.1234567890123456789',previous:'0',delta:'-0.1234567890123456789'}]);
  const {projects} = report.comparisons[0]!;
  assert.deepEqual(projects.items,[{id:'x',label:'Current project',current:'-0.030864197253086419725',previous:'0',
    delta:'-0.030864197253086419725'}]);
  assert.equal(projects.residual.delta,'-0.092592591759259259175');
});

test('an incompatible or partial newer report cannot resurrect an earlier eligible revision', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'10'});
  f.reading({date:'2026-12-05',amount:'100'});
  f.reading({date:'2026-12-05',key:'fallback',amount:'200',source:'legacy',revision:'2026-12-06T14:00:00.000Z'});
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now});
  assert.equal(report.state,'unavailable');
  assert.deepEqual(report.comparisons,[]);
  assert.deepEqual(report.gaps,[{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
  f.connect('two');
  assert.equal((await loadCostChanges(f.db,{provider:'anthropic',period:'day',now})).state,'ambiguous_scope');
});

test('attributes exchange-rate changes using each charge day and the prior period closing rate', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'-1.1'});
  f.reading({date:'2026-12-05',amount:'2.3'});
  f.sql.exec(`INSERT INTO fx_ecb_refresh VALUES (1, ${now.getTime() + 60000});
    INSERT INTO fx_ecb_days VALUES
      ('2026-12-04','{"EUR":"1","USD":"2","JPY":"220"}'),
      ('2026-12-05','{"EUR":"1","USD":"2","JPY":"240"}'),
      ('2026-12-06','{"EUR":"1","USD":"2","JPY":"270"}');`);
  const result = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'JPY'});
  assert.equal(result.comparisons[0]?.delta,'3.4');
  assert.deepEqual(result.fx,{
    currency:'JPY',state:'ready',comparisons:[{
      currency:'USD',state:'ready',previous:'-121',current:'276',delta:'397',constantRateDelta:'374',fxEffect:'23',
      referenceDate:'2026-12-04',rates:[
        {date:'2026-12-04',rateDate:'2026-12-04',rate:'110',source:'European Central Bank (ECB)'},
        {date:'2026-12-05',rateDate:'2026-12-05',rate:'120',source:'European Central Bank (ECB)'}
      ]
    }]
  });
  const same = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'USD'});
  assert.deepEqual(same.fx,{currency:'USD',state:'ready',comparisons:[]});
});

test('uses a prior dated rate only when recent and retains original totals for missing rates', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'0'});
  f.reading({date:'2026-12-05',amount:'2'});
  f.sql.exec(`INSERT INTO fx_ecb_refresh VALUES (1, ${now.getTime() + 60000});
    INSERT INTO fx_ecb_days VALUES ('2026-11-27','{"EUR":"1","USD":"2"}')`);
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'EUR'});
  assert.equal(report.comparisons[0]?.delta,'2');
  assert.deepEqual(report.fx?.comparisons,[{currency:'USD',state:'missing_rate',missingDates:['2026-12-05']}]);
  f.sql.exec(`INSERT INTO fx_ecb_days VALUES ('2026-12-04','{"EUR":"1","USD":"2"}')`);
  const recovered = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now,displayCurrency:'EUR'});
  const converted = recovered.fx?.comparisons[0];
  assert.equal(converted?.state,'ready');
  if (converted?.state !== 'ready') throw new Error('Missing conversion');
  assert.equal(converted.rates[1]?.rateDate,'2026-12-04');
  assert.equal(converted.fxEffect,'0');
});

test('compares every actual day across unequal closed months', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.sql.exec(`INSERT INTO fx_ecb_refresh VALUES (1, ${now.getTime() + 60000})`);
  const ecb = f.sql.prepare('INSERT INTO fx_ecb_days VALUES (?,?)');
  for (let day = Date.parse('2026-10-01'); day < Date.parse('2026-12-01'); day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0,10);
    const october = date < '2026-11-01';
    f.reading({date,amount:'1'});
    ecb.run(date,JSON.stringify({EUR:'1',USD:october ? '1' : '2'}));
  }
  const result = await loadCostChanges(f.db,{provider:'anthropic',period:'month',now,displayCurrency:'EUR'});
  const converted = result.fx?.comparisons[0];
  assert.equal(converted?.state,'ready');
  if (converted?.state !== 'ready') throw new Error('Missing conversion');
  assert.equal(converted.rates.length,61);
  assert.equal(converted.referenceDate,'2026-10-31');
  assert.equal(converted.previous,'31');
  assert.equal(converted.current,'15');
  assert.equal(converted.delta,'-16');
  assert.equal(converted.constantRateDelta,'-1');
  assert.equal(converted.fxEffect,'-15');
});

test('OCI uses the delayed UTC day and same-receipt detail with disjoint service, resource and project totals', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13'});
  f.reading({date:'2026-12-04',amount:'99'});
  f.reading({date:'2026-12-03',key:'jpy-current',currency:'JPY',amount:'0'});
  f.reading({date:'2026-12-02',key:'jpy-previous',currency:'JPY',amount:'1'});
  f.detail('2026-12-02','oci.daily_service_cost','service/Compute','5');
  f.detail('2026-12-03','oci.daily_service_cost','service/Compute','7');
  f.detail('2026-12-02','oci.daily_resource_cost','resource/vol%2F1','0');
  f.detail('2026-12-03','oci.daily_resource_cost','resource/vol%2F1','3');
  f.detail('2026-12-03','oci.daily_resource_cost','resource/outdated','10','2026-12-05T12:00:00.000Z');
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.windows?.current,{start:'2026-12-03',end:'2026-12-04'});
  const usd = report.comparisons.find(({currency}) => currency === 'USD')!;
  assert.equal(usd.delta,'3');
  assert.deepEqual(usd.services.items,[{id:'service/Compute',label:'Compute',current:'7',previous:'5',delta:'2'}]);
  assert.deepEqual(usd.resources.items,[{id:'resource/vol%2F1',label:'vol/1',current:'3',previous:'0',delta:'3'}]);
  assert.equal(usd.services.residual.delta,'1');
  assert.equal(usd.resources.residual.delta,'0');
  assert.equal(usd.projects.residual.delta,'3');
  assert.equal(report.comparisons.find(({currency}) => currency === 'JPY')?.delta,'-1');
});

test('OCI keeps the total when an account-only revision replaces detailed readings', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13'});
  f.detail('2026-12-02','oci.daily_service_cost','service/Compute','5');
  f.detail('2026-12-03','oci.daily_service_cost','service/Compute','7','2026-12-05T12:00:00.000Z');
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ready');
  assert.deepEqual(report.comparisons[0]?.services,{items:[],residual:{current:'13',previous:'10',delta:'3'}});
});

test('OCI rejects a different tenancy and first-day comparison has no fictional history', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13',account:'another-tenancy'});
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ambiguous_scope');
  assert.deepEqual(report.comparisons,[]);
  assert.equal((await loadCostChanges(f.db,{provider:'anthropic',period:'monthToDate',now:new Date('2026-12-01')})).windows,null);
});

test('an unresolved same-revision tie or a withheld day stays visible as a coverage gap', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-02',key:'same-revision',amount:'100',completeness:'partial'});
  f.reading({date:'2026-12-03',amount:'12'});
  f.reading({date:'2026-12-03',key:'jpy',currency:'JPY',amount:'0',completeness:'partial'});
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'unavailable');
  assert.deepEqual(report.gaps,[
    {currency:'JPY',currentObservedDays:0,previousObservedDays:0},
    {currency:'USD',currentObservedDays:1,previousObservedDays:0}
  ]);
});

test('a newer OCI currency partition withholds earlier currencies removed from that day', async () => {
  using f = fixture('oci');
  f.connect();
  const earlier = '2026-12-06T12:00:00.000Z';
  f.reading({date:'2026-12-02',amount:'10',observedAt:earlier});
  f.reading({date:'2026-12-02',key:'old-jpy',currency:'JPY',amount:'120',observedAt:earlier});
  f.reading({date:'2026-12-02',key:'latest-usd',amount:'11',observedAt:'2026-12-06T13:00:00.000Z'});
  f.reading({date:'2026-12-03',amount:'13'});
  f.reading({date:'2026-12-03',key:'jpy-current',currency:'JPY',amount:'130'});
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.deepEqual(report.comparisons.map(({currency,delta}) => ({currency,delta})),[{currency:'USD',delta:'2'}]);
  assert.deepEqual(report.gaps,[{currency:'JPY',currentObservedDays:1,previousObservedDays:0}]);
});

test('large OCI detail falls back to the same exact account totals and residual', async () => {
  using f = fixture('oci');
  f.connect();
  f.reading({date:'2026-12-02',amount:'10'});
  f.reading({date:'2026-12-03',amount:'13'});
  for (let i = 0; i < 40; i++) {
    const resource = 'resource/' + 'x'.repeat(950) + i;
    f.detail('2026-12-02','oci.daily_resource_cost',resource,'0');
    f.detail('2026-12-03','oci.daily_resource_cost',resource,'0');
  }
  const report = await loadCostChanges(f.db,{provider:'oci',period:'day',now});
  assert.equal(report.state,'ready');
  assert.equal(report.comparisons[0]?.delta,'3');
  assert.deepEqual(report.comparisons[0]?.resources,{items:[],residual:{current:'13',previous:'10',delta:'3'}});
});

test('a historical project rules cap withholds rather than truncates the allocation', async () => {
  using f = fixture('anthropic');
  f.connect();
  f.reading({date:'2026-12-04',amount:'12'});
  f.reading({date:'2026-12-05',amount:'15'});
  f.sql.exec(`WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 129)
    INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
    SELECT 'one','project-' || id,'Project ' || id,1,'2026-01-01T00:00:00.000Z' FROM ids`);
  const report = await loadCostChanges(f.db,{provider:'anthropic',period:'day',now});
  assert.equal(report.state,'too_many');
  assert.deepEqual(report.comparisons,[]);
  const evidence = await loadDailyCostEvidence(f.db,{
    provider:'anthropic',start:'2026-12-04',end:'2026-12-06',observedThrough:now.toISOString()
  });
  assert.equal(evidence.state,'ready');
  assert.deepEqual(evidence.rows.map(row => [row.amount,row.projects]),[['12',[]],['15',[]]]);
});

test('explicit daily evidence scope selects a single connection for the requested provider', async () => {
  using f = fixture('oci');
  f.connect();
  f.connect('two');
  f.reading({date:'2026-12-03',amount:'1'});
  f.reading({date:'2026-12-03',amount:'2',id:'two'});
  const options = {provider:'oci',start:'2026-12-03',end:'2026-12-04',observedThrough:now.toISOString()} as const;
  assert.equal((await loadDailyCostEvidence(f.db,options)).state,'ambiguous_scope');
  const scoped = await loadDailyCostEvidence(f.db,{...options,connectionId:'two'});
  assert.deepEqual(scoped.connection,{id:'two',label:'two'});
  assert.deepEqual(scoped.rows.map(row => row.amount),['2']);
  assert.equal((await loadDailyCostEvidence(f.db,{...options,connectionId:'two',provider:'anthropic'})).state,'no_connection');
});
