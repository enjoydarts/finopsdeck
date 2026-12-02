import assert from 'node:assert/strict';
import test from 'node:test';
import { azureFocusLimits, isAzureFocusPartName, parseAzureFocusExport, type AzureFocusSource } from '../src/lib/server/azure-focus-format.ts';

// Synthetic FocusCost data. The shared manifest layout is published in Microsoft's export tutorial.
const parent = '/providers/Microsoft.Billing/billingAccounts/Acme:EA_1';
const subscription = '29ca11a7-ccdd-4444-aaaa-b983f5a6e954';
const base: Record<string, string> = {
  BillingAccountId:parent+'/billingProfiles/ABCD-1234', BillingCurrency:'USD',
  BillingPeriodStart:'2026-11-01T00:00:00Z', BillingPeriodEnd:'2026-12-01T00:00:00Z',
  ChargePeriodStart:'2026-11-04T00:00:00Z', ChargePeriodEnd:'2026-11-05T00:00:00Z',
  BilledCost:'0.1', EffectiveCost:'0.2', ContractedCost:'0', ListCost:'2.5',
  ChargeCategory:'Usage', ChargeClass:'', ServiceName:'ストレージ', ResourceId:'', SubAccountId:subscription, x_note:''
};
const headers = Object.keys(base);
function csv(rows: Record<string,string>[], columns = headers) {
  const quote = (cell:string) => '"' + cell.replaceAll('"','""') + '"';
  return '\uFEFF' + [columns, ...rows.map(row => columns.map(h => row[h] ?? ''))]
    .map(cells => cells.map(quote).join(',')).join('\r\n') + '\r\n';
}
function source(files = [{name:'part0.csv',text:csv([base]),count:1}]) {
  const blobs = files.map(f => ({blobName:'folder with spaces/export/' + f.name, byteCount:Buffer.byteLength(f.text),dataRowCount:f.count}));
  return {
    manifest:JSON.stringify({manifestVersion:'2024-04-01', blobCount:blobs.length,
      byteCount:blobs.reduce((n,b) => n+b.byteCount,0), dataRowCount:blobs.reduce((n,b) => n+b.dataRowCount,0),
      exportConfig:{exportName:'Sample',resourceId:parent + '/providers/Microsoft.CostManagement/exports/Sample',type:'FocusCost',dataVersion:'1.0r2'},
      deliveryConfig:{fileFormat:'Csv',compressionMode:'None'},
      runInfo:{startDate:'2026-11-01T00:00:00',endDate:'2026-11-28T00:00:00Z',submittedTime:'2026-11-28T11:12:13.1234567Z',runId:'2fc92859-eb92-48ab-8c79-ed6ea9aa31e2'}, blobs}),
    parts:files.map(({name,text}) => ({name,text}))
  };
}
function withRow(change: Record<string,string>, columns = headers) {
  return source([{name:'part0.csv',text:csv([{...base,...change}],columns),count:1}]);
}
function edit(input: AzureFocusSource, fn:(manifest: ReturnType<typeof JSON.parse>) => void) {
  const manifest = JSON.parse(input.manifest);
  fn(manifest);
  return {...input, manifest:JSON.stringify(manifest)};
}
function ready(input:AzureFocusSource) {
  const result = parseAzureFocusExport(input);
  assert.equal(result.state,'ready',JSON.stringify(result.state === 'invalid' && result.issues));
  return result.dataset;
}
function issue(input:AzureFocusSource) {
  const result = parseAzureFocusExport(input);
  assert.equal(result.state,'invalid');
  return result.issues[0]!;
}

