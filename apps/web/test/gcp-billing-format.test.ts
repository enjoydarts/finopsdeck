import assert from 'node:assert/strict';
import test from 'node:test';
import {
  gcpBillingLimits, normalizeGcpBillingTimestamp, parseGcpBillingExport,
  type GcpBillingSource
} from '../src/lib/server/gcp-billing-format.ts';

const base = {
  billing_account_id:'123456-ABCDEF-123456', invoice:{month:'202612'},
  service:{id:'6F81', description:'Compute Engine'}, sku:{id:'A1', description:'CPU'},
  project:{id:'demo'}, usage_start_time:'2026-11-30T23:00:00Z',
  usage_end_time:'2026-12-01T00:00:00Z', export_time:'2026-12-01 01:02:03.123456 UTC',
  currency:'USD', cost_type:'regular', cost:0, credits:[]
};
function source(...lines:string[]):GcpBillingSource {
  return {accountId:'123456-abcdef-123456',invoiceMonth:'2026-12',capturedAt:'2026-12-01T01:02:03.123456Z',
    expectedRows:lines.length,parts:[{name:'p0.jsonl',text:lines.join('\r\n')+'\r\n'}]};
}
function line(fields:Record<string,unknown> = {}) { return JSON.stringify({...base,...fields}); }
function ready(input:GcpBillingSource) {
  const result = parseGcpBillingExport(input);
  assert.equal(result.state,'ready',JSON.stringify(result.state === 'invalid' && result.issues));
  return result.dataset;
}
function issue(input:GcpBillingSource) {
  const result = parseGcpBillingExport(input);
  assert.equal(result.state,'invalid');
  return result.issues[0]!;
}

test('keeps the decimal precision of native JSON cost and signed credits, including negative adjustments and reversals', () => {
  const usage = line({credits:[{amount:-0.123456789},{amount:2.1e-8}]}).replace('"cost":0','"cost":9007199254740993.000000009');
  const adjustment = line({cost_type:'adjustment',cost:-3.5,project:null,service:null,sku:null,usage_end_time:base.usage_start_time});
  const dataset = ready(source(usage,adjustment,usage,line({currency:'JPY'})));
  assert.deepEqual(dataset.scope,{accountId:base.billing_account_id,invoiceMonth:'202612'});
  assert.deepEqual(dataset.rows[0],{file:'p0.jsonl',row:1,currency:'USD',costType:'regular',
    usageStart:'2026-11-30T23:00:00.000000Z',usageEnd:'2026-12-01T00:00:00.000000Z',
    exportTime:'2026-12-01T01:02:03.123456Z',service:'Compute Engine',sku:'CPU',project:'demo',
    gross:'9007199254740993.000000009',credits:'-0.123456768',net:'9007199254740992.876543241'});
  assert.equal(dataset.rows[1]!.project,null);
  assert.deepEqual(dataset.totals,[
    {currency:'JPY',gross:'0',credits:'0',net:'0'},
    {currency:'USD',gross:'18014398509481982.500000018',credits:'-0.246913536',net:'18014398509481982.253086482'}
  ]);
});

test('requires an explicit repeated credits field and an exact finite amount for each entry', () => {
  for (const credits of [undefined,null,{},[{}],[null],[{amount:null}],[{amount:'NaN'}],[{amount:'0\n'}]]) {
    assert.equal(issue(source(line({credits}))).code,'value');
  }
  for (const cost of [undefined,null,'',false,{},'Infinity','3\n']) assert.equal(issue(source(line({cost}))).column,'cost');
  for (const amount of ['1e10000','0.'+'0'.repeat(126)+'1']) assert.equal(issue(source(line({cost:amount}))).code,'limit');
  assert.equal(ready(source(line({cost:'-0.000',credits:[{amount:'1.2e-8'},{amount:'-1.2e-8'}]}))).rows[0]!.net,'0');
});

test('validates cost type and optional dimension shapes without creating labels for missing dimensions', () => {
  for (const cost_type of ['regular','tax','adjustment','rounding_error']) {
    const data = ready(source(line({cost_type,project:undefined,service:{id:'GCE'},sku:{description:null}})));
    assert.deepEqual([data.rows[0]!.costType,data.rows[0]!.service,data.rows[0]!.sku,data.rows[0]!.project],[cost_type,'GCE',null,null]);
  }
  for (const [field,value] of [['cost_type','unknown'],['currency','USD\n'],['currency','XYZ'],['service',[]],['service',{id:false,description:'name'}],
    ['sku','SKU'],['sku',{description:3}],['project',{id:2}],['project',false]] as const) {
    assert.equal(issue(source(line({[field]:value}))).code,'value');
  }
});

