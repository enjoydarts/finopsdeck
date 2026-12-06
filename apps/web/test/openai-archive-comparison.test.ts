import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { OpenAiCostGroup, OpenAiCostGrouping } from '../../../packages/providers/openai/cost-breakdown.ts';
import { openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { loadCostChanges } from '../src/lib/server/cost-changes.ts';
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

type ArchiveOptions = {from?:string;to?:string;at?:string;grouping?:OpenAiCostGrouping};
function fixture(partitions:ReturnType<typeof partition>[],options:ArchiveOptions = {}) {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,generation,created_at,due_at)
    VALUES ('one','openai','OpenAI','connected',1,'2026-01-01',0);
    INSERT INTO credentials VALUES ('one','credential');`);
  function store(id:string,items:typeof partitions,{from = dates[0],to = dates[3],grouping = 'line_item',
    at = id === 'selected' ? readAt : '2026-03-04T01:00:00.000Z'}:ArchiveOptions = {}) {
    sql.prepare(`INSERT INTO openai_cost_breakdown_archives
      (id,connection_id,generation,grouping,from_day,to_day,read_at,matched_count,snapshot)
      VALUES (?,'one',1,?,?,?,?,?,?)`)
      .run(id,grouping,from,to,at,items.length,JSON.stringify(items));
  }
  store('selected',partitions,options);
  const queries:string[] = [];
  const db = {prepare:(query:string)=>({bind:(...values:SQLInputValue[])=>({
    first:()=>{queries.push(query); return sql.prepare(query).get(...values) ?? null;},
    all:()=>{queries.push(query); return {results:sql.prepare(query).all(...values)};}
  })})} as unknown as D1Database;
  return {db,store,sql,queries,[Symbol.dispose]:()=>sql.close()};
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
  assert.equal('previousSummary' in result,false);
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

test('Costs gives a matching archive no comparison while its dated ledger receipt is immature',async()=>{
  const previous='2026-02-01';
  const current='2026-03-01';
  const cutoff='2026-03-03T00:00:00.000Z';
  const early='2026-03-02T12:00:00.000Z';
  const priorAt='2026-02-03T00:00:00.000Z';
  using f=fixture([{...partition(previous,'USD','0'),savedObservedAt:priorAt},
    {...partition(current,'USD','9'),savedObservedAt:early}],{from:previous,to:current,at:early});
  const receipt=f.sql.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,charge_period_end,
      reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES ('one',?,'openai/1','provider_api',?,'USD',?,?,?,'openai.daily_cost','daily','account','complete',?)`);
  const save=(date:string,key:string,amount:string,at:string)=>{
    const {chargeStart,chargeEnd}=ledger(date,'USD',amount);
    receipt.run(key,openaiOrganizationCostRef,chargeStart,chargeEnd,amount,at);
  };
  save(previous,'prior','0',priorAt);
  save(current,'early','9',early);
  const read=()=>loadCostChanges(f.db,{provider:'openai',period:'monthToDate',now:new Date(cutoff),connectionId:'one',
    openAiArchiveId:'selected'});
  const withheld=await read();
  assert.equal(withheld.state,'unavailable');
  assert.deepEqual('openAiArchive' in withheld && withheld.openAiArchive,{state:'unavailable'});

  save(current,'mature','9',cutoff);
  const ready=await read();
  assert.equal(ready.state,'ready');
  assert.equal(ready.comparisons[0]?.current,'9');
  const archive='openAiArchive' in ready && ready.openAiArchive;
  assert.ok(archive && archive.state==='ready');
  assert.equal(archive.series[0]?.state,'ready');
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