test('reconciles UTF-8 BOM, CRLF and quoted multiline records across all parts, preserving correction and true duplicates', () => {
  const correction = {...base,ChargeClass:'Correction',BilledCost:'-0.03',EffectiveCost:'-2.3E-8',
    ContractedCost:'9007199254740993.0001',ListCost:'-4',x_note:'cost, "corrected"\nby Azure'};
  const file = source([{name:'part0.csv',text:csv([correction,base,base]),count:3},
    {name:'part1.csv',text:csv([{...base,BillingCurrency:'JPY'}]),count:1}]);
  file.parts.reverse();
  const data = ready(file);
  assert.deepEqual(data.scope,{resourceId:parent.toLowerCase(),periodStart:'2026-11-01T00:00:00Z',periodEnd:'2026-11-28T00:00:00Z'});
  assert.equal(data.deliveredAt,'2026-11-28T11:12:13.1234567Z');
  assert.deepEqual(data.rows.map(r=>[r.file,r.row,r.chargeClass]),[['part0.csv',2,'Correction'],['part0.csv',4,null],['part0.csv',5,null],['part1.csv',2,null]]);
  const period = {billingStart:base.BillingPeriodStart,billingEnd:base.BillingPeriodEnd};
  assert.deepEqual(data.totals,[{...period,currency:'JPY',billed:'0.1',effective:'0.2',contracted:'0',list:'2.5'},
    {...period,currency:'USD',billed:'0.17',effective:'0.399999977',contracted:'9007199254740993.0001',list:'1'}]);
  assert.equal(data.rows[0]!.resourceId,null);
  assert.equal(data.rows[0]!.billingEnd,base.BillingPeriodEnd);
});

test('semantic identity ignores column order, partitioning, export/run names and decimal spelling; preserves extensions and multiplicity', () => {
  const other = {...base,x_note:'different'};
  const input = source([{name:'part0.csv',text:csv([base,other,base]),count:3}]);
  const again = source([{name:'repacked.csv',text:csv([other,{...base,BilledCost:'1E-1'}],headers.toReversed()),count:2},
    {name:'repacked2.csv',text:csv([base]),count:1}]);
  const renamed = edit(again,m=>{m.exportConfig.exportName='new';m.exportConfig.resourceId=parent.toUpperCase()+'/providers/Microsoft.CostManagement/exports/New';});
  assert.deepEqual(ready(input).scope,ready(renamed).scope);
  assert.equal(ready(input).semanticKey,ready(renamed).semanticKey);
  assert.notEqual(ready(input).semanticKey,ready(source([{name:'part0.csv',text:csv([base,base,base]),count:3}])).semanticKey);
  assert.notEqual(ready(input).semanticKey,ready(source([{name:'part0.csv',text:csv([base,other]),count:2}])).semanticKey);
});

test('accepts only the versioned uncompressed native multipart envelope with unambiguous JSON fields', () => {
  for (const [block,key,value] of [['exportConfig','type','ReservationRecommendations'],['exportConfig','dataVersion','1.0'],
    ['deliveryConfig','fileFormat','Parquet'],['deliveryConfig','compressionMode','Gzip']]) {
    assert.equal(issue(edit(source(),m=>{m[block!][key!]=value;})).code,'version');
  }
  assert.equal(issue(edit(source(),m=>{m.manifestVersion='2024';})).code,'version');
  assert.equal(issue({...source(),manifest:'{"blobCount":10,'+source().manifest.slice(1)}).code,'manifest');
  for (const value of ['null','[]','{','{}']) assert.equal(issue({...source(),manifest:value}).code,'manifest');
});

