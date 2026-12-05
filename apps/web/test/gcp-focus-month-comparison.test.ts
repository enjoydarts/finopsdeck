import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {createToken} from '../../../packages/core/src/security.ts';
import {gcpFocusArchive} from '../src/lib/server/gcp-billing-imports.ts';
import {loadGcpFocusMonthComparison} from '../src/lib/server/gcp-focus-month-comparison.ts';

const accountId='123456-ABCDEF-123456';
const alternateAccountId='000000-AAAAAA-999999';
const now='2027-03-01T12:00:00Z';
const origin='https://admin.example';

function fixture() {
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0084_gcp_focus_imports.sql',import.meta.url),'utf8'));
  const reads:{query:string;args:SQLInputValue[];rows:unknown[]}[]=[];
  function prepare(query:string,args:SQLInputValue[] = []) {
    const statement=sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[])=>prepare(query,values),
      first:async ()=>{
        const row=statement.get(...args) ?? null;
        reads.push({query,args,rows:row ? [row] : []});
        return row;
      },
      run:async ()=>({meta:statement.run(...args)}),
      all:async ()=>{
        const rows=statement.all(...args);
        reads.push({query,args,rows});
        return {results:rows};
      }
    };
  }
  const db={prepare} as unknown as D1Database;
  const key=createToken();
  async function save(invoiceMonth:string,capturedAt:string,rows:Record<string,unknown>[]=[{}],account=accountId) {
    const start=new Date(invoiceMonth+'-01T00:00:00Z');
    const end=new Date(start);
    end.setUTCMonth(start.getUTCMonth()+1);
    const text=rows.map(row=>JSON.stringify({
      BillingAccountId:account,BillingAccountType:null,BillingPeriodStart:start.toISOString(),BillingPeriodEnd:end.toISOString(),
      BillingCurrency:'USD',ChargeCategory:'Usage',ChargeClass:null,ChargePeriodStart:null,ChargePeriodEnd:null,
      ServiceName:'Compute Engine',ResourceId:'//compute.googleapis.com/projects/a/instances/one',SubAccountId:'source-project-a',
      BilledCost:'0',EffectiveCost:'0',ContractedCost:'0',ListCost:'0',x_ExportTime:start.toISOString(),...row
    })).join('\n');
    const preview=await gcpFocusArchive.preview(db,key,origin,{parts:[{name:'data.ndjson',text}],accountId:account,
      invoiceMonth,capturedAt,expectedRows:rows.length},now);
    if (preview.state!=='ready') assert.fail(JSON.stringify(preview));
    const result=await gcpFocusArchive.confirm(db,key,origin,preview.preview.token,now);
    if (result.state!=='saved') assert.fail(JSON.stringify(result));
    return result.id;
  }
  return {db,sql,reads,save,load:(id:string)=>loadGcpFocusMonthComparison(db,id),
    undo:(id:string)=>gcpFocusArchive.undo(db,id,now),[Symbol.dispose]:()=>sql.close()};
}

