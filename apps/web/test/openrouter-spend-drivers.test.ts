import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { getCostChangeWindows } from '../../../packages/pricing/src/cost-changes.ts';
import { loadOpenRouterSpendDrivers as load } from '../src/lib/server/openrouter-spend-drivers.ts';
import { openRouterActivityMetric, openRouterActivitySourceRef, openRouterWithdrawal } from '../src/lib/server/openrouter-activity-evidence.ts';

const previous = '2026-12-01';
const current = '2026-12-02';
const at = '2026-12-03T09:00:00.000Z';
const later = '2026-12-03T10:00:00.000Z';
const now = new Date('2026-12-03T15:00:00.000Z');
const day = 86_400_000;
const windows = getCostChangeWindows('day',now)!;
const startOf = (date:string) => date + 'T00:00:00.000Z';
const endOf = (date:string) => new Date(Date.parse(date)+day).toISOString();

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const base = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(base).filter(file=>file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,base),'utf8'));
  }
  const connect = sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,'openrouter',?,'connected','2026-01-01',0)`);
  connect.run('one','One');
  connect.run('two','Two');
  let reads = 0;
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),all:async()=> {
      reads++;
      return {results:sql.prepare(query).all(...args)};
    }};
  }
  const db = {prepare} as unknown as D1Database;
  const save = (date:string,amount:string,observedAt=at,connection='one') => {
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
      .run(connection,JSON.stringify([openRouterActivityMetric,'account','USD',startOf(date),endOf(date)]),
        openRouterActivitySourceRef,startOf(date),endOf(date),amount,openRouterActivityMetric,observedAt);
    sql.prepare(`INSERT OR REPLACE INTO openrouter_activity_receipts(connection_id,charge_date,observed_at,credit_amount)
      VALUES (?,?,?,?)`).run(connection,date,observedAt,amount);
    return {date,amount,observedAt,currency:'USD'};
  };
  const withdraw = (date:string,observedAt=later) => sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,
    mapping_version,source_type,source_ref,billing_currency,charge_period_start,charge_period_end,metric_id,grain,scope,
    completeness,observed_at) VALUES (?,?,?,'provider_api',?,'USD',?,?,?,'daily','account','unknown',?)`)
    .run('one',JSON.stringify([openRouterWithdrawal,date]),openRouterWithdrawal,openRouterActivitySourceRef,
      startOf(date),endOf(date),openRouterActivityMetric,observedAt);
  const metric = (date:string,name:string,value:string,options: {
    observedAt?:string;connection?:string;reportedDate?:string;completeness?:string;periodEnd?:string
  } = {}) => sql.prepare(`INSERT INTO observations(connection_id,metric_id,resource_id,unit,kind,value,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end,reported_date)
    VALUES (?,?,'account',?,'period_total',?,'','api','actual','account',?,?,?, ?,?)`)
    .run(options.connection ?? 'one','openrouter.daily_'+name,name === 'requests' ? 'requests' : 'tokens',value,
      options.completeness ?? 'complete',options.observedAt ?? at,startOf(date),options.periodEnd ?? endOf(date),
      options.reportedDate ?? null);
  const measure = (date:string,requests:string,prompt:string,completion:string) => {
    metric(date,'requests',requests);
    metric(date,'prompt_tokens',prompt);
    metric(date,'completion_tokens',completion);
  };
  return {db,save,withdraw,metric,measure,get reads(){return reads;},[Symbol.dispose]:()=>sql.close()};
}

test('OpenRouter attributes the exact receipt delta using each period’s aggregate request and combined token quantities',async () => {
  using f = fixture();
  const receipts = [f.save(current,'5'),f.save(previous,'2')];
  f.measure(previous,'3','2400','600');
  f.measure(current,'5','3500','1500');
  const result = await load(f.db,'one',windows,receipts,now);
  const expected = {
    previousUnitCost:'0.666666666666666667',currentUnitCost:'1',volumeEffect:'1.333333333333333333',
    unitCostEffect:'1.666666666666666667',residual:'0'
  };
  assert.deepEqual(result,{state:'ready',
    requests:{state:'ready',previousQuantity:'3',currentQuantity:'5',...expected},
    tokens:{state:'ready',previousQuantity:'3000',currentQuantity:'5000',...expected}});
  assert.equal(f.reads,1);
});

test('OpenRouter rounds effects once to half even, and returns the signed difference needed for exact reconciliation',async () => {
  using f = fixture();
  const receipts = [f.save(previous,'0.000000000000000003'),f.save(current,'0.000000000000000004')];
  f.measure(previous,'2','0','0');
  f.measure(current,'3','0','0');
  assert.deepEqual(await load(f.db,'one',windows,receipts,now),{state:'ready',
    requests:{state:'ready',previousQuantity:'2',currentQuantity:'3',previousUnitCost:'0.000000000000000002',
      currentUnitCost:'0.000000000000000001',volumeEffect:'0.000000000000000002',unitCostEffect:'0',
      residual:'-0.000000000000000001'},
    tokens:{state:'zero_quantity',previousQuantity:'0',currentQuantity:'0'}});
});

