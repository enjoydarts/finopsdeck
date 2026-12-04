import assert from 'node:assert/strict';
import test from 'node:test';
import { awsFocusLimits, isAwsFocusPartName, parseAwsFocusExport, parseAwsFocusS3Delivery,
  parseAwsFocusS3ManifestUri, type AwsFocusSource } from '../src/lib/server/aws-focus-format.ts';

const arn = 'arn:aws:bcm-data-exports:us-east-1:111122223333:export/demo-monthly-12345678-1234-1234-1234-123456789012';
const executionId = '0ec59f4a-239a-44dd-a71b-fce260029af4';
const prefix = 's3://sample-billing/prefix/demo-monthly/data/BILLING_PERIOD=2026-11/';
const name1 = 'demo-monthly-00001.csv.gz';
const name2 = 'demo-monthly-00002.csv.gz';
const billingStart = '2026-11-01T00:00:00Z';
const billingEnd = '2026-12-01T00:00:00Z';
const base: Record<string,string> = {
  BillingAccountId:'000000000001', SubAccountId:'000000000002', BillingAccountType:'Management Account',
  BillingCurrency:'USD', BillingPeriodStart:billingStart, BillingPeriodEnd:billingEnd,
  ChargePeriodStart:'2026-11-10T00:00:00.016Z', ChargePeriodEnd:'2026-11-11T00:00:00Z',
  ChargeCategory:'Usage', ChargeClass:'', InvoiceId:'', ServiceName:'Amazon EC2', ResourceId:'',
  BilledCost:'0.1', EffectiveCost:'-0.0100', ContractedCost:'2e-3', ListCost:'9007199254740993.00000001',
  CapacityReservationStatus:'', x_ServiceCode:'AmazonEC2', Tags:'{}'
};
const headers = Object.keys(base);
function csv(rows:Record<string,string>[], names = headers) {
  return '\uFEFF' + [names,...rows.map(row=>names.map(name=>row[name] ?? ''))]
    .map(values=>values.map(v=>'"' + v.replaceAll('"','""') + '"').join(',')).join('\r\n') + '\r\n';
}
function source(files = [{name:name1,rows:[base]}], names = headers):AwsFocusSource {
  const columns = names.map(name=>{
    const type = name.endsWith('Cost') ? 'double' : /Period(Start|End)$/.test(name) ? 'timestamp_milliseconds'
      : name === 'Tags' ? 'map <string, string>' : 'string';
    return {name,type};
  });
  return {
    manifest:JSON.stringify({exportArn:arn,executionId,columns,dataFiles:files.map(f=>prefix + f.name),
      additionalOutputFiles:[], additionalInfo:{rowCount:files.reduce((n,f)=>n+f.rows.length,0)}}),
    parts:files.map(f=>({name:f.name,text:csv(f.rows,names)}))
  };
}
function edit(input:AwsFocusSource, change:(manifest:ReturnType<typeof JSON.parse>)=>void) {
  const manifest = JSON.parse(input.manifest);
  change(manifest);
  return {...input, manifest:JSON.stringify(manifest)};
}
function ready(input:AwsFocusSource) {
  const result = parseAwsFocusExport(input);
  assert.equal(result.state, 'ready', JSON.stringify(result));
  return result.dataset;
}
function invalid(input:AwsFocusSource) {
  const result = parseAwsFocusExport(input);
  assert.equal(result.state, 'invalid');
  return result.issues[0]!;
}

test('keeps every signed line and totals four independent costs per paying account and currency', () => {
  const refund = {...base,BilledCost:'-0.05',ContractedCost:'-0.002',ChargeCategory:'Credit',ChargeClass:'Correction',
    ChargePeriodStart:'2026-09-01T00:00:00Z',ChargePeriodEnd:'2026-10-01T00:00:00Z',SubAccountId:'',InvoiceId:'inv-42'};
  const input = source([{name:name1,rows:[base,base,refund]}, {name:name2,rows:[
    {...base,BillingAccountId:'000000000003'}, {...base,BillingCurrency:'EUR'}]}]);
  input.parts.reverse();
  const data = ready(input);
  assert.deepEqual(data.scope,{exportArn:arn,billingMonth:'2026-11'});
  assert.equal(data.executionId,executionId);
  assert.equal(data.dataVersion,'1.2');
  assert.equal(data.rows.length,5);
  assert.deepEqual(data.rows[2],{file:name1,row:4,billingAccountId:'000000000001',subAccountId:null,invoiceId:'inv-42',invoiceIssuerName:null,
    currency:'USD',chargeCategory:'Credit',chargeClass:'Correction',service:'Amazon EC2',resourceId:null,billingStart,billingEnd,
    chargeStart:'2026-09-01T00:00:00Z',chargeEnd:'2026-10-01T00:00:00Z', billed:'-0.05',effective:'-0.01',
    contracted:'-0.002',list:'9007199254740993.00000001'});
  assert.equal(data.totals.length,3);
  assert.deepEqual(data.totals.find(t=>t.currency === 'USD' && t.billingAccountId === '000000000001'), {
    currency:'USD',billingAccountId:'000000000001',billingStart,billingEnd,lines:3,billed:'0.15',effective:'-0.03',
    contracted:'0.002',list:'27021597764222979.00000003'});
  assert.deepEqual(data.parts,[{name:name1,csvSafe:true},{name:name2,csvSafe:true}]);
});