test('compares exact original-currency axes and attributes signed billed amounts in one indexed read',async ()=>{
  using f=fixture();
  const previous=await f.save('2026-12','2027-01-01T00:00:00.000000Z',[
    {BilledCost:'9007199254740993.000000009',EffectiveCost:'2',ContractedCost:null,ListCost:'8'},
    {BillingCurrency:'EUR'}, {BillingCurrency:'JPY'}
  ]);
  const adjustment={BilledCost:'-1',ChargeCategory:'Adjustment',ChargeClass:'Correction',ServiceName:null,
    ResourceId:null,SubAccountId:null,ChargePeriodStart:'2026-12-31T23:00:00Z',ChargePeriodEnd:'2027-01-01T00:00:00Z'};
  const current=await f.save('2027-01','2027-02-01T00:00:00.000001Z',[
    {BilledCost:'9007199254740993.000000008',EffectiveCost:'1',ContractedCost:'5',ListCost:'9'},
    adjustment, adjustment,
    {BilledCost:'0.5',EffectiveCost:'0.1',ChargeCategory:'Tax',ServiceName:'',ResourceId:' ',SubAccountId:null},
    {BilledCost:'0.25',ChargeCategory:'Adjustment',ServiceName:'Compute Engine',SubAccountId:'source-project-b',
      x_Project:{Id:'project-not-from-sub-account'}},
    {BillingCurrency:'CAD'},{BillingCurrency:'JPY'}
  ]);
  f.reads.length=0;
  const result=await f.load(current);
  assert.equal(result?.state,'ready');
  assert.equal(result?.accountId,accountId);
  assert.deepEqual(result?.current,{id:current,invoiceMonth:'202701',capturedAt:'2027-02-01T00:00:00.000001Z'});
  assert.deepEqual(result?.previous,{id:previous,invoiceMonth:'202612',capturedAt:'2027-01-01T00:00:00.000000Z'});
  assert.equal(f.reads.length,1);
  const read=f.reads[0]!;
  const plan=f.sql.prepare('EXPLAIN QUERY PLAN '+read.query).all(...read.args);
  assert.ok(plan.filter(row=>String(row.detail).includes('gcp_focus_current')).length>=2);
  assert.deepEqual(result?.gaps,[{currency:'CAD',missing:'previous'},{currency:'EUR',missing:'current'}]);
  assert.deepEqual(result?.comparisons.map(row=>[row.currency,row.billed.delta]),[['JPY','0'],['USD','-1.250000001']]);
  const usd=result?.comparisons[1];
  assert.deepEqual([usd?.billed,usd?.effective,usd?.contracted,usd?.list],[
    {current:'9007199254740991.750000008',previous:'9007199254740993.000000009',delta:'-1.250000001'},
    {current:'1.1',previous:'2',delta:'-0.9'},
    {current:'5',previous:null,delta:null},
    {current:'9',previous:'8',delta:'1'}
  ]);
  assert.deepEqual(usd?.categories?.items.map(row=>[row.id,row.delta]),[
    ['Correction','-2'],['Tax','0.5'],['Adjustment','0.25'],['Usage','-0.000000001']
  ]);
  for (const dimension of [usd?.services,usd?.resources,usd?.projects]) {
    assert.deepEqual(dimension?.unattributed,{current:'-1.5',previous:'0',delta:'-1.5'});
  }
  assert.deepEqual(usd?.projects?.items.map(row=>[row.label,row.delta]),[
    ['source-project-b','0.25'],['source-project-a','-0.000000001']
  ]);
});

test('uses the latest active adjacent capture for the exact account and restores prior versions after undo',async ()=>{
  using f=fixture();
  await f.save('2023-12','2024-01-02T00:00:00Z');
  await f.save('2024-01','2024-02-02T00:00:00Z',[{}],alternateAccountId);
  const early=await f.save('2024-02','2024-02-29T23:59:59.999999Z');
  const current=await f.save('2024-02','2024-03-01T00:00:00.000000Z');
  assert.equal(await f.load(early),null);
  assert.equal((await f.load(current))?.state,'missing_previous');
  const premature=await f.save('2024-01','2024-01-31T23:59:59.999999Z');
  const awaitingPrior=await f.load(current);
  assert.deepEqual([awaitingPrior?.state,awaitingPrior?.previous?.id,awaitingPrior?.comparisons],['previous_open',premature,[]]);
  const previous=await f.save('2024-01','2024-02-01T00:00:00.000000Z');
  const newerPrevious=await f.save('2024-01','2024-02-01T00:00:00.000001Z',[{BilledCost:'1'}]);
  assert.equal((await f.load(current))?.previous?.id,newerPrevious);
  assert.equal(await f.undo(newerPrevious),true);
  assert.equal((await f.load(current))?.previous?.id,previous);
  assert.equal(await f.undo(current),true);
  assert.equal(await f.load(current),null);
  const restored=await f.load(early);
  assert.deepEqual([restored?.state,restored?.comparisons],['current_open',[]]);
});

