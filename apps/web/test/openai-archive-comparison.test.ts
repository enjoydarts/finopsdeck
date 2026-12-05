import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { OpenAiCostGroup } from '../../../packages/providers/openai/cost-breakdown.ts';
import type { DailyCostReading } from '../src/lib/server/daily-cost-evidence.ts';
import { loadOpenAiArchivedCostChanges } from '../src/lib/server/openai-archive-comparison.ts';

const windows = {previous:{start:'2026-02-01',end:'2026-02-03'},current:{start:'2026-03-01',end:'2026-03-03'}};
const dates = ['2026-02-01','2026-02-02','2026-03-01','2026-03-02'] as const;
const readAt = '2026-03-04T00:00:00.000Z';
const group = (name:string,amount:string,quantity:string|null = null):OpenAiCostGroup =>
  ({name,amount,quantity,quantityUnit:quantity === null ? null : 'tokens'});
function partition(day:string,currency:string,total:string,groups = [group('cost',total)]) {
  return {day,currency,total,groupedTotal:total,savedTotal:total,savedObservedAt:readAt,groups};
}
function ledger(day:string,currency:string,amount:string):DailyCostReading {
  return {date:day,currency,amount,chargeStart:day+'T00:00:00.000Z',
    chargeEnd:new Date(Date.parse(day)+86_400_000).toISOString(),observedAt:readAt,sourceRecordKey:day,projects:[]};
}

