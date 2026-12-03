import assert from 'node:assert/strict';
import test from 'node:test';
import { gcpBillingLimits, parseGcpFocusBillingExport, type GcpBillingSource } from '../src/lib/server/gcp-billing-format.ts';

// Synthetic Google Cloud FOCUS BigQuery rows. The USD correction relates to prior usage.
const usage = {
  BillingAccountId:'123456-ABCDEF-123456', BillingAccountType:null,
  BillingPeriodStart:'2026-12-01 00:00:00 UTC', BillingPeriodEnd:'2027-01-01T00:00:00Z',
  BillingCurrency:'USD', ChargeCategory:'Usage', ChargeClass:null,
  ChargePeriodStart:'2026-11-30T22:00:00Z', ChargePeriodEnd:'2026-11-30T23:00:00Z',
  ServiceName:'Compute Engine', SkuId:'0101-0101-0101', SubAccountId:'project-a', ResourceId:'//compute.googleapis.com/projects/project-a/zones/z/instances/i',
  BilledCost:'9007199254740993.000000009', EffectiveCost:'1.25', ContractedCost:'1.5', ListCost:'2',
  x_ExportTime:'2026-12-03 04:05:06.123456 UTC',
  x_Credits:[{Name:'Discount',Amount:'-0.5'}], x_Labels:[{Key:'note',Value:'=1+1'}]
};
function line(fields:Record<string,unknown> = {}) { return JSON.stringify({...usage,...fields}); }
function source(...lines:string[]):GcpBillingSource {
  return {accountId:'123456-abcdef-123456',invoiceMonth:'2026-12',capturedAt:'2026-12-03T04:05:06.123456Z',
    parts:[{name:'result.json',text:lines.join('\r\n')+'\r\n'}],expectedRows:lines.length};
}
function ready(input:GcpBillingSource) {
  const result = parseGcpFocusBillingExport(input);
  assert.equal(result.state,'ready',JSON.stringify(result.state === 'invalid' && result.issues));
  return result.dataset;
}
function issue(input:GcpBillingSource) {
  const result = parseGcpFocusBillingExport(input);
  assert.equal(result.state,'invalid');
  return result.issues[0]!;
}

test('keeps four independent exact costs per currency and preserves correction identity and optional dimensions', () => {
  const correction = line({ChargeClass:'Correction',ChargeCategory:'Adjustment',ServiceName:null,
    SubAccountId:null,ResourceId:null,SkuId:null,ChargePeriodStart:null,ChargePeriodEnd:null,
    BilledCost:'-0.000000001',EffectiveCost:null,ContractedCost:'-1.25',ListCost:'1e-9',
    BillingAccountType:''});
  const tax = line({BillingCurrency:'JPY',ChargeCategory:'Tax',BilledCost:null,EffectiveCost:'0',ContractedCost:null,ListCost:null});
  // A JSON numeric literal and a BigQuery NUMERIC string must both retain all digits.
  const nativeNumber = line().replace('"9007199254740993.000000009"','9007199254740993.000000009');
  const dataset = ready(source(nativeNumber,correction,tax));
  assert.deepEqual(dataset.scope,{accountId:usage.BillingAccountId,invoiceMonth:'202612'});
  assert.deepEqual(dataset.rows[0],{file:'result.json',row:1,currency:'USD',chargeCategory:'Usage',chargeClass:null,
    service:'Compute Engine',sku:'0101-0101-0101',project:'project-a',resource:usage.ResourceId,
    chargeStart:'2026-11-30T22:00:00.000000Z',chargeEnd:'2026-11-30T23:00:00.000000Z',
    exportTime:'2026-12-03T04:05:06.123456Z',billed:'9007199254740993.000000009',effective:'1.25',contracted:'1.5',list:'2'});
  assert.deepEqual(dataset.rows[1],{file:'result.json',row:2,currency:'USD',chargeCategory:'Adjustment',chargeClass:'Correction',
    service:null,sku:null,project:null,resource:null,chargeStart:null,chargeEnd:null,exportTime:'2026-12-03T04:05:06.123456Z',
    billed:'-0.000000001',effective:null,contracted:'-1.25',list:'0.000000001'});
  assert.deepEqual(dataset.totals,[
    {currency:'JPY',billed:null,effective:'0',contracted:null,list:null},
    {currency:'USD',billed:'9007199254740993.000000008',effective:null,contracted:'0.25',list:'2.000000001'}
  ]);
  const later = ready(source(tax,line({BillingCurrency:'JPY'}))).totals[0]!;
  assert.deepEqual(later,{currency:'JPY',billed:null,effective:'1.25',contracted:null,list:null});
});

