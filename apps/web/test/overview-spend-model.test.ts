import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DailyCostEvidenceReport,DailyCostReading } from '../src/lib/server/daily-cost-evidence.ts';
import { overviewSpendComparisonWindows, overviewSpendDateRange, summarizeOverviewSpend,
  summarizeOverviewSpendComparison, type OverviewSpendWindow } from '../src/lib/server/overview-spend-model.ts';
import { overviewSpendSource } from '../src/lib/server/overview-spend-sources.ts';

const clock = {today:'2027-01-03',readyEnd:'2027-01-02',timeZone:'Asia/Shanghai'} as const;
const window = (from: string,to: string): OverviewSpendWindow => ({from,to,timeZone:clock.timeZone});
const connection = {id:'native-account',label:'Native account'};

function reading(date: string,amount: string,currency = 'USD',observedAt = '2027-01-04T12:00:00.000Z'): DailyCostReading {
  return {date,amount,currency,observedAt,projects:[],sourceRecordKey:date,
    chargeStart:date+'T00:00:00.000Z',chargeEnd:new Date(Date.parse(date)+86_400_000).toISOString()};
}

function evidence(rows: DailyCostReading[],currencies = ['USD']): DailyCostEvidenceReport {
  return {state:'ready',connection,rows,currencies};
}

test('default windows stay within the native month and stop before the first pending date', () => {
  assert.deepEqual(overviewSpendDateRange({},clock),
    {state:'ready',window:window('2027-01-01','2027-01-01'),readyEnd:'2027-01-02'});
  assert.deepEqual(overviewSpendDateRange({}, {...clock,readyEnd:'2026-12-31'}),
    {state:'no_complete_days',window:null});
  assert.deepEqual(overviewSpendDateRange({from:'2027-01-02'},clock),
    {state:'no_complete_days',window:null});
});

test('one-sided and explicit windows preserve inclusive dates across year and leap-day boundaries', () => {
  assert.deepEqual(overviewSpendDateRange({from:'2026-12-31'},clock),
    {state:'ready',window:window('2026-12-31','2027-01-01'),readyEnd:'2027-01-02'});
  assert.deepEqual(overviewSpendDateRange({to:'2028-02-29'},clock),
    {state:'ready',window:window('2028-02-01','2028-02-29'),readyEnd:'2027-01-02'});
  assert.deepEqual(overviewSpendDateRange({from:'2026-12-31',to:'2027-01-31'},clock),
    {state:'ready',window:window('2026-12-31','2027-01-31'),readyEnd:'2027-01-02'});
});

test('invalid civil dates and explicit inversions do not become fallback windows', () => {
  for (const from of ['', '2027-02-29', '2027-1-01', '2027-01-01T00:00:00Z', '0000-01-01', '+010000-01-01']) {
    assert.deepEqual(overviewSpendDateRange({from},clock),{state:'invalid_range',window:null});
  }
  assert.deepEqual(overviewSpendDateRange({from:'2027-01-02',to:'2027-01-01'},clock),
    {state:'invalid_range',window:null});
  assert.deepEqual(overviewSpendDateRange({to:'9999-12-31'},clock),{state:'invalid_range',window:null});
  assert.equal(overviewSpendDateRange({from:'2026-12-30',to:'2027-01-31'},clock).state,'window_too_long');
});