test('binds ARM scope to known subscription, billing account and billing profile paths, accepting consistent native identifiers', () => {
  const scoped = (p:string, change:Record<string,string>={}) =>
    edit(withRow(change,[...new Set([...headers,...Object.keys(change)])]),m=>{m.exportConfig.resourceId=p+'/providers/Microsoft.CostManagement/exports/Sample';});
  for (const p of ['/subscriptions/'+subscription,parent,parent+'/billingProfiles/ABCD-1234']) {
    assert.equal(ready(scoped(p)).scope.resourceId,p.toLowerCase());
  }
  ready(scoped('/subscriptions/'+subscription,{SubAccountId:'/subscriptions/'+subscription.toUpperCase()}));
  assert.equal(issue(scoped('/subscriptions/'+subscription,{SubAccountId:'incorrect'})).code,'scope');
  assert.equal(issue(scoped(parent,{x_BillingAccountId:'other'})).code,'scope');
  assert.equal(issue(scoped(parent+'/billingProfiles/ABCD-1234',{x_BillingProfileId:'other'})).code,'scope');
  ready(scoped(parent, {BillingAccountId:parent}));
  ready(scoped(parent, {BillingAccountId:parent.toUpperCase()+'/billingProfiles/Other',x_BillingProfileId:'Other',x_BillingAccountId:'Acme:EA_1'}));
  for (const [scope,billingId] of [[parent,'opaque'],[parent,parent+'other'],[parent,parent+'2/billingProfiles/ABCD-1234'],
    [parent+'/billingProfiles/ABCD-1234',parent],[parent+'/billingProfiles/ABCD-1234',parent+'/billingProfiles/ABCD-12345']]) {
    assert.equal(issue(scoped(scope!,{BillingAccountId:billingId!,x_BillingAccountId:'Acme:EA_1',x_BillingProfileId:''})).column,'BillingAccountId');
  }
  assert.equal(issue(scoped(parent,{x_BillingProfileId:'wrong-profile'})).column,'x_BillingProfileId');
  assert.equal(issue(scoped('/subscriptions/'+subscription,{x_BillingAccountId:'other'})).column,'x_BillingAccountId');
  for (const p of ['https://example.com'+parent,'/subscriptions/no-guid',parent+'/billingProfiles/..','/providers/Other/whatever/example']) {
    assert.equal(issue(scoped(p)).code,'scope');
  }
  assert.equal(issue(edit(source(),m=>{m.exportConfig.exportName='other';})).code,'scope');
});

test('preserves literal manifest period and submission precision, rejecting invalid dates and reversed bounds', () => {
  const converted = ready(edit(source(),m=>{m.runInfo.submittedTime='2026-11-02T11:12:13Z';m.runInfo.endDate='2026-11-01T00:00:00.1000000Z';}));
  assert.equal(converted.deliveredAt,'2026-11-02T11:12:13.0000000Z');
  assert.equal(converted.scope.periodEnd,'2026-11-01T00:00:00.1Z');
  for (const [key,value] of [['startDate','2026-02-30T00:00:00'],['endDate','2026-10-31T00:00:00Z'],['submittedTime','2026-11-02T00:00Z'],['submittedTime','foo']]) {
    assert.equal(issue(edit(source(),m=>{m.runInfo[key!]=value;})).code,'manifest');
  }
});

test('matches exact basenames once, rejecting unexpected files, missing parts, repeated blob basenames and unsafe paths', () => {
  const src = source();
  for (const p of ['../part0.csv','other/../part0.csv','/part0.csv','https://example.com/part0.csv',
    'folder/part0.csv?v=1','a%2F..%2F/part0.csv','folder\\part0.csv','x//part0.csv']) {
    assert.equal(issue(edit(src,m=>{m.blobs[0].blobName=p;})).code,'parts');
  }
  for (const name of ['../part0.csv','part0.csv\n','part0.csv.exe','%23.csv','/part0.csv','folder/part0.csv']) {
    assert.equal(isAzureFocusPartName(name),false);
  }
  const two = source([{name:'part0.csv',text:csv([base]),count:1},{name:'part1.csv',text:csv([base]),count:1}]);
  assert.equal(issue(edit(two,m=>{m.blobs[1].blobName='other/part0.csv';})).code,'parts');
  assert.equal(issue({...two,parts:[two.parts[0]!,two.parts[0]!]}).code,'parts');
  assert.equal(issue({...src,parts:[]}).code,'parts');
  assert.equal(issue({...src,parts:[{...src.parts[0]!,name:'Part0.csv'}]}).code,'parts');
});