test('compares two closed calendar months from their assigned archives with exact native totals and quantity drivers',async()=>{
  const range = {previous:{start:'2026-01-01',end:'2026-02-01'},current:{start:'2026-02-01',end:'2026-03-01'}};
  const january = Array.from({length:31},(_,i)=>'2026-01-'+String(i+1).padStart(2,'0'));
  const february = Array.from({length:28},(_,i)=>'2026-02-'+String(i+1).padStart(2,'0'));
  const previous = january.map(day=>partition(day,'USD','2',[group('usage','2','2')]));
  const current = february.map(day=>partition(day,'USD','3',[group('usage','3','1')]));
  previous[30] = partition(january[30]!,'USD','1.999999999999999989',[group('usage','2','2'),group('credit','-0.000000000000000011')]);
  current[0] = partition(february[0]!,'USD','3.000000000000000009',[group('usage','3','1'),group('adjustment','0.000000000000000009')]);
  const previousEur = january.map(day=>partition(day,'EUR','0.00'));
  const currentEur = february.map(day=>partition(day,'EUR','-1'));
  using f = fixture([...current,...currentEur],{from:february[0],to:february.at(-1)});
  f.store('previous',[...previous,...previousEur],{from:january[0],to:january.at(-1),at:readAt});
  const rows = [...previous,...previousEur,...current,...currentEur].map(r=>ledger(r.day,r.currency,r.total));
  const compare = (current:string,previous:string)=>
    loadOpenAiArchivedCostChanges(f.db,'one',current,range,rows,['USD','EUR'],readAt,previous);
  const result = await compare('selected','previous');
  assert.equal(f.queries.length,1);
  assert.equal(result.state,'ready');
  assert.equal(result.summary.id,'selected');
  assert.equal(result.previousSummary?.id,'previous');
  assert.deepEqual(result.series,[
    {state:'ready',currency:'EUR',previous:'0',current:'-28',delta:'-28',matched:1,
      groups:[{name:'cost',previous:'0',current:'-28',delta:'-28'}],other:null,residual:'0'},
    {state:'ready',currency:'USD',previous:'61.999999999999999989',current:'84.000000000000000009',
      delta:'22.00000000000000002',matched:1,other:null,residual:'0.00000000000000002',
      groups:[{name:'usage',previous:'62',current:'84',delta:'22',quantityDrivers:{unit:'tokens',
        previousQuantity:'62',currentQuantity:'28',previousAverage:'1',currentAverage:'3',
        quantityEffect:'-34',averageCostEffect:'56',residual:'0'}}]}
  ]);
  const swapped = await compare('previous','selected');
  assert.equal(swapped.state,'ready');
  assert.deepEqual(swapped.series,['EUR','USD'].map(currency=>({state:'incomplete',currency,
    missingDates:[...january,...february],changedDates:[]})));
});

test('uses each assigned partition exclusively even if the other archive contains the missing or revised day',async()=>{
  const correct = dates.map(day=>partition(day,'USD','1'));
  using f = fixture([correct[0]!,correct[1]!,partition(dates[2],'USD','1.000000000000000001')]);
  f.store('previous',[partition(dates[0],'USD','0.999999999999999999'),correct[2]!,correct[3]!]);
  const rows = correct.map(r=>ledger(r.day,r.currency,r.total));
  const result = await loadOpenAiArchivedCostChanges(f.db,'one','selected',windows,rows,['USD'],
    '2026-03-05T00:00:00.000Z','previous');
  assert.equal(result.state,'ready');
  assert.deepEqual(result.series,[{state:'incomplete',currency:'USD',
    missingDates:[dates[1],dates[3]],changedDates:[dates[0],dates[2]]}]);
});

test('requires both authorized, valid, distinct archives before reporting a grouping mismatch',async()=>{
  const items = dates.map(day=>partition(day,'USD','0'));
  using f = fixture(items);
  f.store('previous',items,{grouping:'project_id'});
  const rows = items.map(r=>ledger(r.day,r.currency,r.total));
  const cutoff = '2026-03-05T00:00:00.000Z';
  const compare = (current = 'selected',previous = 'previous',asOf = cutoff)=>
    loadOpenAiArchivedCostChanges(f.db,'one',current,windows,rows,['USD'],asOf,previous);
  assert.deepEqual(await compare(),{state:'different_grouping'});
  assert.deepEqual(await compare('previous','selected'),{state:'different_grouping'});
  for (const [current,previous] of [['selected','absent'],['absent','previous'],['selected','selected']]) {
    assert.deepEqual(await compare(current,previous),{state:'unavailable'});
  }
  assert.deepEqual(await compare('selected','previous',readAt),{state:'unavailable'});
  assert.deepEqual(await compare('previous','selected',readAt),{state:'unavailable'});
  f.sql.exec(`INSERT INTO connections (id,provider_id,label,status,generation,created_at,due_at)
    VALUES ('other','openai','Other','connected',1,'2026-01-01',0);
    INSERT INTO credentials VALUES ('other','credential');`);
  for (const damage of ["UPDATE openai_cost_breakdown_archives SET connection_id='other' WHERE id='previous'",
    "UPDATE openai_cost_breakdown_archives SET generation=0 WHERE id='previous'",
    "UPDATE openai_cost_breakdown_archives SET snapshot='[]' WHERE id='previous'",
    "UPDATE openai_cost_breakdown_archives SET snapshot='[]' WHERE id='selected'",
    "UPDATE connections SET status='paused' WHERE id='one'", "DELETE FROM credentials WHERE connection_id='one'"]) {
    f.sql.exec('SAVEPOINT damage');
    f.sql.exec(damage);
    assert.deepEqual(await compare(),{state:'unavailable'});
    f.sql.exec('ROLLBACK TO damage; RELEASE damage');
  }
});