test('complete native currencies keep exact signed decimal sums and count explicit zero days', () => {
  const rows = [
    reading('2027-01-01','000.000','USD','2027-01-03T16:00:00.000Z'),
    reading('2026-12-31','-0.00000000000000000001','EUR'),
    reading('2027-01-01','0','EUR'),
    reading('2026-12-31','12345678901234567890.00000000000000000001','USD','2027-01-05T16:00:00.000Z')
  ];
  const report = summarizeOverviewSpend(window('2026-12-31','2027-01-01'),clock.readyEnd,evidence(rows,['USD','EUR']));
  assert.equal(report.state,'ready');
  assert.deepEqual(report.series.map(({currency,total,observedTotal,observedDays,lastObservedAt}) =>
    [currency,total,observedTotal,observedDays,lastObservedAt]),[
    ['EUR','-0.00000000000000000001','-0.00000000000000000001',2,'2027-01-04T12:00:00.000Z'],
    ['USD','12345678901234567890.00000000000000000001','12345678901234567890.00000000000000000001',2,'2027-01-05T16:00:00.000Z']
  ]);
  assert.deepEqual(report.series[1]?.days.map(day=>[day.date,day.amount]),[
    ['2026-12-31','12345678901234567890.00000000000000000001'],['2027-01-01','0']
  ]);
});

test('long native amounts and project allocation decimals can share a currency total', () => {
  const large = '9'.repeat(240);
  const fraction = '0'.repeat(243)+'1';
  const rows = [reading('2026-12-31',large),reading('2027-01-01','0.'+fraction)];
  const report = summarizeOverviewSpend(window('2026-12-31','2027-01-01'),clock.readyEnd,evidence(rows));
  assert.equal(report.state,'ready');
  assert.equal(report.series[0]?.total,large+'.'+fraction);
});

test('mixed and stale reporting distinguishes mature gaps from pending dates without filling either', () => {
  const rows = [
    reading('2026-12-31','0','USD','2027-01-01T00:05:00.000Z'),
    reading('2027-01-01','2','EUR'),
    reading('2027-01-02','99','USD','2027-01-09T00:00:00.000Z')
  ];
  const report = summarizeOverviewSpend(window('2026-12-31','2027-01-03'),clock.readyEnd,evidence(rows,['EUR','USD']));
  assert.deepEqual(report,{
    state:'partial',
    series:[
      {currency:'EUR',total:null,observedTotal:'2',observedDays:1,lastObservedAt:'2027-01-04T12:00:00.000Z',
        pendingDates:['2027-01-02','2027-01-03'],missingDates:['2026-12-31'],
        days:[{date:'2027-01-01',amount:'2',observedAt:'2027-01-04T12:00:00.000Z'}]},
      {currency:'USD',total:null,observedTotal:'0',observedDays:1,lastObservedAt:'2027-01-01T00:05:00.000Z',
        pendingDates:['2027-01-02','2027-01-03'],missingDates:['2027-01-01'],
        days:[{date:'2026-12-31',amount:'0',observedAt:'2027-01-01T00:05:00.000Z'}]}
    ]
  });
});

test('duplicate equal amounts reject the entire day within its currency', () => {
  const rows = [reading('2027-01-01','4'),reading('2027-01-01','4'),reading('2027-01-01','5','EUR')];
  const report = summarizeOverviewSpend(window('2027-01-01','2027-01-01'),clock.readyEnd,evidence(rows,['USD','EUR']));
  assert.equal(report.state,'partial');
  assert.deepEqual(report.series.map(({currency,total,observedDays,missingDates})=>[currency,total,observedDays,missingDates]),
    [['EUR','5',1,[]],['USD',null,0,['2027-01-01']]]);
});

test('corrupt amounts, timestamps and unrecognized currency codes are withheld', () => {
  const range = window('2027-01-01','2027-01-01');
  for (const amount of ['+1','1e3','1 ','1\n','NaN','Infinity','0x20','3'.repeat(251), '0.'+'3'.repeat(251)]) {
    const report = summarizeOverviewSpend(range,clock.readyEnd,evidence([reading('2027-01-01',amount)]));
    assert.equal(report.state,'unavailable',amount);
    assert.equal(report.series[0]?.observedTotal,null,amount);
    assert.deepEqual(report.series[0]?.missingDates,['2027-01-01'],amount);
  }
  const report = summarizeOverviewSpend(range,clock.readyEnd,evidence([
    reading('2027-01-01','5','BAD'),reading('2027-01-01','2','usd'),
    reading('2027-01-01','1','USD','2027-02-31T00:00:00.000Z')
  ],['USD','BAD','usd']));
  assert.equal(report.state,'unavailable');
  assert.deepEqual(report.series.map(({currency,days})=>[currency,days]),[['USD',[]]]);
});

