import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import test from 'node:test';
import type {AwsFocusRow} from '../src/lib/server/aws-focus-format.ts';
import {loadAwsFocusMonthComparison as compare} from '../src/lib/server/aws-focus-month-comparison.ts';
const arn='arn:aws:bcm-data-exports:us-east-1:000000000001:export/example-00000000-0000-0000-0000-000000000001';
const oct={id:'00000000-0000-4000-8000-000000000001',month:'2026-10',end:'2026-11-01T00:00:00Z',executionId:'oct'};
const nov={id:'00000000-0000-4000-8000-000000000002',month:'2026-11',end:'2026-12-01T00:00:00Z',executionId:'nov'};
const query='SELECT BillingAccountId, BillingCurrency, BilledCost FROM FOCUS_1_2_AWS';
const payer='000000000001';

function row(period:typeof oct,billed:string,override:Partial<AwsFocusRow>={}):AwsFocusRow{
  return {file:'example-00001.csv.gz',row:2,billingAccountId:payer,subAccountId:null,currency:'USD',
    billingStart:period.month+'-01T00:00:00Z',billingEnd:period.end,chargeStart:period.month+'-01T00:00:00Z',chargeEnd:period.end,
    service:'Amazon S3',resourceId:'bucket',invoiceId:null,invoiceIssuerName:null,
    chargeCategory:'Usage',chargeClass:null,billed,effective:'0',contracted:'0',list:'0',...override};
}

function proof(period:typeof oct,created=period.end,statement=query,exportArn=arn) {
  return JSON.stringify({ExecutionId:period.executionId,
    ExecutionStatus:{StatusCode:'DELIVERY_SUCCESS',CreatedAt:created,CompletedAt:'2026-12-02T00:00:00+00:00'},
    Export:{ExportArn:exportArn,DataQuery:{QueryStatement:statement,TableConfigurations:{}}}});
}

