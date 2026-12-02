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
  assert.deepEqual(forecastCost(february), {
    forecast:usd('39'), quality:'forecast', reason:'projected', observedDays:3,
    scenarioRange:{low:usd('13'), high:usd('65')}, backtest:null
  });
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

test('scenario endpoints use only the remaining days at the observed extremes and include the fixed fee once', () => {
  const input = {
    ...february, periodEnd:'2024-02-06', fixed:usd('5.01'),
    days: ['-2.5','0','3.75'].map((amount,i) => ({date:february.days[i]!.date, variable:usd(amount)}))
  };
  const result = forecastCost(input);
  // Actual variable cost is 1.25. The remaining two days can each contribute -2.5 or 3.75.
  assert.deepEqual(result.scenarioRange,{low:usd('1.26'), high:usd('13.76')});
  assert.equal(result.observedDays, 3);
  assert.equal(result.backtest, null);
  const closed = forecastCost({...input,periodEnd:input.observedThrough});
  assert.deepEqual(closed.scenarioRange, {low:usd('6.26'),high:usd('6.26')});
  assert.deepEqual(closed.scenarioRange.low, closed.forecast);
});

test('backtest predicts each next day using earlier observations, independent of input order or the fixed fee', () => {
  const days = ['2','2','2','10','-2'].map((amount,i) => ({
    date:'2024-02-0' + (i + 1), variable:usd(amount)
  }));
  const four = forecastCost({...february,days:days.slice(0,4).reverse(), observedThrough:'2024-02-05'});
  assert.deepEqual(four.backtest, {scoredDays:1,meanAbsoluteError:usd('8')});
  const five = forecastCost({...february,days:days.toReversed(), observedThrough:'2024-02-06', fixed:usd('9876')});
  // First prediction 2 vs 10; second prediction 4 vs -2. A fit using future data would differ.
  assert.deepEqual(five.backtest, {scoredDays:2,meanAbsoluteError:usd('7')});
  assert.equal(five.observedDays,5);
});

test('diagnostics count distinct valid same-currency observations and withhold scenarios for unusable inputs', () => {
  const [one,two,three] = february.days;
  for (const [input, count, reason] of [
    [{...february,observedThrough:'2024-02-03',days:[one,two]},2,'insufficient_days'],
    [{...february,days:[one,three]},2,'incomplete_history'],
    [{...february,days:[one,one,three]},1,'incomplete_history'],
    [{...february,days:[one,two,{...three,variable:{currency:'JPY',amount:'1'}}]},2,'mixed_currencies'],
    [{...february,days:[one,two,{...three,date:'2024-03-02'}]},2,'incomplete_history']
  ] as const) {
    const result = forecastCost(input);
    assert.equal(result.observedDays,count);
    assert.equal(result.reason,reason);
    assert.deepEqual([result.forecast,result.scenarioRange,result.backtest],[null,null,null]);
  }
});

test('scenario bounds and retrospective error preserve native high-scale amounts', () => {
  const unit = '0.000000000000000000000001';
  const days = ['0','0','0',unit].map((amount,i) => ({
    date:'2024-02-0' + (i + 1), variable:{currency:'JPY',amount}
  }));
  const result = forecastCost({...february, fixed:{currency:'JPY',amount:'9007199254740993'},
    observedThrough:'2024-02-05',periodEnd:'2024-02-06', days});
  assert.deepEqual(result.scenarioRange,{
    low:{currency:'JPY',amount:'9007199254740993.000000000000000000000001'},
    high:{currency:'JPY',amount:'9007199254740993.000000000000000000000002'}
  });
  assert.deepEqual(result.backtest,{scoredDays:1,meanAbsoluteError:{currency:'JPY',amount:unit}});
});