test('an explicit unobserved currency and too many native currencies have distinct states', () => {
  const range = window('2027-01-01','2027-01-01');
  const rows = [reading('2027-01-01','4')];
  assert.deepEqual(summarizeOverviewSpend(range,clock.readyEnd,evidence(rows),'EUR'),
    {state:'missing_currency',series:[]});
  assert.equal(summarizeOverviewSpend(range,clock.readyEnd,evidence(rows,['USD','EUR']),'EUR').state,'unavailable');
  assert.deepEqual(summarizeOverviewSpend(range,clock.readyEnd,evidence(rows,['USD','EUR','JPY','AUD','SGD','CNY','BRL','CAD','GBP'])),
    {state:'too_many',series:[]});
  assert.deepEqual(summarizeOverviewSpend(range,clock.readyEnd,{state:'too_many',connection,rows:[],currencies:[]}),
    {state:'too_many',series:[]});
});

test('comparison follows the provider civil date and publication cutoff at UTC, Pacific and Shanghai month boundaries', () => {
  const cases = [
    ['cloudflare','2027-01-02T00:01:00.000Z','UTC','2027-01-01','2026-12-01'],
    ['vercel','2027-01-02T00:01:00.000Z','America/Los_Angeles',null,null],
    ['vercel','2027-01-02T08:01:00.000Z','America/Los_Angeles','2027-01-01','2026-12-01'],
    ['moonshot','2027-01-01T16:01:00.000Z','Asia/Shanghai',null,null],
    ['moonshot','2027-01-02T16:01:00.000Z','Asia/Shanghai','2027-01-01','2026-12-01'],
    ['oci','2027-01-03T12:00:00.000Z','UTC',null,null],
    ['oci','2027-01-04T12:00:00.000Z','UTC','2027-01-01','2026-12-01']
  ] as const;
  for (const [provider,now,timeZone,current,previous] of cases) {
    const source = overviewSpendSource(provider,new Date(now));
    assert.ok(source);
    const range = overviewSpendDateRange({to:source.today},source);
    assert.equal(range.state,'ready');
    assert.deepEqual(overviewSpendComparisonWindows(range.window,source),current && previous ? {
      current:{from:current,to:current,timeZone},previous:{from:previous,to:previous,timeZone}
    } : null,`${provider} ${now}`);
  }
});

test('date eligibility keeps explicit monthly prefixes and rejects mid-month, historical, cross-month and future choices', () => {
  const delayed = {...clock,today:'2027-01-05',readyEnd:'2027-01-03'};
  for (const [from,to,comparableEnd] of [
    ['2027-01-01','2027-01-01','2027-01-01'],
    ['2027-01-01','2027-01-04','2027-01-02'],
    ['2027-01-01','2027-01-05','2027-01-02'],
    ['2027-01-01','2027-01-06',null],
    ['2027-01-02','2027-01-04',null],
    ['2026-12-01','2026-12-04',null],
    ['2026-12-25','2027-01-05',null]
  ] as const) {
    const range = overviewSpendDateRange({from,to},delayed);
    assert.equal(range.state,'ready');
    assert.equal(range.window.to,to);
    assert.equal(overviewSpendComparisonWindows(range.window,delayed)?.current.to ?? null,comparableEnd);
  }
});