test('OpenRouter preserves exact counts and the original delta beyond the 36-place ratio cap',async () => {
  using f = fixture();
  const receipts = [f.save(previous,'0'),f.save(current,'0.0000000000000000000000000000000000000001')];
  f.measure(previous,'9007199254740993','1','0');
  f.measure(current,'9007199254740994','0','1');
  assert.deepEqual(await load(f.db,'one',windows,receipts,now),{state:'ready',
    requests:{state:'ready',previousQuantity:'9007199254740993',currentQuantity:'9007199254740994',
      previousUnitCost:'0',currentUnitCost:'0',volumeEffect:'0',unitCostEffect:'0',
      residual:'0.0000000000000000000000000000000000000001'},
    tokens:{state:'ready',previousQuantity:'1',currentQuantity:'1',previousUnitCost:'0',
      currentUnitCost:'0',volumeEffect:'0',unitCostEffect:'0',
      residual:'0.0000000000000000000000000000000000000001'}});
});

test('OpenRouter rejects an adjustment even if the rest of the window leaves positive spend',async () => {
  using f = fixture();
  const receipts = [f.save(previous,'-0.01'),f.save(current,'8')];
  assert.deepEqual(await load(f.db,'one',windows,receipts,now),{state:'adjustment'});
});

test('OpenRouter requires all compared receipts to match the current account, original amount, currency and observation',async () => {
  using f = fixture();
  const old = f.save(previous,'2');
  const newer = f.save(current,'5');
  const run = (receipts=[old,newer], connection='one') => load(f.db,connection,windows,receipts,now);
  assert.deepEqual(await run([old]),{state:'unavailable'});
  assert.deepEqual(await run([old,old,newer]),{state:'unavailable'});
  assert.deepEqual(await run([old,{...newer,amount:'5.01'}]),{state:'unavailable'});
  assert.deepEqual(await run([old,{...newer,currency:'EUR'}]),{state:'unavailable'});
  assert.deepEqual(await run(undefined,'two'),{state:'unavailable'});
  f.save(current,'5',later);
  assert.deepEqual(await run(),{state:'unavailable'});
  f.withdraw(previous);
  assert.deepEqual(await run([old,{...newer,observedAt:later}]),{state:'unavailable'});
});

test('OpenRouter requires receipts after each closed UTC day and through the report clock',async () => {
  using f = fixture();
  const old = f.save(previous,'2');
  for (const observedAt of ['2026-12-02T23:59:59.999Z','2026-12-03T15:00:00.001Z']) {
    const early = f.save(current,'5',observedAt);
    assert.deepEqual(await load(f.db,'one',windows,[old,early],now),{state:'unavailable'});
  }
  const boundary = f.save(current,'5','2026-12-03T00:00:00.000Z');
  assert.deepEqual(await load(f.db,'one',windows,[old,boundary],now),
    {state:'ready',requests:{state:'missing_quantity'},tokens:{state:'missing_quantity'}});
});

test('OpenRouter isolates missing, duplicate, partial, stale and other-account quantities by axis',async () => {
  using f = fixture();
  const old = f.save(previous,'0');
  const latest = f.save(current,'5',later);
  f.measure(previous,'4','3','5');
  f.measure(current,'19','20','40');
  f.metric(current,'requests','100',{connection:'two',observedAt:later});
  f.metric(current,'prompt_tokens','4',{observedAt:later});
  f.metric(current,'completion_tokens','6',{observedAt:later,completeness:'partial'});
  f.metric(current,'completion_tokens','8',{observedAt:later,periodEnd:'2026-12-02T22:00:00.000Z'});
  const run = () => load(f.db,'one',windows,[old,latest],now);
  const missing = {state:'missing_quantity'};
  assert.deepEqual(await run(),{state:'ready',requests:missing,tokens:missing});
  f.metric(current,'completion_tokens','1',{observedAt:later,reportedDate:current});
  assert.deepEqual(await run(),{state:'ready',requests:missing,
    tokens:{state:'ready',previousQuantity:'8',currentQuantity:'5',previousUnitCost:'0',currentUnitCost:'1000',
      volumeEffect:'0',unitCostEffect:'5',residual:'0'}});
  f.metric(current,'completion_tokens','1',{observedAt:later,reportedDate:previous});
  f.metric(current,'requests','0',{observedAt:later});
  assert.deepEqual(await run(),{state:'ready',requests:{state:'zero_quantity',previousQuantity:'4',currentQuantity:'0'},
    tokens:missing});
});

