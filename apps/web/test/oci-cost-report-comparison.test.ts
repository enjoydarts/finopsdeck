import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OciCostReportLine } from '../../../packages/providers/oci/cost-report.ts';
import { compareOciCostReports } from '../src/lib/server/oci-cost-report-comparison.ts';

const evaluatedAt = '2026-12-01T12:00:00.000Z';

function line(day: 'previous' | 'current', reference: string, fields: Partial<OciCostReportLine> = {}): OciCostReportLine {
  const date = day === 'previous' ? '2026-11-20' : '2026-11-27';
  return {
    reference, backReference:null, tenancy:'fixture-tenancy', subscription:'subscription-one',
    start:date + 'T01:00:00.000Z', end:date + 'T02:00:00.000Z', service:'Object Storage', resource:'bucket-one',
    region:'us-ashburn-1', compartment:'compartment-one', sku:'B12345', unit:'ONE GiB MONTH STORAGE', overage:'false',
    currency:'USD', amount:'6', quantity:'3', unitPrice:'2', correction:false, ...fields
  };
}

test('reconciles quantity, unit price and explicitly unattributed change in each native currency', () => {
  const previous = [
    line('previous','prior-usd'), line('previous','prior-jpy',{currency:'JPY',amount:'0',quantity:'0',unitPrice:'1'})
  ];
  const current = [
    line('current','current-usd',{quantity:'4.25',unitPrice:'2.1',amount:'8.925'}),
    line('current','current-usd-part-two',{quantity:'0.75',unitPrice:'2.1',amount:'1.575'}),
    line('current','current-jpy',{currency:'JPY',quantity:'2',amount:'2',unitPrice:'1'}),
    line('current','current-incompatible',{sku:'new',amount:'0.2',quantity:null,unitPrice:null})
  ];
  const report = compareOciCostReports(previous,current,evaluatedAt);
  assert.equal(report.state,'ready');
  if (report.state !== 'ready') throw new Error('expected report');
  assert.equal(report.spans.previous.rows,2);
  assert.equal(report.spans.current.rows,4);
  assert.deepEqual(report.comparisons.map(({currency,previous,current,delta,volume,rate,residual,matched}) =>
    ({currency,previous,current,delta,volume,rate,residual,matched})),[
    {currency:'JPY',previous:'0',current:'2',delta:'2',volume:'2',rate:'0',residual:'0',matched:1},
    {currency:'USD',previous:'6',current:'10.7',delta:'4.7',volume:'4',rate:'0.5',residual:'0.2',matched:1}
  ]);
  const [group] = report.comparisons[1]!.groups;
  assert.equal(group?.previousQuantity,'3');
  assert.equal(group?.currentQuantity,'5');
  assert.equal(group?.currentPrice,'2.1');
  assert.equal(group?.unit,'ONE GiB MONTH STORAGE');
});

test('leaves incompatible units, non-reconciling amounts, tier changes and correction targets in the residual', () => {
  const previous = [
    line('previous','unit0',{sku:'different-unit'}),
    line('previous','bad0',{sku:'unreconciled'}),
    line('previous','tier0',{sku:'tiered'}),
    line('previous','correct0',{sku:'corrected'})
  ];
  const current = [
    line('current','unit1',{sku:'different-unit',unit:'ONE TiB MONTH STORAGE',quantity:'2',amount:'4'}),
    line('current','bad1',{sku:'unreconciled',quantity:'2',amount:'3.9999'}),
    line('current','tier1',{sku:'tiered',quantity:'3',amount:'6'}),
    line('current','tier2',{sku:'tiered',quantity:'1',unitPrice:'3',amount:'3'}),
    line('current','correct1',{sku:'corrected',quantity:'4',amount:'8'}),
    line('current','adjust1',{sku:null,amount:'-1.01',correction:true,backReference:'correct0'})
  ];
  const report = compareOciCostReports(previous,current,evaluatedAt);
  assert.equal(report.state,'ready');
  if (report.state !== 'ready') throw new Error('expected report');
  assert.deepEqual(report.comparisons,[{currency:'USD',previous:'24',current:'23.9899',delta:'-0.0101',
    volume:null,rate:null,residual:'-0.0101',matched:0,groups:[]}]);
});

test('rejects repeated charge IDs, different account scope, overlapping or still-open data', () => {
  const previous = [line('previous','prior')];
  assert.equal(compareOciCostReports(previous,[line('current','prior')],evaluatedAt).state,'duplicate');
  assert.equal(compareOciCostReports(previous,[line('current','new',{subscription:'other'})],evaluatedAt).state,'scope_mismatch');
  assert.equal(compareOciCostReports(previous,[line('current','new',{tenancy:'other'})],evaluatedAt).state,'scope_mismatch');
  assert.equal(compareOciCostReports([line('previous','prior',{subscription:null})],
    [line('current','new',{subscription:null})],evaluatedAt).state,'scope_mismatch');
  assert.equal(compareOciCostReports(previous,[line('previous','new')],evaluatedAt).state,'period_mismatch');
  assert.equal(compareOciCostReports(previous,[line('current','new')],'2026-11-27T01:30:00.000Z').state,'period_mismatch');
});

test('compartment changes and an unknown region withhold driver calculations', () => {
  const previous = [
    line('previous','a',{sku:'moved'}),
    line('previous','b',{sku:'unknown-region',region:null})
  ];
  const current = [
    line('current','a1',{sku:'moved',compartment:'compartment-two',unitPrice:'3',amount:'9'}),
    line('current','b1',{sku:'unknown-region',region:null,unitPrice:'3',amount:'9'})
  ];
  const report = compareOciCostReports(previous,current,evaluatedAt);
  assert.equal(report.state,'ready');
  if (report.state !== 'ready') throw new Error('expected report');
  assert.deepEqual(report.comparisons,[{currency:'USD',previous:'12',current:'18',delta:'6',
    volume:null,rate:null,residual:'6',matched:0,groups:[]}]);
});

test('a currency absent from one selected period stays unavailable', () => {
  const report = compareOciCostReports([line('previous','prior')],[
    line('current','new'), line('current','jpy',{currency:'JPY',amount:'0',quantity:'0'})
  ],evaluatedAt);
  assert.equal(report.state,'ready');
  if (report.state !== 'ready') throw new Error('expected report');
  assert.deepEqual(report.comparisons[0],{
    currency:'JPY',previous:null,current:'0',delta:null,volume:null,rate:null,residual:null,matched:0,groups:[]
  });
});

test('a circular correction chain is invalid and a target outside the upload stays unattributed', () => {
  const previous = [line('previous','old',{correction:true,backReference:'new',amount:'-1'})];
  const current = [line('current','new',{correction:true,backReference:'old',amount:'-2'})];
  assert.equal(compareOciCostReports(previous,current,evaluatedAt).state,'correction_cycle');

  const external = compareOciCostReports([line('previous','old')],[
    line('current','new',{correction:true,backReference:'outside-upload',amount:'-2'})
  ],evaluatedAt);
  assert.equal(external.state,'ready');
  if (external.state !== 'ready') throw new Error('expected report');
  assert.equal(external.comparisons[0]?.residual,'-8');
});