function fixture(){
  const raw=new DatabaseSync(':memory:');
  raw.exec(readFileSync(new URL('../../../packages/db/migrations/0071_aws_focus_imports.sql',import.meta.url),'utf8'));
  let reads=0;
  const db={prepare(sql:string){
    return {bind(...args:SQLInputValue[]){
      return {async all(){reads++; return {results:raw.prepare(sql).all(Object.fromEntries(args.map((v,i)=>[String(i+1),v])))};}};
    }};
  }} as unknown as D1Database;
  function save(period:typeof oct,rows:AwsFocusRow[],exportArn=arn) {
    raw.prepare(`INSERT INTO aws_focus_batches(id,export_arn,billing_month,execution_id,data_version,created_at,row_count,source_hash,source_manifest,source_parts,report)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(period.id,exportArn,period.month,period.executionId,'1.2','2026-12-03T00:00:00.000Z',
        rows.length,'digest','{}','[]',JSON.stringify({rows}));
  }
  return {raw,db,save,get reads(){return reads;},[Symbol.dispose]:()=>raw.close()};
}

test('compares current and previous receipts with exact original-currency costs and signed attributable rows',async()=>{
  using f=fixture();
  f.save(oct,[row(oct,'9007199254740993.00000001',{effective:'1',contracted:'2',list:'3'}),
    row(oct,'0',{currency:'EUR'})]);
  f.save(nov,[row(nov,'9007199254740994',{effective:'10',contracted:'12',list:'20'}),
    row(nov,'-0.5',{resourceId:null,chargeCategory:'Credit'}),
    row(nov,'-0.5',{resourceId:null,chargeCategory:'Adjustment',chargeClass:'Correction'}),
    row(nov,'0',{currency:'JPY'})]);
  const actual=await compare(f.db,[nov.id,oct.id],[proof(oct),proof(nov)]);
  assert.equal(f.reads,1);
  assert.equal(actual.state,'ready');
  assert.equal(actual.billingAccountId,payer);
  assert.deepEqual([actual.current.id,actual.previous.id],[nov.id,oct.id]);
  assert.deepEqual(actual.gaps,[{currency:'EUR',missing:'current'},{currency:'JPY',missing:'previous'}]);
  assert.equal(actual.comparisons.length,1);
  const usd=actual.comparisons[0]!;
  assert.equal(usd.currency,'USD');
  assert.deepEqual(usd.billed,{current:'9007199254740993',previous:'9007199254740993.00000001',delta:'-0.00000001'});
  assert.deepEqual([usd.effective.delta,usd.contracted.delta,usd.list.delta],['9','10','17']);
  assert.equal(usd.services.items[0]?.delta,usd.billed.delta);
  assert.deepEqual(usd.resources.unattributed,{current:'-1',previous:'0',delta:'-1'});
  assert.deepEqual(usd.categories.items.map(({id,delta})=>[id,delta]),[['Usage','0.99999999'],['Correction','-0.5'],['Credit','-0.5']]);
});

test('rejects mismatched definitions, unsuccessful execution metadata and snapshots begun before month-end',async()=>{
  using f=fixture();
  f.save(oct,[row(oct,'1')]);
  f.save(nov,[row(nov,'1')]);
  const pair=[oct.id,nov.id];
  async function invalid(json:string,reason:string){
    assert.deepEqual(await compare(f.db,pair,[proof(oct),json]),{state:'invalid',reason});
  }
  await invalid(proof(nov,nov.end,query+" WHERE ServiceName = 'Amazon S3'"),'definition');
  await invalid(proof(nov,'2026-11-30T23:59:59.999Z'),'period');
  await invalid(proof(nov,'2026-12-02T00:00:00-06:00'),'execution');
  await invalid(proof(nov,'2026-11-31T12:00:00Z'),'execution');
  await invalid(proof(nov).replace('DELIVERY_SUCCESS','DELIVERY_FAILURE'),'execution');
  await invalid(proof(nov).replace('"ExecutionId":','"ExecutionId":"other","ExecutionId":'),'execution');
  await invalid(proof(nov).replace('"TableConfigurations":{}','"TableConfigurations":{"FOCUS_1_2_AWS":{"VIEW":"other"}}'),'definition');
  await invalid(proof(oct),'execution');
  await invalid(proof(nov,nov.end,query,arn.replace('example','another')),'execution');
  await invalid(' '.repeat(65537),'execution');
});

test('rejects duplicates, undone archives, nonadjacent months and mixed payers',async()=>{
  using f=fixture();
  const dec={...nov,month:'2026-12',executionId:'dec',id:'00000000-0000-4000-8000-000000000003',end:'2027-01-01T00:00:00Z'};
  f.save(oct,[row(oct,'0')]);
  f.save(nov,[row(nov,'0',{billingAccountId:'000000000002'})]);
  f.save(dec,[]);
  assert.deepEqual(await compare(f.db,[oct.id,oct.id],[proof(oct),proof(oct)]),{state:'invalid',reason:'selection'});
  assert.equal(f.reads,0);
  assert.deepEqual(await compare(f.db,[oct.id,dec.id],[proof(oct),proof(dec,nov.end)]),{state:'invalid',reason:'period'});
  assert.deepEqual(await compare(f.db,[oct.id,nov.id],[proof(oct),proof(nov)]),{state:'invalid',reason:'scope'});
  f.raw.prepare("UPDATE aws_focus_batches SET undone_at=?,source_manifest=NULL,source_parts=NULL,report=NULL WHERE id=?")
    .run('2026-12-04T00:00:00Z',nov.id);
  assert.deepEqual(await compare(f.db,[oct.id,nov.id],[proof(oct),proof(nov)]),{state:'invalid',reason:'unavailable'});
});

test('keeps fractional execution chronology exact to the nanosecond',async()=>{
  using f=fixture();
  f.save(oct,[row(oct,'1')]);
  f.save(nov,[row(nov,'1')]);
  const pair=[oct.id,nov.id];
  const beyondImport=proof(nov).replace('2026-12-02T00:00:00+00:00','2026-12-03T00:00:00.000001Z');
  assert.deepEqual(await compare(f.db,pair,[proof(oct),beyondImport]),{state:'invalid',reason:'execution'});
  const reversed=proof(nov,'2026-12-02T00:00:00.000002Z')
    .replace('2026-12-02T00:00:00+00:00','2026-12-02T00:00:00.000001Z');
  assert.deepEqual(await compare(f.db,pair,[proof(oct),reversed]),{state:'invalid',reason:'execution'});
  const valid=proof(nov,'2026-12-01T01:00:00.000000127+01:00');
  const result=await compare(f.db,pair,[proof(oct),valid]);
  assert.equal(result.state,'ready');
  assert.equal(result.current.executedAt,'2026-12-01T00:00:00.000000127Z');
});

test('requires positive payer evidence from both archives while allowing an observed native zero',async()=>{
  using f=fixture();
  f.save(oct,[]);
  f.save(nov,[row(nov,'0')]);
  const pair=[oct.id,nov.id];
  assert.deepEqual(await compare(f.db,pair,[proof(oct),proof(nov)]),{state:'invalid',reason:'scope'});
  f.raw.prepare('UPDATE aws_focus_batches SET row_count=1,report=? WHERE id=?').run(JSON.stringify({rows:[row(oct,'0')]}),oct.id);
  const result=await compare(f.db,pair,[proof(oct),proof(nov)]);
  assert.equal(result.state,'ready');
  assert.deepEqual(result.comparisons[0]?.billed,{current:'0',previous:'0',delta:'0'});
});

test('keeps the largest driver changes with a signed remainder that reconciles exactly',async()=>{
  using f=fixture();
  f.save(oct,Array.from({length:18},(_,i)=>row(oct,String(i),{resourceId:'id-'+i})));
  f.save(nov,Array.from({length:18},(_,i)=>row(nov,String(-i),{resourceId:'id-'+i})));
  const result=await compare(f.db,[oct.id,nov.id],[proof(oct),proof(nov)],oct.id);
  assert.equal(result.state,'ready');
  const [usd]=result.comparisons;
  assert.equal(usd?.billed.delta,'-306');
  assert.equal(usd?.resources.items.length,12);
  assert.deepEqual(usd?.resources.items[0],{id:'id-17',label:'id-17',current:'-17',previous:'17',delta:'-34'});
  assert.deepEqual(usd?.resources.other,{count:6,current:'-15',previous:'15',delta:'-30'});
  assert.deepEqual(await compare(f.db,[oct.id,nov.id],[proof(oct),proof(nov)],'not-active'),{state:'invalid',reason:'unavailable'});
});