test('keeps exact invoice identity and treats blank or unprojected identity as unknown', () => {
  const names = [...headers,'InvoiceIssuerName','ProviderName'];
  const rows = [
    {...base,InvoiceIssuerName:' Seller, Inc. ',InvoiceId:' 42 ',ProviderName:'AWS'},
    {...base,InvoiceIssuerName:'  ',InvoiceId:' ',ProviderName:'AWS'}
  ];
  const parsed = ready(source([{name:name1,rows}],names));
  assert.deepEqual(parsed.rows.map(r => [r.invoiceIssuerName,r.invoiceId]),[[' Seller, Inc. ',' 42 '],[null,null]]);
  assert.equal(ready(source()).rows[0]!.invoiceIssuerName,null);
});

test('accepts create-new execution folders, quoted delimiters, embedded newlines and an empty header-only part', () => {
  const data = ready(edit(source([{name:name1,rows:[{...base,ServiceName:'Object "A",\n東京'},base]},
    {name:name2,rows:[]}]),m=>{
    m.FocusVersion = '1.2';
    m.dataFiles = m.dataFiles.map((uri:string)=>uri.replace(prefix,prefix+'20261115T100000Z-'+executionId+'/'));
    m.dataFiles.reverse();
  }));
  assert.deepEqual(data.rows.map(r=>[r.service,r.row]),[['Object "A",\n東京',2],['Amazon EC2',4]]);
});

test('binds each chunk to the export ARN, one S3 delivery directory and the manifest execution', () => {
  const input = source([{name:name1,rows:[base]},{name:name2,rows:[base]}]);
  for (const path of [
    prefix.replace('sample-billing','different-bucket')+name2, prefix.replace('/prefix/','/other/')+name2,
    prefix.replace('2026-11','2026-10')+name2, prefix+'20261115T100000Z-'+executionId+'/'+name2,
    prefix+'20261115T100000Z-wrong/'+name2, prefix.replace('s3://','https://')+name2,
    prefix.replace('/prefix/','/../')+name2, prefix.replace('/prefix/','/%2F/')+name2,
    prefix+'junk-'+executionId+'/'+name2, prefix+name1, prefix+'demo-monthly-00004.csv.gz',
    prefix.replace('/demo-monthly/data','/another/data')+name2, prefix+name2+'\n'
  ]) assert.equal(invalid(edit(input,m=>{ m.dataFiles[1] = path; })).code,'parts',path);
  assert.equal(invalid(edit(input,m=>{m.exportArn=arn.replace('demo-monthly','other');})).code,'parts');
  assert.equal(invalid(edit(input,m=>{m.exportArn=arn.replace('bcm-data-exports','s3');})).code,'scope');
  assert.equal(invalid({...input,parts:[input.parts[0]!,input.parts[0]!]}).code,'parts');
  assert.equal(invalid({...input,parts:input.parts.slice(1)}).code,'parts');
  assert.equal(invalid({...input,parts:[...input.parts,{name:'extra.csv.gz',text:''}]}).code,'parts');
  for (const name of ['demo.csv.gz','../'+name1,name1+'\n','demo-00000.csv.gz','demo-00001.csv',null]) {
    assert.equal(isAwsFocusPartName(name),false);
  }
  assert.equal(isAwsFocusPartName(name1),true);
});

