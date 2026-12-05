import assert from 'node:assert/strict';
import test from 'node:test';
import * as format from '../src/lib/server/aws-focus-format.ts';
import type { AwsFocusSource } from '../src/lib/server/aws-focus-format.ts';

const arn = 'arn:aws:bcm-data-exports:us-east-1:111122223333:export/demo-monthly-12345678-1234-1234-1234-123456789012';
const firstName = 'demo-monthly-00001.csv.gz';
const columns = [
  'BillingAccountId', 'BillingAccountName', 'BillingCurrency', 'BillingPeriodStart', 'BillingPeriodEnd',
  'ChargeCategory', 'ChargeClass', 'ChargeDescription', 'ChargePeriodStart', 'ChargePeriodEnd', 'BilledCost',
  'ContractedCost', 'EffectiveCost', 'ListCost', 'InvoiceIssuerName', 'PricingQuantity', 'PricingUnit', 'ProviderName',
  'PublisherName', 'ServiceCategory', 'ServiceName', 'SubAccountId', 'InvoiceId', 'ResourceId', 'Tags', 'x_ServiceCode'
];
const columnTypes: Record<string,string> = {
  BillingPeriodStart:'timestamp_milliseconds', BillingPeriodEnd:'timestamp_milliseconds',
  ChargePeriodStart:'timestamp_milliseconds', ChargePeriodEnd:'timestamp_milliseconds',
  BilledCost:'double', ContractedCost:'double', EffectiveCost:'double', ListCost:'double', PricingQuantity:'double',
  Tags:'map <string, string>'
};
type Cells = Record<string,string>;