test('rejects disputed total or per-file counts even if manifest totals alone reconcile', () => {
  const initial = source();
  for (const [field,reason] of [['byteCount','bytes'],['blobCount','parts'],['dataRowCount','rows']]) {
    assert.equal(issue(edit(initial,m=>{m[field!]++;})).code,reason);
  }
  const trimmedBom = {...initial,parts:initial.parts.map(part=>({...part,text:part.text.slice(1)}))};
  assert.equal(issue(trimmedBom).code,'bytes');
  assert.equal(issue(edit(initial,m=>{m.dataRowCount++;m.blobs[0].dataRowCount++;})).code,'rows');
  assert.equal(issue(edit(initial,m=>{m.byteCount++;m.blobs[0].byteCount++;})).code,'bytes');
  for (const invalid of [null,'1',-1,1.5]) {
    assert.equal(issue(edit(initial,m=>{m.blobs[0].dataRowCount=invalid;})).code,'manifest');
  }
});

test('requires the context and all four non-null cost axes, validating currencies, dates, corrections and exact decimals', () => {
  for (const key of headers.filter(k=>!['x_note','SubAccountId'].includes(k))) {
    assert.equal(issue(withRow({},headers.filter(k=>k!==key))).code,'header');
  }
  for (const key of ['BilledCost','EffectiveCost','ContractedCost','ListCost']) {
    assert.deepEqual(issue(withRow({[key]:''})),{code:'value',file:'part0.csv',row:2,column:key});
  }
  for (const [key,value] of [['BillingCurrency','ZZZ'],['BillingCurrency','usd'],['BillingAccountId',' '],
    ['ChargeCategory','refund'],['ChargeClass','other'],['BilledCost','=5'],['ListCost','NaN'],['ServiceName',''],
    ['ChargePeriodStart','2026-11-04T00:00Z'],['ChargePeriodEnd',base.ChargePeriodStart],['BillingPeriodStart','2026-11-31T00:00:00Z']]) {
    assert.equal(issue(withRow({[key!]:value!})).column,key);
  }
});

test('rejects malformed records, unknown standard headers, duplicate headers and mixed part schemas', () => {
  const broken = csv([{...base,x_note:'line 1\nline 2'}]) + '"bad';
  assert.deepEqual(issue(source([{name:'part0.csv',text:broken,count:2}])),{code:'value',file:'part0.csv',row:4});
  for (const extra of ['BilledCost','misspelt','x_','x_\n=unsafe']) {
    assert.equal(issue(withRow({},[...headers,extra])).code,'header');
  }
  const another = source([{name:'part0.csv',text:csv([base]),count:1},{name:'part1.csv',text:csv([base],[...headers,'Tags']),count:1}]);
  assert.equal(issue(another).code,'header');
});

test('tracks formula safety per file across untrusted cells including extensions and preserves signed known numeric columns', () => {
  const cols = [...headers,'PricingQuantity'];
  const signed = {...base,BilledCost:'-1',PricingQuantity:'-0.1'};
  const src = source([{name:'part0.csv',text:csv([signed],cols),count:1},
    {name:'part1.csv',text:csv([{...signed,x_note:'\t\uFEFF＋1+1'}],cols),count:1}]);
  assert.deepEqual(ready(src).parts,[{name:'part0.csv',csvSafe:true},{name:'part1.csv',csvSafe:false}]);
  assert.equal(ready(withRow({x_note:'-0.1'})).parts[0]!.csvSafe,false);
});