test('OpenRouter accepts absent or matching reported dates and rejects contradictory quantity dates',async () => {
  using f = fixture();
  const receipts = [f.save(previous,'2'),f.save(current,'2')];
  f.metric(previous,'requests','1');
  f.metric(current,'requests','1',{reportedDate:previous});
  f.metric(previous,'prompt_tokens','1',{reportedDate:previous});
  f.metric(previous,'completion_tokens','0');
  f.metric(current,'prompt_tokens','1',{reportedDate:current});
  f.metric(current,'completion_tokens','0');
  const expected = {state:'ready',requests:{state:'missing_quantity'},
    tokens:{state:'ready',previousQuantity:'1',currentQuantity:'1',previousUnitCost:'2000',currentUnitCost:'2000',
      volumeEffect:'0',unitCostEffect:'0',residual:'0'}};
  assert.deepEqual(await load(f.db,'one',windows,receipts,now),expected);
  f.metric(current,'requests','1',{reportedDate:current});
  assert.deepEqual(await load(f.db,'one',windows,receipts,now),expected);
});

test('OpenRouter reads disjoint month-to-date windows and bounds a 62-day comparison to one query',async () => {
  using f = fixture();
  const monthToDate = getCostChangeWindows('monthToDate',now)!;
  const receipts = ['2026-11-01','2026-11-02','2026-12-01','2026-12-02'].map(date=> {
    f.measure(date,'2','0','0');
    return f.save(date,'3');
  });
  const unselected = f.save('2026-11-15','-999');
  const partial = await load(f.db,'one',monthToDate,[unselected,...receipts],now);
  assert.deepEqual(partial,{state:'ready',requests:{state:'ready',previousQuantity:'4',currentQuantity:'4',
    previousUnitCost:'1.5',currentUnitCost:'1.5',volumeEffect:'0',unitCostEffect:'0',residual:'0'},
    tokens:{state:'zero_quantity',previousQuantity:'0',currentQuantity:'0'}});
  const dates = Array.from({length:62},(_,index)=>new Date(Date.parse('2026-07-01') + index*day).toISOString().slice(0,10));
  const closedMonth = getCostChangeWindows('month',new Date('2026-09-15'))!;
  const all = dates.map(date=>f.save(date,'0'));
  const reads = f.reads;
  assert.deepEqual(await load(f.db,'one',closedMonth,all,now),
    {state:'ready',requests:{state:'missing_quantity'},tokens:{state:'missing_quantity'}});
  assert.equal(f.reads,reads+1);
  assert.deepEqual(await load(f.db,'one',closedMonth,[...all,unselected],now),{state:'too_many'});
  assert.deepEqual(await load(f.db,'one',{...closedMonth,previous:{start:'2026-06-30',end:'2026-08-01'}},all,now),
    {state:'too_many'});
  assert.equal(f.reads,reads+1);
});

test('OpenRouter derives recurring effects at the original daily precision after the period totals simplify',async () => {
  using f = fixture();
  const monthToDate = getCostChangeWindows('monthToDate',now)!;
  const receipts = [
    f.save('2026-11-01','0.000000000000000000001'),
    f.save('2026-11-02','0.999999999999999999999'),
    f.save(previous,'0'),
    f.save(current,'0')
  ];
  f.measure('2026-11-01','1','0','0');
  f.measure('2026-11-02','2','0','0');
  f.measure(previous,'1','0','0');
  f.measure(current,'0','0','0');
  assert.deepEqual(await load(f.db,'one',monthToDate,receipts,now),{state:'ready',
    requests:{state:'ready',previousQuantity:'3',currentQuantity:'1',
      previousUnitCost:'0.333333333333333333333',currentUnitCost:'0',
      volumeEffect:'-0.666666666666666666667',unitCostEffect:'-0.333333333333333333333',residual:'0'},
    tokens:{state:'zero_quantity',previousQuantity:'0',currentQuantity:'0'}});
});

test('OpenRouter can reconcile very large opposing effects at the exact spend precision',async () => {
  using f = fixture();
  const monthToDate = getCostChangeWindows('monthToDate',now)!;
  const large = '1' + '0'.repeat(225);
  const tiny = '0.' + '0'.repeat(225) + '1';
  const requests = '2' + '0'.repeat(225);
  const effect = '1' + '9'.repeat(225) + '0'.repeat(225);
  const receipts = [
    f.save('2026-11-01',large),f.save('2026-11-02','0'),f.save(previous,large),f.save(current,tiny)
  ];
  f.measure('2026-11-01','1','0','0');
  f.measure('2026-11-02','0','0','0');
  f.measure(previous,requests,'0','0');
  f.measure(current,'0','0','0');
  assert.deepEqual(await load(f.db,'one',monthToDate,receipts,now),{state:'ready',
    requests:{state:'ready',previousQuantity:'1',currentQuantity:requests,
      previousUnitCost:large,currentUnitCost:'0.5',volumeEffect:effect,unitCostEffect:'-'+effect,residual:tiny},
    tokens:{state:'zero_quantity',previousQuantity:'0',currentQuantity:'0'}});
});