test('requires AWS native schema evidence, exact ordered CSV headers and supported manifest versions', () => {
  const input = source();
  for (const name of ['BillingAccountType','CapacityReservationStatus','x_ServiceCode']) {
    assert.equal(invalid(source(undefined,headers.filter(n=>n!==name))).code,'version',name);
  }
  assert.equal(invalid(source(undefined,headers.filter(n=>n!=='ContractedCost'))).code,'header');
  for (const position of ['FocusVersion','focusVersion']) {
    assert.equal(invalid(edit(input,m=>{m[position]='1.0';})).code,'version');
    assert.equal(invalid(edit(input,m=>{m.additionalInfo[position]='1.0';})).code,'version');
  }
  assert.equal(invalid(edit(input,m=>{m.columns[0].type='double';})).code,'header');
  assert.equal(invalid(edit(input,m=>{m.columns.reverse();})).code,'header');
  assert.equal(invalid(edit(input,m=>{m.columns.push(m.columns[0]);})).code,'header');
  assert.equal(invalid({...input,manifest:input.manifest.replace('"rowCount":1','"rowCount":0,"rowCount":1')}).code,'manifest');
  assert.equal(invalid(edit(input,m=>{m.additionalInfo.rowCount='1';})).code,'manifest');
  assert.equal(invalid(edit(input,m=>{m.additionalInfo.rowCount=2;})).code,'rows');
});

test('reports the position of invalid amounts, account identifiers, dates and month boundaries', () => {
  const cases: [string,string,string][] = [
    ['BillingCurrency','ZZZ','value'],['BillingAccountId','12','value'],['SubAccountId','USD','value'],
    ['BillingAccountType','','value'],['ChargeClass','Original','value'],['ChargeCategory','Refund','value'],
    ['BilledCost','','value'],['EffectiveCost','Infinity','value'],['ContractedCost','1e1000','limit'],
    ['ListCost','1\n','value'],['ChargePeriodStart','2026-11-01 00:00:00','value'],
    ['ChargePeriodStart','2026-11-01T00:00:00+01:00','value'],['ChargePeriodEnd','2026-11-31T00:00:00Z','value'],
    ['ChargePeriodEnd','2026-11-10T00:00:00.015Z','value'],['BillingPeriodStart','2026-11-02T00:00:00Z','scope'],
    ['BillingPeriodEnd','2026-11-30T00:00:00Z','scope']
  ];
  for (const [column,value,code] of cases) {
    const input = source([{name:name1,rows:[{...base,[column]:value}]}]);
    assert.deepEqual(invalid(input),{code,file:name1,row:2,column},column);
  }
});

test('classifies formula-like text across the full original CSV, including optional columns', () => {
  const data = ready(source([{name:name1,rows:[base]}, {name:name2,rows:[{...base,Tags:'details;\t\u200b＝1'}]}]));
  assert.deepEqual(data.parts,[{name:name1,csvSafe:true},{name:name2,csvSafe:false}]);
});

test('bounds UTF-8 bytes, columns and declared and actual row count and rejects malformed records', () => {
  const input = source();
  const withText = (text:string)=>({...input,parts:[{name:name1,text}]});
  assert.equal(invalid(withText('東'.repeat(Math.ceil(awsFocusLimits.bytes / 3)))).code,'limit');
  assert.equal(invalid(withText('\udfff')).code,'bytes');
  assert.equal(invalid({...input,manifest:' '.repeat(awsFocusLimits.manifestBytes+1)}).code,'limit');
  assert.equal(invalid(edit(input,m=>{m.additionalInfo.rowCount=awsFocusLimits.rows+1;})).code,'limit');
  const compact:Record<string,string> = {...base,EffectiveCost:'0',ContractedCost:'0',ListCost:'0',ServiceName:'S',x_ServiceCode:'',Tags:''};
  const excessRows = [headers.join(','),...Array(awsFocusLimits.rows+1).fill(headers.map(h=>compact[h] ?? '').join(','))].join('\n');
  assert.deepEqual(invalid(withText(excessRows)),{code:'limit',file:name1,row:1002});
  assert.equal(invalid(edit(input,m=>{m.columns=Array(awsFocusLimits.columns+1).fill(m.columns[0]);})).code,'limit');
  assert.equal(invalid(withText(csv([base])+'too,few\n')).code,'value');
  assert.equal(invalid(withText(csv([base])+'"unclosed')).code,'value');
  assert.equal(invalid(withText('')).code,'header');
});