test('a short previous month truncates both comparison periods while the scoped total keeps overflow days', () => {
  for (const [year,comparisonEnd,overflowDay] of [['2027','28','29'],['2028','29','30']]) {
    const from = `${year}-03-01`;
    const to = `${year}-03-30`;
    const readyEnd = `${year}-03-31`;
    const rows = Array.from({length:Number(comparisonEnd)},(_,index)=>String(index+1).padStart(2,'0'))
      .flatMap(day => [reading(`${year}-02-${day}`,'1'),reading(`${year}-03-${day}`,'2')]);
    rows.push(reading(`${year}-03-${overflowDay}`,'100'));
    if (overflowDay === '29') rows.push(reading(to,'0'));
    const windows = overviewSpendComparisonWindows(window(from,to),{today:readyEnd,readyEnd});
    assert.deepEqual(windows,{
      current:window(from,`${year}-03-${comparisonEnd}`),
      previous:window(`${year}-02-01`,`${year}-02-${comparisonEnd}`)
    });
    const current = summarizeOverviewSpend(window(from,to),readyEnd,evidence(rows));
    const previous = summarizeOverviewSpend(windows.previous,readyEnd,evidence(rows));
    assert.equal(current.series[0]?.total,year === '2027' ? '156' : '158');
    const summary = summarizeOverviewSpendComparison(windows,current.series,previous.series);
    assert.deepEqual(summary.series.map(row=>[row.current,row.previous,row.delta,row.relativeChange]),
      [year === '2027' ? ['56','28','28','1'] : ['58','29','29','1']]);
  }
});

test('full comparisons keep exact signed amounts, real zeros and a signed ratio only on positive previous spend', () => {
  const windows = {current:window('2027-01-01','2027-01-01'),previous:window('2026-12-01','2026-12-01')};
  const currencies = ['USD','JPY','EUR','CAD'];
  const rows = [
    reading('2027-01-01','9007199254740993.00000000000000000001'),
    reading('2026-12-01','9007199254740993'),
    reading('2027-01-01','-12.34567890123456789012','JPY'),
    reading('2026-12-01','0.000','JPY'),
    reading('2027-01-01','-30','EUR'),
    reading('2026-12-01','-20','EUR'),
    reading('2027-01-01','-0.1','CAD'),
    reading('2026-12-01','2','CAD')
  ];
  const current = summarizeOverviewSpend(windows.current,clock.readyEnd,evidence(rows,currencies));
  const previous = summarizeOverviewSpend(windows.previous,clock.readyEnd,evidence(rows,currencies));
  const summary = summarizeOverviewSpendComparison(windows,current.series,previous.series);
  assert.equal(summary.state,'ready');
  assert.deepEqual(summary.series.map(row=>[row.currency,row.current,row.previous,row.delta,row.relativeChange]),[
    ['CAD','-0.1','2','-2.1','-1.05'],
    ['EUR','-30','-20','-10',null],
    ['JPY','-12.34567890123456789012','0','-12.34567890123456789012',null],
    ['USD','9007199254740993.00000000000000000001','9007199254740993','0.00000000000000000001','0']
  ]);
});

test('comparison gaps preserve missing current and previous dates and distinguish currency mismatch', () => {
  const windows = {current:window('2027-01-01','2027-01-02'),previous:window('2026-12-01','2026-12-02')};
  const cutoff = '2027-01-03';
  const current = summarizeOverviewSpend(windows.current,cutoff,evidence([
    reading('2027-01-01','4'),reading('2027-01-01','4'),reading('2027-01-02','1'),
    reading('2027-01-01','2','JPY'),reading('2027-01-02','3','JPY')],['USD','JPY']));
  const previous = summarizeOverviewSpend(windows.previous,cutoff,evidence([
    reading('2026-12-01','3'),reading('2026-12-01','9','EUR'),reading('2026-12-02','10','EUR')],['USD','EUR']),'USD');
  const summary = summarizeOverviewSpendComparison(windows,current.series,previous.series,['USD','EUR']);
  assert.equal(summary.state,'unavailable');
  assert.deepEqual(summary.series.map(row=>[row.currency,row.reason,row.currentMissingDates,row.previousMissingDates]),[
    ['JPY','different_currency',[],['2026-12-01','2026-12-02']],
    ['USD','missing_days',['2027-01-01'],['2026-12-02']]
  ]);
  assert.ok(summary.series.every(row=>row.current === null && row.previous === null && row.delta === null && row.relativeChange === null));
});
