import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CostChangeWindows } from '../../../packages/pricing/src/cost-changes.ts';
import type { DailyCostReading } from '../src/lib/server/daily-cost-evidence.ts';
import type { GitHubSkuEvidenceRow } from '../src/lib/server/github-cost-product-receipts.ts';
import { computeGitHubSpendDrivers as compute, loadGitHubSpendDrivers as load } from '../src/lib/server/github-spend-drivers.ts';

const row = (fields: Partial<GitHubSkuEvidenceRow> = {}): GitHubSkuEvidenceRow => ({
  product:'Actions',sku:'Linux',unit:'minute',net:'1',gross:'1',quantity:'1',rate:'1',discount:'0',...fields
});
const windows:CostChangeWindows = {previous:{start:'2026-10-01',end:'2026-10-02'},current:{start:'2026-11-01',end:'2026-11-02'}};
const through = '2026-11-04T00:00:00.000Z';
function receipt(date:string,amount = '1'): DailyCostReading {
  const chargeStart = date + 'T00:00:00.000Z';
  const chargeEnd = new Date(Date.parse(date) + 86_400_000).toISOString();
  return {date,amount,currency:'USD',chargeStart,chargeEnd,observedAt:through,projects:[],
    sourceRecordKey:JSON.stringify(['github.daily_metered_cost','user/1','USD',chargeStart,chargeEnd])};
}

test('GitHub attributes exact SKU volume, rate and signed discount changes to net spend', () => {
  const result = compute(['1.05','2.4'],[
    [row({quantity:'10',rate:'0.125',gross:'1.25',discount:'0.2',net:'1.05'})],
    [row({quantity:'20',rate:'0.15',gross:'3',discount:'0.6',net:'2.4'})]
  ],1);
  assert.deepEqual(result,{state:'ready',volumeEffect:'1.25',rateEffect:'0.5',discountEffect:'-0.4',residual:'0',
    skuCount:1,more:false,items:[{product:'Actions',sku:'Linux',unit:'minute',previous:'1.05',current:'2.4',
      delta:'1.35',volumeEffect:'1.25',rateEffect:'0.5',discountEffect:'-0.4',residual:'0',
      previousQuantity:'10',currentQuantity:'20',previousRate:'0.125',currentRate:'0.15'}]});
});

test('unit changes never imply usage or rate, and declining discounts add to cost', () => {
  const result = compute(['1','3'],[[row({gross:'3',quantity:'3',discount:'2'})],
    [row({unit:'hour',net:'3',gross:'4',quantity:'4',discount:'1'})]],1);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],[null,null,'1','1']);
  assert.deepEqual(result.items.map(i=>[i.unit,i.previousQuantity,i.currentQuantity,i.previousRate,i.currentRate,i.delta]),
    [['hour',null,'4',null,'1','3'],['minute','3',null,'1',null,'-1']]);
});

test('multiple rates and inconsistent or missing quantities retain independently evidenced discounts', () => {
  for (const field of [{rate:'2',quantity:'0.5'}, {quantity:'7'}, {rate:null}]) {
    const result = compute(['1','1','1'],[[row()],[row(field)],[row({gross:'2',discount:'1',quantity:'2'})]],2);
    assert.equal(result.state,'ready');
    if (result.state !== 'ready') return;
    assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],[null,null,'-1','0']);
    assert.equal(result.items[0]!.previousRate,null);
  }
});

test('signed adjustments and contradictory amounts remain in the signed residual', () => {
  for (const invalid of [{net:'-1',gross:'-1'}, {net:'-1',discount:'2'}, {net:'-1',discount:null},
    {net:'-1',gross:'-2',discount:'-1'}, {net:'2',gross:'1'}]) {
    const result = compute(['1',invalid.net],[[row()],[row(invalid)]],1);
    assert.equal(result.state,'ready');
    if (result.state !== 'ready') return;
    assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],
      [null,null,null,invalid.net === '-1' ? '-2' : '1']);
  }
});

test('measured zeros reconcile and missing SKU data never provides a measured zero', () => {
  const zero = row({quantity:'0',rate:'0',gross:'0',discount:'0',net:'0'});
  const result = compute(['0','0'],[[zero],[zero]],1);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],['0','0','0','0']);
  for (const days of [[],[[],[zero]],[[zero],[row()]],[[zero],[zero,zero]]]) {
    assert.deepEqual(compute(['0','0'],days,1),{state:'unavailable'});
  }
});