test('retains multiplicity, additional native fields and JSON types in order-independent identity', () => {
  const first = line({labels:[{key:'x',value:'y'}],extra:{a:1,b:2}});
  const reversed = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(first)).reverse()))
    .replace('{"a":1,"b":2}','{"b":2,"a":1}');
  const second = line({cost:-1});
  const initial = ready(source(first,first,second)).semanticKey;
  const repartitioned = source(second,reversed,reversed);
  repartitioned.parts = [{name:'renamed.json',text:second+'\n'+reversed},{name:'another.ndjson',text:reversed}];
  assert.equal(ready(repartitioned).semanticKey,initial);
  for (const changed of [first.replace('"x"','"z"'),first.replace('"a":1','"a":"1"'),first.replace('"a":1','"a":{"source":"1"}')]) {
    assert.notEqual(ready(source(changed,first,second)).semanticKey,initial);
  }
  assert.notEqual(ready(source(first,second)).semanticKey,initial);
});

test('rejects missing or mixed account and invoice scope at the source position', () => {
  for (const change of [{billing_account_id:'ABCDEF-ABCDEF-ABCDEF'},{billing_account_id:null},{billing_account_id:undefined},
    {invoice:{}},{invoice:[]},{invoice:{month:'202611'}},{invoice:{month:'2026-12'}}]) {
    const problem = issue(source(line(),line(change)));
    assert.deepEqual([problem.code,problem.file,problem.row],['scope','p0.jsonl',2]);
  }
  for (const change of [{accountId:'123456-ABCDEF-123456\n'},{invoiceMonth:'202613'},{invoiceMonth:'000001'},{invoiceMonth:'12'}]) {
    assert.equal(issue({...source(line()),...change}).code,'scope');
  }
});

test('does not accept the resource dimension from the Detailed billing export as a Standard row', () => {
  for (const resource of [null,{global_name:'//compute.googleapis.com/projects/demo/zones/a/instances/test'}]) {
    assert.deepEqual(issue(source(line(),line({resource}))),{code:'source',file:'p0.jsonl',row:2,column:'resource'});
  }
});

test('preserves UTC microseconds, validates calendar boundaries, usage intervals and delivery chronology', () => {
  assert.equal(normalizeGcpBillingTimestamp('2024-02-29 00:00:00.1 UTC'),'2024-02-29T00:00:00.100000Z');
  for (const invalid of ['2025-02-29T01:02:03Z','0000-01-01T00:00:00Z','2026-01-01T24:00:00Z',
    '2026-12-01T01:02:03.1234567Z','2026-12-01T01:02:03+09:00','2026-12-01T01:02:03','2026-12-01T01:02:03Z\n',null]) {
    assert.equal(normalizeGcpBillingTimestamp(invalid),null);
  }
  assert.equal(issue({...source(line()),capturedAt:'2026-12-01T01:02:03.123455Z'}).column,'export_time');
  for (const field of ['usage_start_time','usage_end_time','export_time']) assert.equal(issue(source(line({[field]:null}))).column,field);
  assert.equal(issue(source(line({usage_end_time:'2026-10-01T00:00:00Z'}))).column,'usage_end_time');
  assert.equal(issue(source(line({usage_end_time:base.usage_start_time}))).column,'usage_end_time');
});

test('enforces declared row count, filenames, byte and part ceilings, NDJSON grammar and duplicate member rejection', () => {
  const valid = source(line());
  for (const expectedRows of [0,-1,1.5,2]) assert.equal(issue({...valid,expectedRows}).code,'rows');
  assert.equal(issue({...valid,expectedRows:gcpBillingLimits.rows+1}).code,'limit');
  for (const name of ['../p.json','.json','foo.csv','a.json\n','p/.json']) {
    assert.equal(issue({...valid,parts:[{name,text:line()}]}).code,'parts');
  }
  assert.equal(issue({...valid,parts:[]}).code,'parts');
  assert.equal(issue({...valid,parts:[valid.parts[0]!,valid.parts[0]!]}).code,'parts');
  assert.equal(issue({...valid,parts:Array(gcpBillingLimits.parts+1).fill(valid.parts[0])}).code,'limit');
  assert.equal(issue(source(line({label:'名'.repeat(Math.ceil(gcpBillingLimits.bytes/3))}))).code,'limit');
  for (const bad of ['[{}]','null','{"a":1,}',line().replace('"cost":0','"cost":1,"cost":0'),
    line({labels:[{key:'x'}]}).replace('"key":"x"','"key":"y","k\\u0065y":"x"'),line()+'\n\n'+line()]) {
    assert.equal(issue(source(bad)).code,'format');
  }
});
