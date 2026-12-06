import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDecimal } from '../../../packages/pricing/src/decimal.ts';
import { computeVercelSpendDrivers } from '../src/lib/server/vercel-spend-drivers.ts';

const windows = {
  previous:{start:'2026-11-01',end:'2026-11-02'},
  current:{start:'2026-11-02',end:'2026-11-03'}
};
const receipt = (date:string,amount:string) => ({date,amount,currency:'USD'});
const product = (id:string,amount:string,label=id) => ({id,label,amount});
const usage = (id:string,quantity:string,effectiveCost:string,unit='Requests') => ({id,unit,quantity,effectiveCost});
const inputs = (previous:string,current:string) =>
  [receipt(windows.previous.start,previous),receipt(windows.current.start,current)];

test('Vercel attributes exact billed variation to measured usage, average gross cost and commitment credits', () => {
  const result = computeVercelSpendDrivers(windows,inputs('7','11'),
    [[product('requests','8','Edge Requests'),product('credit','-1')],
      [product('requests','13','Edge Requests'),product('credit','-2')]],
    [[usage('requests','100','10')],[usage('requests','150','18')]]);
  assert.deepEqual(result,{
    state:'ready',comparableProducts:1,excludedProducts:1,volumeEffect:'5',unitCostEffect:'3',
    commitmentEffect:'-3',residual:'-1',items:[{
      id:'sku/requests',label:'Edge Requests',unit:'Requests',previousQuantity:'100',currentQuantity:'150',
      previousAverageEffectiveCost:'0.1',currentAverageEffectiveCost:'0.12',delta:'5',
      volumeEffect:'5',unitCostEffect:'3',commitmentEffect:'-3',residual:'0'
    }]
  });
});

test('Vercel leaves mixed units, an unverified product day, and zero baselines in the residual', () => {
  const result = computeVercelSpendDrivers(windows,inputs('6','19'),
    [[product('stable','3'),product('mixed','1'),product('missing','2'),product('new','0')],
      [product('stable','4'),product('mixed','3'),product('missing','5'),product('new','7')]],
    [[usage('stable','3','3'),usage('mixed','1','1','GB'),usage('missing','3','2'),usage('new','0','0')],
      [usage('stable','4','4'),usage('mixed','3','3','GB-Hours'),usage('new','7','7')]]);
  assert.equal(result.state,'ready');
  if (result.state!=='ready') return;
  assert.deepEqual([result.items.map(row=>row.id),result.comparableProducts,result.excludedProducts,result.residual],
    [['sku/stable'],1,3,'12']);
  assert.deepEqual(computeVercelSpendDrivers(windows,inputs('6','19'),[],[]),{state:'unavailable'});
  assert.deepEqual(computeVercelSpendDrivers(windows,inputs('0','7'),
    [[product('new','0')],[product('new','7')]],[[usage('new','0','0')],[usage('new','7','7')]]),{state:'unavailable'});
});

test('Vercel keeps native units separate and sums the published factors plus residual at full precision', () => {
  const prior='9007199254740992.999999999999999999999999999999999999999';
  const next='9007199254740993.000000000000000000000000000000000000001';
  const result=computeVercelSpendDrivers(windows,inputs(prior,next),[[product('requests',prior)],[product('requests',next)]],
    [[usage('requests','3',prior)],[usage('requests','4',next)]]);
  assert.equal(result.state,'ready');
  if (result.state!=='ready') return;
  assert.equal(result.items[0]?.delta,'0.000000000000000000000000000000000000002');
  assert.equal([result.volumeEffect,result.unitCostEffect,result.commitmentEffect,result.residual].reduce(addDecimal,'0'),
    result.items[0]?.delta);
  assert.notEqual(result.residual,'0','any rounding difference belongs to the reconciled residual');
});

test('Vercel limits displayed drivers while preserving the account difference', () => {
  const ids=Array.from({length:13},(_,i)=>'item-'+String(i+1));
  const result=computeVercelSpendDrivers(windows,inputs('13','104'),
    [ids.map(id=>product(id,'1')),ids.map((id,i)=>product(id,String(i+2)))],
    [ids.map(id=>usage(id,'1','1')),ids.map((id,i)=>usage(id,String(i+2),String(i+2)))]);
  assert.equal(result.state,'ready');
  if (result.state!=='ready') return;
  assert.equal(result.comparableProducts,13);
  assert.equal(result.excludedProducts,0);
  assert.equal(result.items.length,12);
  assert.ok(!result.items.some(({id})=>id==='sku/item-1'));
  assert.equal(result.volumeEffect,'90');
  assert.equal(result.residual,'1');
});

test('Vercel keeps a monthly comparison when supported decimals produce a wide intermediate product', () => {
  const month={
    previous:{start:'2026-01-01',end:'2026-02-01'},
    current:{start:'2026-02-01',end:'2026-03-01'}
  };
  const large='9'.repeat(128);
  const tiny='0.'+'0'.repeat(125)+'1';
  const amounts=[...Array(30).fill(large) as string[],tiny,...Array(28).fill('1') as string[]];
  const days=amounts.map((amount,i)=>receipt(new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10),amount));
  const result=computeVercelSpendDrivers(month,days,amounts.map(amount=>[product('requests',amount)]),
    amounts.map(amount=>[usage('requests',amount,amount)]));
  assert.equal(result.state,'ready');
  if (result.state!=='ready') return;
  const item=result.items[0]!;
  assert.equal(item.previousAverageEffectiveCost,'1');
  assert.equal(item.currentAverageEffectiveCost,'1');
  assert.equal(item.unitCostEffect,'0');
  assert.equal(item.commitmentEffect,'0');
  assert.ok(item.volumeEffect.startsWith('-'));
  assert.equal(addDecimal(item.volumeEffect,item.residual),item.delta);
});