test('top 12 ties use tuple order and totals include all SKUs', () => {
  const old = Array.from({length:15},(_,i)=>row({sku:String(20-i),net:'0',gross:'0',quantity:'0'}));
  const latest = old.map(item=>row({sku:item.sku}));
  const result = compute(['0','15'],[old,latest],1);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual,result.more,result.skuCount],
    ['15','0','0','0',true,15]);
  assert.deepEqual(result.items.map(i=>i.sku),latest.map(i=>i.sku).sort().slice(0,12));
});

test('opposing effects longer than the decimal parser input limit cancel exactly', () => {
  const large = '1' + '0'.repeat(225);
  const small = '0.' + '0'.repeat(224) + '1';
  const old = [row({quantity:small,rate:large}),row({sku:'tiny',quantity:large,rate:small})];
  const latest = [row({quantity:large,rate:small}),row({sku:'tiny',quantity:small,rate:large})];
  const result = compute(['2','2'],[old,latest],1);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  const effect = '9'.repeat(449) + '8.' + '0'.repeat(449) + '1';
  assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],
    [effect,'-'+effect,'0','0']);
});

test('bounds daily evidence and the cross-period SKU union', () => {
  const days = Array.from({length:5},(_,day)=>Array.from({length:128},(_,i)=>row({sku:String(day*128+i)})));
  assert.deepEqual(compute(days.map(()=>'128'),days,2),{state:'too_many'});
  assert.deepEqual(compute(['128','129'],[days[0]!,[...days[1]!,row()]],1),{state:'too_many'});
});

test('loader requires ordered UTC coverage of both windows before reading evidence',async () => {
  const old = receipt(windows.previous.start);
  const latest = receipt(windows.current.start);
  let reads = 0;
  const db = {prepare(){ reads++; throw new Error('unexpected read'); }} as unknown as D1Database;
  for (const receipts of [[old], [latest,old], [old,old], [old,receipt('2026-10-15')], [old,{...latest,currency:'EUR'}],
    [old,{...latest,chargeEnd:latest.chargeStart}], [old,{...latest,observedAt:'2026-11-05T00:00:00.000Z'}]]) {
    assert.deepEqual(await load(db,'one',windows,receipts,through),{state:'unavailable'});
  }
  assert.deepEqual(await load(db,'one',windows,[old,latest],latest.chargeStart),{state:'unavailable'});
  assert.deepEqual(await load(db,'one',{...windows,previous:{start:'2025-01-01',end:'2026-01-01'}},[old,latest],through),{state:'too_many'});
  assert.equal(reads,0);
});

test('a complete 62-day comparison aggregates observed usage through days when the SKU was absent', () => {
  const amounts = Array<string>(62).fill('1');
  const days = Array.from({length:62},(_,i)=>[row({sku:i % 2 ? 'Linux' : 'macOS'})]);
  const result = compute(amounts,days,31);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],['0','0','0','0']);
  assert.deepEqual(result.items.map(i=>[i.sku,i.previousQuantity,i.currentQuantity,i.volumeEffect]),
    [['Linux','15','16','1'],['macOS','16','15','-1']]);
});

test('product names and SKU names both participate in exact identity', () => {
  const old = [row(),row({product:'Packages'}),row({sku:'Other'})];
  const latest = [row({product:'actions'}),row({product:'Packages'}),row({sku:'other'})];
  const result = compute(['3','3'],[old,latest],1);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.equal(result.skuCount,5);
  assert.deepEqual(result.items.filter(i=>i.volumeEffect !== null).map(i=>[i.product,i.sku,i.volumeEffect]),
    [['Packages','Linux','0']]);
});

test('a single inconsistent report within a period invalidates its discount evidence for that SKU', () => {
  const result = compute(['2','2','5'],[
    [row(),row({sku:'macOS'})],
    [row({discount:null}),row({sku:'macOS'})],
    [row({gross:'6',quantity:'6',discount:'2',net:'4'}),row({sku:'macOS'})]
  ],2);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual(result.items.map(i=>[i.sku,i.volumeEffect,i.discountEffect,i.residual]),
    [['Linux',null,null,'2'],['macOS','-1','0','0']]);
  assert.deepEqual([result.volumeEffect,result.rateEffect,result.discountEffect,result.residual],['-1','0','0','2']);
});

test('ranks a large saving ahead of smaller increases without losing spend precision', () => {
  const savings = row({sku:'saving',net:'10.000000000000000001',gross:'10.000000000000000001',quantity:'10.000000000000000001'});
  const increase = row({sku:'increase',net:'10',gross:'10',quantity:'10'});
  const result = compute([savings.net,increase.net],[[savings],[increase]],1);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') return;
  assert.deepEqual(result.items.map(item=>[item.sku,item.delta]),[['saving','-10.000000000000000001'],['increase','10']]);
  assert.equal(result.residual,'-0.000000000000000001');
});