function fixture(partitions:ReturnType<typeof partition>[]) {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,generation,created_at,due_at)
    VALUES ('one','openai','OpenAI','connected',1,'2026-01-01',0);
    INSERT INTO credentials VALUES ('one','credential');`);
  function store(id:string,items:typeof partitions) {
    sql.prepare(`INSERT INTO openai_cost_breakdown_archives
      (id,connection_id,generation,grouping,from_day,to_day,read_at,matched_count,snapshot)
      VALUES (?,'one',1,'line_item',?,?,?,?,?)`)
      .run(id,dates[0],dates[3],id === 'selected' ? readAt : '2026-03-04T01:00:00.000Z',items.length,JSON.stringify(items));
  }
  store('selected',partitions);
  const db = {prepare:(query:string)=>({bind:(...values:SQLInputValue[])=>({
    first:()=>sql.prepare(query).get(...values) ?? null
  })})} as unknown as D1Database;
  return {db,store,sql,[Symbol.dispose]:()=>sql.close()};
}

test('matches only the two selected UTC windows, retaining signed, zero, quantity and residual evidence',async()=>{
  const priorCredit = '-0.000000000000000011',currentCharge = '0.000000000000000009';
  const usd = [
    partition(dates[0],'USD','0.999999999999999989',[group('usage','1','1'),group('credit',priorCredit)]),
    partition(dates[1],'USD','2',[group('usage','2','2')]),
    partition(dates[2],'USD','2',[group('usage','2','1')]),
    partition(dates[3],'USD','4.000000000000000009',[group('usage','4','2'),group('adjustment',currentCharge)])
  ];
  const eur = dates.map(day=>partition(day,'EUR','-0.00'));
  using f = fixture([...usd,...eur,partition('2026-02-20','USD','99')]);
  const rows = [...usd.map(row=>ledger(row.day,'USD',row.total)),...dates.map(day=>ledger(day,'EUR','0')),
    ledger('2026-02-20','USD','100')];
  const result = await loadOpenAiArchivedCostChanges(f.db,'one','selected',windows,rows,['EUR','USD'],readAt);
  assert.equal(result.state,'ready');
  assert.equal(result.summary.id,'selected');
  assert.deepEqual(result.series,[
    {state:'ready',currency:'EUR',previous:'0',current:'0',delta:'0',matched:1,
      groups:[{name:'cost',previous:'0',current:'0',delta:'0'}],other:null,residual:'0'},
    {state:'ready',currency:'USD',previous:'2.999999999999999989',current:'6.000000000000000009',
      delta:'3.00000000000000002',matched:1,other:null,residual:'0.00000000000000002',
      groups:[{name:'usage',previous:'3',current:'6',delta:'3',quantityDrivers:{
        unit:'tokens',previousQuantity:'3',currentQuantity:'3',previousAverage:'1',currentAverage:'2',
        quantityEffect:'0',averageCostEffect:'3',residual:'0'
      }}]}
  ]);
});

test('reports offsetting daily revisions and missing or duplicate readings without substituting another snapshot',async()=>{
  const usd = dates.map(day=>partition(day,'USD','0'));
  const eur = dates.map(day=>partition(day,'EUR','-1'));
  const jpy = dates.map(day=>partition(day,'JPY','-3'));
  using f = fixture([...usd,...eur.slice(1),...jpy]);
  f.store('alternative',eur);
  const rows = [...dates.map(day=>ledger(day,'EUR','-1.00')),ledger(dates[1],'EUR','-1'),
    ledger(dates[0],'USD','-0.000000000000000001'),ledger(dates[1],'USD','0.000000000000000001'),
    ledger(dates[3],'USD','0'),...dates.map(day=>ledger(day,'JPY','-3.00'))];
  const result = await loadOpenAiArchivedCostChanges(f.db,'one','selected',windows,rows,['EUR','JPY','USD'],'2026-03-05T00:00:00.000Z');
  assert.equal(result.state,'ready');
  assert.deepEqual(result.series,[
    {state:'incomplete',currency:'EUR',missingDates:[dates[0],dates[1]],changedDates:[]},
    {state:'ready',currency:'JPY',previous:'-6',current:'-6',delta:'0',matched:1,
      groups:[{name:'cost',previous:'-6',current:'-6',delta:'0'}],other:null,residual:'0'},
    {state:'incomplete',currency:'USD',missingDates:[dates[2]],changedDates:[dates[0],dates[1]]}
  ]);
});

test('refuses an unknown or future archive, overlapping or reversed windows, and retired connection generations',async()=>{
  using f = fixture(dates.map(day=>partition(day,'EUR','0')));
  const rows = dates.map(day=>ledger(day,'EUR','0'));
  const compare = (id = 'selected',cutoff = readAt,range = windows) =>
    loadOpenAiArchivedCostChanges(f.db,'one',id,range,rows,['EUR'],cutoff);
  assert.deepEqual(await compare('missing'),{state:'unavailable'});
  assert.deepEqual(await compare('selected','2026-03-03T23:59:59.999Z'),{state:'unavailable'});
  assert.deepEqual(await compare('selected',readAt,{...windows,current:windows.previous}),{state:'unavailable'});
  assert.deepEqual(await compare('selected',readAt,{current:windows.previous,previous:windows.current}),{state:'unavailable'});
  f.sql.exec("UPDATE connections SET generation=2 WHERE id='one'");
  assert.deepEqual(await compare(),{state:'unavailable'});
});

test('returns all missing dates for complete ledger windows that exceed a single 31-day archive',async()=>{
  using f = fixture([partition(dates[3],'USD','0')]);
  const range = {previous:{start:'2026-01-01',end:'2026-02-01'},current:{start:'2026-02-01',end:'2026-03-01'}};
  const rows = Array.from({length:59},(_,i)=>ledger(new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10),'USD','0'));
  const result = await loadOpenAiArchivedCostChanges(f.db,'one','selected',range,rows,['USD'],readAt);
  assert.equal(result.state,'ready');
  const series = result.series[0]!;
  assert.equal(series.state,'incomplete');
  assert.equal(series.missingDates.length,59);
  assert.equal(series.missingDates[0],'2026-01-01');
  assert.equal(series.missingDates.at(-1),'2026-02-28');
  assert.deepEqual(await loadOpenAiArchivedCostChanges(f.db,'one','selected',
    {...range,previous:{start:'2025-11-01',end:'2026-02-01'}},[],['USD'],readAt),{state:'too_many'});
});