test('enforces byte, manifest, partition, row, column and decimal expansion budgets', () => {
  assert.deepEqual(azureFocusLimits,{manifestBytes:16384,bytes:393216,parts:12,rows:1000,columns:128});
  const huge = withRow({x_note:'界'.repeat(140000)});
  assert.equal(issue(huge).code,'limit');
  assert.equal(issue({...source(),manifest:' '.repeat(16385)}).code,'limit');
  assert.equal(issue(source(Array.from({length:13},(_,i)=>({name:'p'+i+'.csv',text:csv([base]),count:1})))).code,'limit');
  assert.equal(issue(withRow({},[...headers,...Array.from({length:115},(_,i)=>'x_v'+i)])).code,'limit');
  assert.equal(issue(source([{name:'part0.csv',text:csv(Array.from({length:1001},()=>base)),count:1001}])).code,'limit');
  assert.equal(issue(withRow({ListCost:'1E99999999'})).code,'limit');
});

test('returns null ServiceName on Azure purchases and adjustments with no service mapping', () => {
  for (const ChargeCategory of ['Purchase','Adjustment']) {
    assert.equal(ready(withRow({ChargeCategory,ServiceName:''})).rows[0]!.service,null);
  }
  assert.equal(issue(withRow({ChargeCategory:'Usage',ServiceName:''})).column,'ServiceName');
});

test('separates each billing window even for the same currency and charge dates', () => {
  const previous = {...base,BillingPeriodStart:'2026-10-01T00:00:00Z',BillingPeriodEnd:base.BillingPeriodStart!,
    ChargeClass:'Correction',BilledCost:'-0.1',EffectiveCost:'0',ContractedCost:'10',ListCost:'12'};
  const input = source([{name:'part0.csv',text:csv([base,previous]),count:2}]);
  assert.deepEqual(ready(input).totals,[
    {currency:'USD',billingStart:previous.BillingPeriodStart,billingEnd:previous.BillingPeriodEnd,billed:'-0.1',effective:'0',contracted:'10',list:'12'},
    {currency:'USD',billingStart:base.BillingPeriodStart,billingEnd:base.BillingPeriodEnd,billed:'0.1',effective:'0.2',contracted:'0',list:'2.5'}
  ]);
  const empty = ready(source([{name:'part0.csv',text:csv([]),count:0}]));
  assert.deepEqual(empty.rows,[]);
  assert.deepEqual(empty.totals,[]);
});

test('bounds the number of billing-window/currency totals at 64', () => {
  const rows = Array.from({length:65},(_,i)=>({...base,BillingPeriodStart:new Date(Date.UTC(2026,0,1+i)).toISOString().replace('.000Z','Z')}));
  const report = (count:number) => source([{name:'part0.csv',text:csv(rows.slice(0,count)),count}]);
  assert.equal(ready(report(64)).totals.length,64);
  assert.equal(issue(report(65)).code,'limit');
});

test('adds bounded extreme decimals exactly even when expanded values exceed 128 digits', () => {
  const large = '1'+'0'.repeat(100)+'E100';
  const tiny = '1E-100';
  const rows = [large,tiny,'-'+large].map(BilledCost=>({...base,BilledCost}));
  assert.equal(ready(source([{name:'part0.csv',text:csv(rows),count:3}])).totals[0]!.billed,'0.'+'0'.repeat(99)+'1');
  assert.equal(issue(withRow({BilledCost:'0'.repeat(129)})).code,'limit');
});

test('rejects JS strings which cannot round-trip through UTF-8 encoding', () => {
  assert.equal(issue(withRow({x_note:'bad\uD800'})).code,'bytes');
  ready(withRow({x_note:'safe🪪'}));
});

test('raw CSV safety checks formula-like text at common delimiter boundaries and through quotes', () => {
  for (const separator of [';',',','\t','\n','\r\n']) {
    const description = 'memo'+separator+' "\uFEFF=1+1';
    const input = withRow({ChargeDescription:description},[...headers,'ChargeDescription']);
    assert.equal(ready(input).parts[0]!.csvSafe,false);
  }
  assert.equal(ready(withRow({x_note:"'=1+1"})).parts[0]!.csvSafe,false);
  assert.equal(ready(withRow({BilledCost:'-2E-3',x_note:'normal; more, detail'})).parts[0]!.csvSafe,true);
});