test('requires explicit four-axis amounts and the native direct account and billing month', () => {
  for (const column of ['BilledCost','EffectiveCost','ContractedCost','ListCost']) {
    for (const value of [undefined,'',false,'Infinity',' 1','1,00',{},'1e200']) {
      assert.equal(issue(source(line({[column]:value}))).column,column);
    }
  }
  const mismatches = [
    ['BillingAccountId','000000-AAAAAA-999999'],['BillingAccountId',null],
    ['BillingAccountType','Resold'],['BillingAccountType','Direct'],['BillingAccountType',undefined],
    ['BillingPeriodStart','2026-12-01T00:00:00.000001Z'],['BillingPeriodStart',undefined],
    ['BillingPeriodEnd','2026-12-31T23:59:59.999999Z'],['BillingPeriodEnd','2027-02-01T00:00:00Z']
  ] as const;
  for (const [column,value] of mismatches) {
    assert.deepEqual(issue(source(line(),line({[column]:value}))),{code:'scope',file:'result.json',row:2,column});
  }
  const feb = source(line({BillingPeriodStart:'2024-02-01T00:00:00Z',BillingPeriodEnd:'2024-03-01T00:00:00Z'}));
  assert.equal(ready({...feb,invoiceMonth:'202402'}).scope.invoiceMonth,'202402');
  for (const [column,value] of [
    ['ChargeCategory','Purchase'],['ChargeCategory','Credit'],['ChargeCategory',null],['ChargeClass','Other'],
    ['BillingCurrency','usd'],['BillingCurrency','ZZZ'],['SkuId',3],['ResourceId',{}],['SubAccountId',false],['ServiceName',[]]
  ] as const) assert.equal(issue(source(line({[column]:value}))).column,column);
});

test('accepts both ends of the BigQuery NUMERIC range and lets exact totals grow beyond the row limit', () => {
  const max = '99999999999999999999999999999.999999999';
  const rows = source(line({BilledCost:max,EffectiveCost:'-'+max}),line({BilledCost:'1.00e-9',EffectiveCost:'-1e-9'}));
  const [total] = ready(rows).totals;
  assert.equal(total!.billed,'100000000000000000000000000000');
  assert.equal(total!.effective,'-100000000000000000000000000000');
  for (const column of ['BilledCost','EffectiveCost','ContractedCost','ListCost']) {
    for (const value of ['1e29','-1e29','1e-10','-9007199254740993.0000000001']) {
      assert.deepEqual(issue(source(line({[column]:value}))),{file:'result.json',row:1,column,code:'value'});
    }
  }
});

test('checks export microseconds and the exclusive charge interval when both bounds are known', () => {
  for (const value of [null,undefined,'2026-12-03T04:05:06.123457Z','2026-11-31T00:00:00Z']) {
    assert.deepEqual(issue(source(line({x_ExportTime:value}))),{code:'date',file:'result.json',row:1,column:'x_ExportTime'});
  }
  for (const change of [
    {ChargePeriodStart:undefined},{ChargePeriodEnd:undefined},{ChargePeriodStart:'2026-02-29T00:00:00Z'},
    {ChargePeriodEnd:usage.ChargePeriodStart},{ChargePeriodEnd:'2026-11-30T21:59:59.999999Z'}
  ]) assert.equal(issue(source(line(change))).code,'date');
  const {rows} = ready(source(line({ChargePeriodStart:null}),line({ChargePeriodEnd:null})));
  assert.deepEqual(rows.map(row => [row.chargeStart,row.chargeEnd]),[
    [null,'2026-11-30T23:00:00.000000Z'],['2026-11-30T22:00:00.000000Z',null]
  ]);
});

test('retains the full record, JSON types and multiplicity when matching repartitioned data', () => {
  const first = line({x_Project:{Id:'project-a',Number:'1'}});
  const second = line({BillingCurrency:'JPY'});
  const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(first)).reverse()))
    .replace('"Id":"project-a","Number":"1"','"Number":"1","Id":"project-a"');
  const key = ready(source(first,first,second)).semanticKey;
  const input = source(first,first,second);
  input.parts = [{name:'a.jsonl',text:'\uFEFF'+second+'\n'+reordered},{name:'b.ndjson',text:reordered}];
  assert.equal(ready(input).semanticKey,key);
  assert.notEqual(ready(source(first,second)).semanticKey,key);
  assert.notEqual(ready(source(first,first.replace('"Number":"1"','"Number":1'),second)).semanticKey,key);
  assert.equal(issue(source(first.replace('"Id":"project-a"','"Id":"project-a","Id":"other"'))).code,'format');
  assert.equal(issue({...source(first),expectedRows:2}).code,'rows');
  assert.equal(issue(source(line({x_Labels:'名'.repeat(Math.ceil(gcpBillingLimits.bytes/3))}))).code,'limit');
});