test('leaves deltas and drivers unavailable only for axes with incomplete or inconsistent amounts',async ()=>{
  using f=fixture();
  await f.save('2024-01','2024-02-01T00:00:00Z',[
    {BilledCost:'1',EffectiveCost:'1',ContractedCost:null,ListCost:null},{BillingCurrency:'EUR',BilledCost:'1'}
  ]);
  const id=await f.save('2024-02','2024-03-01T00:00:00Z',[
    {BilledCost:'2',EffectiveCost:'3',ContractedCost:'0',ListCost:'5'},
    {BilledCost:null,EffectiveCost:'4',ContractedCost:'0',ListCost:null},
    {BillingCurrency:'EUR',BilledCost:'2'}
  ]);
  f.sql.prepare("UPDATE gcp_focus_batches SET report=json_set(report,'$.totals[0].billed','3') WHERE id=?").run(id);
  const result=await f.load(id);
  assert.equal(result?.state,'ready');
  assert.deepEqual(result?.comparisons[0]?.billed,{current:null,previous:'1',delta:null});
  assert.equal(result?.comparisons[0]?.categories,null);
  const usd=result?.comparisons[1];
  assert.deepEqual([usd?.billed,usd?.effective,usd?.contracted,usd?.list],[
    {current:null,previous:'1',delta:null},{current:'7',previous:'1',delta:'6'},
    {current:'0',previous:null,delta:null},{current:null,previous:null,delta:null}
  ]);
  assert.deepEqual([usd?.categories,usd?.services,usd?.resources,usd?.projects],[null,null,null,null]);
});

test('preserves the signed remainder beyond the first twelve dimension contributors',async ()=>{
  using f=fixture();
  const drivers=Array.from({length:15},(_,i)=>({
    ServiceName:'service-'+i,ResourceId:'resource-'+i,SubAccountId:'project-'+i
  }));
  await f.save('2024-01','2024-02-01T00:00:00Z',drivers.map(row=>({...row,BilledCost:'1'})));
  const id=await f.save('2024-02','2024-03-01T00:00:00Z',drivers.map((row,i)=>({...row,BilledCost:String(-i)})));
  const usd=(await f.load(id))?.comparisons[0];
  assert.deepEqual(usd?.billed,{current:'-105',previous:'15',delta:'-120'});
  for (const dimension of [usd?.services,usd?.resources,usd?.projects]) {
    assert.equal(dimension?.items.length,12);
    assert.equal(dimension?.items[0]?.delta,'-15');
    assert.equal(dimension?.items[11]?.delta,'-4');
    assert.deepEqual(dimension?.other,{count:3,current:'-3',previous:'3',delta:'-6'});
  }
});

test('bounds the union of original currencies without returning a partial comparison',async ()=>{
  using f=fixture();
  const currencies=Intl.supportedValuesOf('currency').slice(0,65);
  const rows=(codes:string[])=>codes.map(BillingCurrency=>({BillingCurrency}));
  await f.save('2024-01','2024-02-01T00:00:00Z',rows(currencies.slice(0,32)));
  const bounded=await f.save('2024-02','2024-03-01T00:00:00Z',rows(currencies.slice(31,64)));
  const ready=await f.load(bounded);
  assert.deepEqual([ready?.state,ready?.comparisons.length,ready?.gaps.length],['ready',1,63]);
  const overflowing=await f.save('2024-02','2024-03-02T00:00:00Z',rows(currencies.slice(31)));
  const refused=await f.load(overflowing);
  assert.deepEqual([refused?.state,refused?.comparisons,refused?.gaps],['too_many_currencies',[],[]]);
});

test('holds back a comparison when the archive row count cannot be established',async ()=>{
  using f=fixture();
  await f.save('2024-01','2024-02-01T00:00:00Z');
  const id=await f.save('2024-02','2024-03-01T00:00:00Z');
  f.sql.prepare('UPDATE gcp_focus_batches SET row_count=2 WHERE id=?').run(id);
  const missing=await f.load(id);
  assert.deepEqual([missing?.state,missing?.comparisons,missing?.gaps],['uncertain',[],[]]);
  const oversized=JSON.stringify(Array.from({length:1001},()=>({currency:'USD',billed:'1'})));
  f.sql.prepare("UPDATE gcp_focus_batches SET row_count=1000,report=json_set(report,'$.rows',json(?)) WHERE id=?").run(oversized,id);
  const exceeded=await f.load(id);
  assert.deepEqual([exceeded?.state,exceeded?.comparisons,exceeded?.gaps],['uncertain',[],[]]);
});