test('accepts an opaque AWS delivery timestamp with the exact execution ID suffix', () => {
  const input = source();
  const withFolder = (folder:string)=>edit(input,m=>{m.dataFiles = [prefix+folder+'/'+name1];});
  assert.equal(ready(withFolder('20261115-035722.264-'+executionId)).executionId,executionId);
  assert.equal(invalid(withFolder('-'+executionId)).code,'parts');
  assert.equal(invalid(withFolder('20261115-035722.264-other')).code,'parts');
});

const run = '20261115-035722.264-'+executionId;
const manifestUri = prefix.replace('/data/','/metadata/')+run+'/demo-monthly-Manifest.json';
function selected(uri = manifestUri) {
  const result = parseAwsFocusS3ManifestUri(uri);
  assert.ok(result,uri);
  return result;
}

test('derives exact S3 object keys for a create-new execution and sorts its declared CSV chunks', () => {
  const value = selected();
  const rootKey = 'prefix/demo-monthly/';
  const suffix = 'BILLING_PERIOD=2026-11/'+run+'/';
  assert.deepEqual(value,{bucket:'sample-billing',key:rootKey+'metadata/'+suffix+'demo-monthly-Manifest.json',
    directory:rootKey+'data/'+suffix,exportName:'demo-monthly',billingMonth:'2026-11',run});
  const input = edit(source([{name:name1,rows:[base]},{name:name2,rows:[]}]),m=>{
    m.dataFiles = [prefix+run+'/'+name2,prefix+run+'/'+name1];
    m.additionalOutputFiles = [{artifactType:'sql',name:'elsewhere.sql'}];
  });
  assert.deepEqual(parseAwsFocusS3Delivery(input.manifest,value),{state:'ready',
    parts:[{name:name1,key:value.directory+name1},{name:name2,key:value.directory+name2}]});
  const another = manifestUri.replace('/prefix/','/regional/metadata/').replace('2026-11','2027-01');
  assert.equal(selected(another).directory,'regional/metadata/demo-monthly/data/BILLING_PERIOD=2027-01/'+run+'/');
  assert.equal(selected(manifestUri.replace('/prefix/','/')).billingMonth,'2026-11');
});

test('accepts only execution-scoped named metadata objects in a valid billing partition', () => {
  for (const invalid of [null,'',manifestUri.replace(run+'/',''),manifestUri.replace(run+'/','latest/'),
    manifestUri.replace('/metadata/','/data/'),manifestUri.replace('demo-monthly-Manifest','Manifest'),
    manifestUri.replace('demo-monthly-Manifest','another-Manifest'),manifestUri.replace('2026-11','0000-11'),
    manifestUri.replace('2026-11','2026-13'),manifestUri.replace('BILLING_PERIOD','MONTH'),
    manifestUri.replace(executionId,'test-execution'),manifestUri.replace(executionId,executionId.slice(1)),
    manifestUri.replace(executionId,executionId.replace('f','g')),manifestUri.replace(run,executionId),
    manifestUri.replace('s3://','https://'),manifestUri.replace('sample-billing','Sample-billing'),
    ...['','..','.','%2e%2e','odd?query','x#fragment','x\\y','line\nbreak'].map(p=>manifestUri.replace('/prefix/','/'+p+'/')),
    manifestUri+'?versionId=1',manifestUri.replace(run,run+'/extra'),manifestUri+'\n']) {
    assert.equal(parseAwsFocusS3ManifestUri(invalid),null,String(invalid));
  }
  const value = selected();
  const room = 1024-value.key.length;
  assert.equal(selected(manifestUri.replace('prefix','prefix'+'x'.repeat(room))).key.length,1024);
  assert.equal(parseAwsFocusS3ManifestUri(manifestUri.replace('prefix','prefix'+'x'.repeat(room+1))),null);
});