function csvCell(value:string):string {
  return /[",\r\n]/.test(value) ? '"' + value.replaceAll('"','""') + '"' : value;
}

function source(month = '2026-10', options: {
  columns?: string[];
  parts?: Cells[][];
  exportArn?: string;
  executionId?: string;
  lineEnding?: string;
} = {}):AwsFocusSource {
  const periodStart = month + '-01T00:00:00.000Z';
  const end = new Date(periodStart);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const row: Cells = {
    BillingAccountId:'000000000001', BillingAccountName:' Payer team ', BillingCurrency:'USD',
    BillingPeriodStart:periodStart, BillingPeriodEnd:end.toISOString(), ChargeCategory:'Usage', ChargeClass:'',
    ChargeDescription:'Compute', ChargePeriodStart:month + '-02T00:00:00.016Z', ChargePeriodEnd:month + '-03T00:00:00Z',
    BilledCost:'-1.234567890123456789', ContractedCost:'2.05e-2', EffectiveCost:'1.200E+1', ListCost:'0',
    InvoiceIssuerName:'Amazon Web Services', PricingQuantity:'1.0', PricingUnit:'Hours', ProviderName:'AWS', PublisherName:'AWS',
    ServiceCategory:'Compute', ServiceName:'Amazon EC2', SubAccountId:'000000000002', InvoiceId:'', ResourceId:'',
    Tags:'{}', x_ServiceCode:'AmazonEC2'
  };
  const names = options.columns ?? columns;
  const rowParts = options.parts ?? [[{}]];
  const lineEnding = options.lineEnding ?? '\r\n';
  const parts = rowParts.map((rows,index) => ({
    name: 'demo-monthly-' + String(index + 1).padStart(5,'0') + '.csv.gz',
    text: '\uFEFF' + names.join(',') + lineEnding +
      rows.map(change => names.map(name => csvCell(change[name] ?? row[name] ?? '')).join(',') + lineEnding).join('')
  }));
  return {
    manifest:JSON.stringify({
      exportArn:options.exportArn ?? arn, executionId:options.executionId ?? 'execution-' + month, FocusVersion:'1.2',
      columns:names.map(name => ({name,type:columnTypes[name] ?? 'string'})),
      dataFiles:parts.map(({name}) => 's3://sample-billing/demo-monthly/data/BILLING_PERIOD=' + month + '/' + name),
      additionalInfo:{rowCount:rowParts.reduce((count,rows) => count + rows.length,0)}
    }),
    parts
  };
}

function build(sources:AwsFocusSource[]) {
  assert.equal(typeof format.buildAwsFocusCostUsageExport,'function','the Cost and Usage builder is available');
  return format.buildAwsFocusCostUsageExport(sources);
}

test('merges distinct months and reorders projected cells using the first month’s header', () => {
  const first = source('2026-10',{parts:[
    [{ChargeDescription:'Usage, "small"\r\n東京'}, {ChargeDescription:'Usage, "small"\r\n東京'}],
    [{ChargeCategory:'Tax', ChargeDescription:'', PricingQuantity:'', PricingUnit:'', BilledCost:'0'}]
  ]});
  first.parts.reverse();
  const second = source('2026-11',{columns:[...columns].reverse(),parts:[[
    {BillingCurrency:'EUR', ChargeClass:'Correction', PricingQuantity:'', PricingUnit:'', BilledCost:'5.000',
      ChargePeriodStart:'2026-08-01T00:00:00Z', ChargePeriodEnd:'2026-09-01T00:00:00Z', Tags:'{"a":"b"}'},
    {ChargeCategory:'Purchase', PricingQuantity:'0', BilledCost:'2', SubAccountId:'000000000003'}
  ]]});
  const result = build([second,first]);
  assert.equal(result.state,'ready');
  assert.equal(result.exportArn,arn);
  assert.equal(result.rowCount,5);
  assert.equal(result.bytes,Buffer.byteLength(result.csv,'utf8'));
  assert.deepEqual(result.months.map(({billingMonth,executionId,rowCount}) => [billingMonth,executionId,rowCount]),[
    ['2026-10','execution-2026-10',3],['2026-11','execution-2026-11',2]
  ]);
  assert.deepEqual(result.months[0]!.totals,[{
    billingAccountId:'000000000001',currency:'USD',billingStart:'2026-10-01T00:00:00Z',billingEnd:'2026-11-01T00:00:00Z',
    lines:3,billed:'-2.469135780246913578',contracted:'0.0615',effective:'36',list:'0'
  }]);
  assert.deepEqual(result.months[1]!.totals.map(({currency,billed,lines}) => [currency,billed,lines]),[
    ['EUR','5',1],['USD','2',1]
  ]);
  assert.ok(result.csv.startsWith(columns.join(',') + '\r\n'));
  assert.equal(result.csv.split(columns.join(',')).length,2);
  assert.equal(result.csv.match(/"Usage, ""small""\r\n東京"/g)?.length,2);
  assert.match(result.csv, /,Tax,,,,?2026-10-02T00:00:00\.016Z,2026-10-03T00:00:00Z,0,2\.05E-2,1\.200E1,0,Amazon Web Services,,,AWS,AWS,Compute/);
  assert.match(result.csv, /000000000001, Payer team ,EUR,2026-11-01T00:00:00\.000Z,2026-12-01T00:00:00\.000Z,Usage,Correction,Compute,2026-08-01T00:00:00Z,2026-09-01T00:00:00Z,5\.000,2\.05E-2,1\.200E1,0,Amazon Web Services,,,AWS,AWS,Compute,Amazon EC2,000000000002,,,"\{""a"":""b""\}",AmazonEC2/);
  assert.match(result.csv, /,2,2\.05E-2,1\.200E1,0,Amazon Web Services,0,Hours,AWS,AWS,Compute,Amazon EC2,000000000003/);
});

test('keeps a header-only month and leaves its totals empty', () => {
  const empty = source('2026-09',{parts:[[]]});
  const alone = build([empty]);
  assert.equal(alone.state,'ready');
  assert.equal(alone.csv,columns.join(',') + '\r\n');
  assert.equal(alone.rowCount,0);
  assert.deepEqual(alone.months,[{billingMonth:'2026-09',executionId:'execution-2026-09',rowCount:0,totals:[]}]);
  const mixed = build([source(),empty]);
  assert.equal(mixed.state,'ready');
  assert.deepEqual(mixed.months.map(month => [month.billingMonth,month.rowCount]),[['2026-09',0],['2026-10',1]]);
});

test('removes the sign from zero exponents while preserving the mantissa and nonzero exponent digits', () => {
  const archive = source('2026-10',{parts:[[
    {BilledCost:'2.500e-000',ContractedCost:'1E-003',EffectiveCost:'1e+004',ListCost:'1.2e0',PricingQuantity:'1e-0'}
  ]]});
  const result = build([archive]);
  assert.equal(result.state,'ready');
  assert.ok(result.csv.includes(',2.500E0,1E-003,1E004,1.2E0,Amazon Web Services,1E0,Hours,'));
});

test('requires one execution per selected month and the same export ARN and payer', () => {
  const otherArn = arn.replace('111122223333','444455556666');
  const existing = source();
  const cases = [
    [[existing,source('2026-10',{executionId:'execution-other'})],'duplicate_month','2026-10'],
    [[existing,source('2026-11',{exportArn:otherArn,parts:[[]]})],'scope','2026-11'],
    [[existing,source('2026-11',{parts:[[{BillingAccountId:'000000000009'}]]})],'scope','2026-11'],
    [[source('2026-10',{parts:[[{},{BillingAccountId:'000000000009'}]]})],'scope','2026-10']
  ] as const;
  for (const [selected,reason,month] of cases) {
    assert.deepEqual(build([...selected]),{state:'invalid',reason,billingMonth:month});
  }
});

test('requires all mandatory columns in addition to the importer’s projection rules', () => {
  const required = [
    'BillingAccountName','ChargeDescription','InvoiceIssuerName','PricingQuantity','PricingUnit','ProviderName',
    'PublisherName','ServiceCategory'
  ];
  for (const column of required) {
    const projected = source('2026-10',{columns:columns.filter(name => name !== column)});
    assert.equal(format.parseAwsFocusExport(projected).state,'ready');
    assert.deepEqual(build([projected]),{state:'invalid',reason:'columns',billingMonth:'2026-10',issue:{code:'header',column}});
  }
  const projected = source('2026-11',{columns:columns.filter(name => name !== 'Tags')});
  const result = build([source(),projected]);
  assert.equal(result.state,'invalid');
  assert.equal(result.reason,'columns');
  assert.equal(result.billingMonth,'2026-11');
});

test('rejects missing required row values and applies pricing quantity and unit nullability', () => {
  const cases: [Cells,string][] = [
    [{BillingAccountName:''},'BillingAccountName'],
    [{BillingAccountName:'  '},'BillingAccountName'],
    [{InvoiceIssuerName:''},'InvoiceIssuerName'],
    [{ProviderName:'  '},'ProviderName'],
    [{PublisherName:''},'PublisherName'],
    [{ServiceCategory:''},'ServiceCategory'],
    [{ServiceCategory:'Unexpected category'},'ServiceCategory'],
    [{PricingQuantity:'',PricingUnit:''},'PricingQuantity'],
    [{ChargeCategory:'Purchase',PricingQuantity:'',PricingUnit:''},'PricingQuantity'],
    [{ChargeCategory:'Tax',PricingQuantity:'0',PricingUnit:''},'PricingQuantity'],
    [{PricingUnit:' '},'PricingUnit'],
    [{ChargeCategory:'Credit',PricingQuantity:'',PricingUnit:'Hours'},'PricingUnit'],
    [{ChargeCategory:'Adjustment',PricingQuantity:'',PricingUnit:' '},'PricingUnit']
  ];
  for (const [change,column] of cases) {
    const result = build([source('2026-10',{parts:[[change]]})]);
    assert.deepEqual(result,{
      state:'invalid',reason:'value',billingMonth:'2026-10',issue:{code:'value',file:firstName,row:2,column}
    },JSON.stringify(change));
  }
});

test('rejects unsafe decoded cells and distinguishes malformed typed values', () => {
  const cases: [Cells,string][] = [
    [{Tags:'ordinary;\t "＝1+1"'},'Tags'],
    [{ChargeDescription:'ordinary\r\n-2'},'ChargeDescription'],
    [{ResourceId:' -123'},'ResourceId'],
    [{BilledCost:'=1+1'},'BilledCost'],
    [{PricingQuantity:'-2+1'},'PricingQuantity'],
    [{BillingPeriodStart:'+7'},'BillingPeriodStart'],
    [{BillingAccountId:'@7'},'BillingAccountId']
  ];
  for (const [change,column] of cases) {
    const result = build([source('2026-10',{parts:[[change]]})]);
    assert.deepEqual(result,{
      state:'invalid',reason:'unsafe_csv',billingMonth:'2026-10',issue:{code:'value',file:firstName,row:2,column}
    },JSON.stringify(change));
  }
  for (const [column,value] of [['PricingQuantity','NaN'],['ChargePeriodEnd','2026-10-03']]) {
    const result = build([source('2026-10',{parts:[[{[column!]:value!}]]})]);
    assert.deepEqual(result,{
      state:'invalid',reason:'value',billingMonth:'2026-10',issue:{code:'value',file:firstName,row:2,column}
    });
  }
});

test('blocks nonprinting control characters in output cells while preserving tab and quoted line breaks', () => {
  for (const [column,value] of [
    ['BillingAccountName','Payer\x00'],['ChargeDescription','Covered\x0Cusage'],['Tags','{"tag":"\x7F"}']
  ] as const) {
    const archive = source('2026-10',{parts:[[{[column]:value}]]});
    assert.equal(format.parseAwsFocusExport(archive).state,'ready');
    assert.deepEqual(build([archive]),{
      state:'invalid',reason:'unsafe_csv',billingMonth:'2026-10',issue:{code:'value',file:firstName,row:2,column}
    });
  }
  const archive = source('2026-10',{parts:[[
    {ChargeDescription:'Usage\tminutes'},{ChargeDescription:'Usage minutes\r\nTotal'}
  ]]});
  const result = build([archive]);
  assert.equal(result.state,'ready');
  assert.ok(result.csv.includes('"Usage\tminutes"'));
  assert.ok(result.csv.includes('"Usage minutes\r\nTotal"'));
});

test('validates delivery headers and rechecks manifest row counts', () => {
  const missing = source();
  missing.parts = [];
  const wrongHeader = source();
  wrongHeader.parts[0]!.text = wrongHeader.parts[0]!.text.replace('BillingAccountId','AccountId');
  const controlHeader = source();
  controlHeader.parts[0]!.text = controlHeader.parts[0]!.text.replace('BillingAccountId','BillingAccountId\x00');
  const wrongCount = source();
  wrongCount.manifest = wrongCount.manifest.replace('"rowCount":1','"rowCount":2');
  for (const [archive,reason,issueCode] of [
    [missing,'value','parts'], [wrongHeader,'columns','header'], [controlHeader,'columns','header'], [wrongCount,'value','rows']
  ] as const) {
    const result = build([archive]);
    assert.equal(result.state,'invalid');
    assert.equal(result.reason,reason);
    assert.equal(result.issue?.code,issueCode);
  }
});

test('bounds selection, per-run rows and total UTF-8 output', () => {
  assert.deepEqual(build([]),{state:'invalid',reason:'selection'});
  const months = ['2026-09','2026-10','2026-11','2026-12'];
  assert.deepEqual(build(months.map(month => source(month))),{state:'invalid',reason:'limit'});
  const tooManyRows = source('2026-10',{parts:[Array.from({length:1001},() => ({}))]});
  const rows = build([tooManyRows]);
  assert.equal(rows.state,'invalid');
  assert.equal(rows.reason,'limit');

  const full = months.slice(0,3).map(month => {
    const chunks = Array.from({length:300},():Cells => ({EffectiveCost:'1.200E1'}));
    const base = source(month,{parts:[chunks],lineEnding:'\n'});
    const remaining = format.awsFocusLimits.bytes - Buffer.byteLength(base.parts[0]!.text,'utf8');
    chunks[0]!.ChargeDescription = '東'.repeat(Math.floor(remaining / 3)) + 'é'.repeat(remaining % 3 === 2 ? 1 : 0) +
      'a'.repeat(remaining % 3 === 1 ? 1 : 0) + 'Compute';
    const populated = source(month,{parts:[chunks],lineEnding:'\n'});
    assert.equal(Buffer.byteLength(populated.parts[0]!.text,'utf8'),format.awsFocusLimits.bytes);
    return populated;
  });
  const bytes = build(full);
  assert.equal(bytes.state,'invalid');
  assert.equal(bytes.reason,'limit');
});
