import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDecimal, subtractDecimal, multiplyDecimal, allocateMoney, convertMoney, forecastCost, totalByCurrency, type ForecastInput } from '../src/index.ts';

const usd = (amount: string) => ({amount, currency:'USD'});
test('arithmetic preserves signed decimals far beyond Number precision', () => {
  assert.equal(addDecimal('9007199254740993.00001', '-0.00002'), '9007199254740992.99999');
  assert.equal(subtractDecimal('-0.001', '-1.02'), '1.019');
  assert.equal(multiplyDecimal('0.000000000000003', '0.000000000000002'), '0.000000000000000000000000000006');
  assert.equal(addDecimal('-0.00','000'), '0');
  for (const value of ['NaN','1e100000','', '3.3.3']) assert.throws(()=>addDecimal(value,'0'), /invalid_decimal/);
});
test('currencies are totaled separately and negative corrections stay in their currency', () => {
  assert.deepEqual(totalByCurrency([usd('1'),{amount:'5',currency:'JPY'},usd('-0.125')]), [
    {amount:'5',currency:'JPY'},usd('0.875')
  ]);
  assert.deepEqual(totalByCurrency([]), []);
});
test('BPS allocations preserve exact fractional units and leave an unassigned remainder', () => {
  const {projects,unallocated} = allocateMoney(usd('-0.01'), [
    {projectId:'b',weightBps:3333},{projectId:'a',weightBps:3333}
  ]);
  assert.deepEqual(projects.map(p=>p.amount),['-0.003333','-0.003333']);
  assert.deepEqual(unallocated,usd('-0.003334'));
  assert.deepEqual(totalByCurrency([...projects,unallocated]), [usd('-0.01')]);
  assert.deepEqual(allocateMoney(usd('4'),[]).unallocated,usd('4'));
  assert.equal(allocateMoney(usd('4'),[{projectId:'a',weightBps:10000}]).unallocated.amount,'0');
  for (const weightBps of [-1,10001,1.5,NaN]) {
    assert.throws(()=>allocateMoney(usd('1'),[{projectId:'a',weightBps}]),/invalid_weight/);
  }
  assert.throws(()=>allocateMoney(usd('1'),[{projectId:'a',weightBps:6000},{projectId:'b',weightBps:4001}]),/invalid_weight/);
  assert.throws(()=>allocateMoney(usd('1'),[{projectId:'a',weightBps:500},{projectId:'a',weightBps:500}]),/invalid_project/);
});
const rate = {base:'USD',quote:'JPY',rate:'149.27',date:'2024-03-01',source:'synthetic test rate'};
test('conversion preserves the original, exact rate, date and prior-rate provenance', () => {
  const result = convertMoney(usd('0.12345'),'JPY','2024-03-02',rate);
  assert.deepEqual(result.converted,{amount:'18.4273815',currency:'JPY'});
  assert.deepEqual(result.original,usd('0.12345'));
  assert.deepEqual(result.rate,rate);
  assert.equal(result.reason,'prior_rate');
  assert.equal(convertMoney(usd('1'),'JPY','2024-03-01',rate).reason,'exact_date');
  assert.equal(convertMoney(usd('1'),'USD','2024-03-01').converted?.amount,'1');
  for (const offered of [undefined,{...rate,base:'EUR'},{...rate,quote:'EUR'},{...rate,date:'2024-03-03'}]) {
    assert.deepEqual(convertMoney(usd('1'),'JPY','2024-03-02',offered),{original:usd('1'),converted:null,rate:null,reason:'missing_rate'});
  }
  assert.throws(()=>convertMoney(usd('3'),'JPY','2024-03-02',{...rate,rate:'-1'}),/invalid_rate/);
  assert.throws(()=>convertMoney(usd('3'),'JPY','2024-02-30',rate),/invalid_date/);
});
const february: ForecastInput = {
  periodStart:'2024-02-01',periodEnd:'2024-03-01',observedThrough:'2024-02-04',fixed:usd('10'),
  days:[{date:'2024-02-01',variable:usd('0')},{date:'2024-02-02',variable:usd('2')},{date:'2024-02-03',variable:usd('1')}]
};
test('leap-month forecast uses complete UTC days and charges a period fee once', () => {
  assert.deepEqual(forecastCost(february),{forecast:usd('39'),quality:'forecast',reason:'projected'});
  const days = february.days.map(row=>({...row,variable:usd('0')}));
  assert.deepEqual(forecastCost({...february,days}).forecast,usd('10'));
  assert.deepEqual(forecastCost({...february,observedThrough:'2024-02-03',days:days.slice(0,2)}).reason,'insufficient_days');
  assert.deepEqual(forecastCost({...february,days:days.slice(1)}).reason,'incomplete_history');
  assert.deepEqual(forecastCost({...february,days:[days[0]!,days[0]!,days[2]!]}).reason,'incomplete_history');
  assert.deepEqual(forecastCost({...february,fixed:{amount:'10',currency:'JPY'}}).reason,'mixed_currencies');
});
test('forecast precision includes repeating ratios, high-scale inputs and negative credits', () => {
  const zeroDays = february.days.map(row=>({...row,variable:usd('0')}));
  const firstCharge = (amount: string) => [{...zeroDays[0]!,variable:usd(amount)},...zeroDays.slice(1)];
  assert.equal(forecastCost({...february,fixed:usd('0'),days:firstCharge('-1')}).forecast?.amount,'-9.666666666666666667');
  const days = firstCharge('0.00000000000000000003');
  assert.equal(forecastCost({...february,days,fixed:usd('0')}).forecast?.amount,'0.00000000000000000029');
});