test('binds even a single S3 declaration to the selected bucket, literal prefix, export, month and run', () => {
  const value = selected();
  const part = prefix+run+'/'+name1;
  for (const uri of [prefix+name1,part.replace('sample-billing','sample-billing-other'),part.replace('/prefix/','/prefix-other/'),
    part.replace('/prefix/','/prefix/else/'),part.replace('/prefix/','/%70refix/'),part.replace('2026-11','2026-12'),
    part.replace(run,'20261116-035722.264-'+executionId),part.replace(run,run+'-other'),
    part.replaceAll('demo-monthly','different'),part.replace('.csv.gz','.snappy.parquet')]) {
    const input = edit(source(),m=>{m.dataFiles = [uri];});
    assert.equal(parseAwsFocusS3Delivery(input.manifest,value).state,'invalid',uri);
  }
  const input = edit(source(),m=>{m.dataFiles=[part];});
  for (const [code,manifest] of [
    ['parts',edit(input,m=>{m.executionId='other';}).manifest],
    ['parts',edit(input,m=>{m.executionId=executionId.split('-').at(-1);}).manifest],
    ['parts',edit(input,m=>{m.executionId=executionId.toUpperCase();}).manifest],
    ['parts',edit(input,m=>{m.dataFiles=[];}).manifest],
    ['parts',edit(input,m=>{m.dataFiles=[part,part];}).manifest],
    ['version',edit(input,m=>{m.FocusVersion='1.0';}).manifest],
    ['header',edit(input,m=>{m.columns=[];}).manifest],
    ['limit',edit(input,m=>{m.dataFiles=Array(awsFocusLimits.parts+1).fill(part);}).manifest],
    ['scope','{}'],
    ['manifest','{']
  ] as const) assert.deepEqual(parseAwsFocusS3Delivery(manifest,value),{state:'invalid',issues:[{code}]});
});

test('reads a near-limit quoted record and reports a typed issue if its closing quote is lost', () => {
  const service = 's'.repeat(244 * 1024);
  const input = source([{name:name1,rows:[{...base,ServiceName:service}]}]);
  assert.equal(ready(input).rows[0]!.service?.length,244 * 1024);
  const before = input.parts[0]!.text.indexOf(service);
  const bad = {...input,parts:[{name:name1,text:input.parts[0]!.text.slice(0,before+service.length)}]};
  assert.deepEqual(invalid(bad),{code:'value',file:name1,row:2});
});

test('keeps the combined payer and currency totals view within its group budget', () => {
  const rows = Array.from({length:65},(_,i)=>({...base,BillingAccountId:String(i+1).padStart(12,'0')}));
  assert.equal(ready(source([{name:name1,rows:rows.slice(0,64)}])).totals.length,64);
  assert.deepEqual(invalid(source([{name:name1,rows}])),{code:'limit',file:name1,row:66});
});

test('an explicit AWS FOCUS 1.2 version supports native projections of the report columns', () => {
  const names = headers.filter(name=>!['BillingAccountType','CapacityReservationStatus','x_ServiceCode'].includes(name));
  const projected = source(undefined,names);
  assert.equal(ready(edit(projected,m=>{m.FocusVersion='1.2';})).rows[0]!.subAccountId,base.SubAccountId);
  assert.equal(ready(edit(projected,m=>{m.additionalInfo.FocusVersion='1.2';})).rows[0]!.billed,'0.1');
  assert.equal(invalid(projected).code,'version');
  const missingCost = source(undefined,names.filter(name=>name!=='EffectiveCost'));
  assert.equal(invalid(edit(missingCost,m=>{m.FocusVersion='1.2';})).code,'header');
});
test('S3 prefix punctuation remains literal when matching one delivery', () => {
  const input = source([{name:name1,rows:[base]},{name:name2,rows:[base]}]);
  const raw = edit(input,m=>{m.dataFiles=m.dataFiles.map((uri:string)=>uri.replace('/prefix/','/raw%2F?#/'));});
  assert.equal(ready(raw).rows.length,2);
  assert.equal(invalid(edit(raw,m=>{m.dataFiles[1]=m.dataFiles[1].replace('%2F','%2f');})).code,'parts');
});
test('quoted embedded CRLF and formula-like prefixes retain their physical location and safety flag', () => {
  const rows = [{...base,Tags:"first;\r\n\u200b '＝1\nlast"},base];
  const data = ready(source([{name:name1,rows}]));
  assert.equal(data.parts[0]!.csvSafe,false);
  assert.equal(data.rows[1]!.row,5);
  const clean = ready(source([{name:name1,rows:[{...base,Tags:'A=B ;   ten-plus'}]}]));
  assert.equal(clean.parts[0]!.csvSafe,true);
});

test('sums mixed decimal scales across opposite signs and preserves a surviving small charge', () => {
  const extremes = ['9e100','-9e100','1e-100','-1e-100','1e-99'];
  const data = ready(source([{name:name1,rows:extremes.map((value,i)=>({...base,
    BilledCost:value,EffectiveCost:i%2?'1':'-1',ContractedCost:'-0',ListCost:'1.02000'}))}]));
  const total = data.totals[0]!;
  assert.equal(total.billed,'0.'+'0'.repeat(98)+'1');
  assert.equal(total.effective,'-1');
  assert.equal(total.contracted,'0');
  assert.equal(total.list,'5.1');
});
