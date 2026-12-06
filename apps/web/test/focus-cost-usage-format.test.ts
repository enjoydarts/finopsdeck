import assert from 'node:assert/strict';
import {test} from 'node:test';
import {focusCostUsageLimits, parseFocusCostUsageCsv} from '../src/lib/server/focus-cost-usage-format.ts';

const base: Record<string,string> = {
  BillingAccountId: 'acct', BillingAccountName: 'Engineering', InvoiceIssuerName: 'Example',
  BillingCurrency: 'USD', BillingPeriodStart: '2024-04-01T00:00:00Z', BillingPeriodEnd: '2024-05-01T00:00:00Z',
  ChargePeriodStart: '2024-03-30T00:00:00Z', ChargePeriodEnd: '2024-03-31T00:00:00Z',
  ChargeCategory: 'Usage', ChargeClass: 'Correction', ChargeDescription: 'Corrected charge',
  BilledCost: '1', ListCost: '1', ContractedCost: '1', EffectiveCost: '1',
  HostProviderName: 'Example', ServiceName: 'VM', ServiceCategory: 'Compute', ServiceProviderName: 'A, B',
  SkuId: 'compute', SkuPriceId: 'compute-rate', PricingQuantity: '1', PricingUnit: 'Hours', x_Source: '0004'
};
type Row = typeof base;
function csv(rows: Row[], headers = Object.keys(base), separator = '\r\n') {
  return [headers, ...rows.map(row => headers.map(column => row[column] ?? ''))].map(cells =>
    cells.map(value => /[,"\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value).join(',')
  ).join(separator);
}
function ready(source: string) {
  const result = parseFocusCostUsageCsv(source);
  if (result.state === 'invalid') assert.fail(JSON.stringify(result.issues));
  return result.dataset;
}
function issues(source: string) {
  const result = parseFocusCostUsageCsv(source);
  assert.equal(result.state, 'invalid');
  return result.issues;
}

test('preserves original headers, cells, multiline row positions, duplicates and decimal spellings', () => {
  const first = {...base, x_Source: 'First, "quoted"\r\npart', BilledCost: '00001.0200E2'};
  const dataset = ready('\uFEFF' + csv([first,first]) + '\r\n');
  assert.deepEqual(dataset.headers, Object.keys(base));
  assert.deepEqual(dataset.rows, [2,4].map(row => ({row,cells:Object.values(first)})));
  assert.deepEqual(dataset.scope, {issuer:'Example', accountId:'acct', periodStart:base.BillingPeriodStart, periodEnd:base.BillingPeriodEnd});
  assert.ok(dataset.validation.revision);
});

test('compares sorted multisets with numeric normalization and keeps extension values verbatim', () => {
  const a = {...base, BilledCost:'1E-2', PricingQuantity:'0001'};
  const b = {...base, x_Source:'4'};
  const key = ready(csv([a,a,b])).semanticKey;
  const equivalent = {...a, BilledCost:'0.010', PricingQuantity:'1.0'};
  assert.equal(ready(csv([b,equivalent,equivalent], Object.keys(base).reverse(), '\n')).semanticKey, key);
  assert.equal(ready(csv([b,{...a,BilledCost:'.01',PricingQuantity:'1.'},equivalent])).semanticKey, key);
  assert.notEqual(ready(csv([a,b])).semanticKey, key);
  assert.notEqual(ready(csv([a,a,{...b,x_Source:'04'}])).semanticKey, key);
});

test('totals all four BillingCurrency axes exactly with signed and zero amounts', () => {
  const first = {...base, BilledCost:'9007199254740993.01', EffectiveCost:'3', ListCost:'12', ContractedCost:'6'};
  const refund = {...base, BilledCost:'-1E-3', EffectiveCost:'-1', ListCost:'-2', ContractedCost:'-0.5'};
  const zero = {...base, BillingCurrency:'JPY', BilledCost:'-0E2', EffectiveCost:'0', ListCost:'0', ContractedCost:'0'};
  const dataset = ready(csv([first,refund,refund,zero]));
  assert.equal(dataset.csvSafe,true);
  assert.deepEqual(dataset.totals, [
    {currency:'JPY', BilledCost:'0', EffectiveCost:'0', ListCost:'0', ContractedCost:'0'},
    {currency:'USD', BilledCost:'9007199254740993.008', EffectiveCost:'1', ListCost:'8', ContractedCost:'5.0'}
  ]);
});

test('evaluates formula-risk on extensions, headers, prefixes and alternate cell separators', () => {
  for (const value of ['-3',' =2','a;\uFEFF"＝1','x,＠SUM(0)','ok\r\n\t+1',"'－1"]) {
    assert.equal(ready(csv([{...base,x_Source:value}])).csvSafe,false, value);
  }
  assert.equal(ready(csv([base], [...Object.keys(base), 'x_title;=2'])).csvSafe,false);
});

test('reports physical row and scope after quoted multiline cells', () => {
  for (const [column,value] of [['BillingAccountId','other'],['InvoiceIssuerName','other'],
    ['BillingPeriodStart','2024-03-01T00:00:00Z'],['BillingPeriodEnd','2024-06-01T00:00:00Z']]) {
    const parsed = issues(csv([{...base,x_Source:'a\nb'},{...base,[column!]:value!}]));
    assert.deepEqual(parsed,[{row:4,code:'scope',column}]);
  }
  assert.deepEqual(issues(csv([base]) + '\r\n"broken'),[{row:3,code:'value'}]);
  assert.equal(issues(csv([base]) + '\r')[0]?.row,2);
  assert.equal(issues(csv([]))[0]?.code,'empty');
  assert.equal(issues(csv([base]) + ',x')[0]?.row,2);
});

test('rejects invalid decimal lexemes and caps token, exponent, input bytes, rows, columns and reports', () => {
  for (const value of ['1e2','1E+2','+1','1\n','0x20','=2']) {
    const issue = issues(csv([{...base,BilledCost:value}]))[0];
    assert.equal(issue?.column,'BilledCost',value);
    assert.equal(issue?.code,'value',value);
  }
  const extremes = ready(csv([{...base,BilledCost:'1E100', EffectiveCost:'1E-100', ListCost:'9'.repeat(128)}]));
  assert.equal(extremes.totals[0]?.BilledCost, '1' + '0'.repeat(100));
  assert.equal(extremes.totals[0]?.EffectiveCost, '0.' + '0'.repeat(99) + '1');
  assert.equal(extremes.totals[0]?.ListCost, '9'.repeat(128));
  for (const value of ['1E101','1E-101','0'.repeat(129)]) {
    assert.equal(issues(csv([{...base,PricingQuantity:value}]))[0]?.code,'limit');
  }
  assert.equal(issues(csv([{...base,x_Source:'あ'.repeat(45_000)}]))[0]?.code,'limit');
  assert.equal(issues(csv([{...base,x_Source:'\ud800'}]))[0]?.code,'value');
  assert.equal(ready(csv(Array(250).fill(base))).rows.length,250);
  assert.equal(issues(csv(Array(251).fill(base)))[0]?.row,252);
  const emptyExtension = {...base,x_Source:''};
  const padding = focusCostUsageLimits.bytes - new TextEncoder().encode(csv([emptyExtension])).length;
  ready(csv([{...emptyExtension,x_Source:'a'.repeat(padding)}]));
  assert.equal(issues(csv([{...emptyExtension,x_Source:'a'.repeat(padding + 1)}]))[0]?.code,'limit');
  const columns = Object.keys(base);
  while (columns.length < 80) columns.push('x_Column' + columns.length);
  ready(csv([base],columns));
  assert.equal(issues(csv([base],[...columns,'x_last']))[0]?.code,'limit');
  assert.equal(issues(csv(Array(100).fill({...base,BilledCost:'bad'}))).length,focusCostUsageLimits.issues);
});

test('requires all four monetary values even on corrections and reports no partial totals', () => {
  for (const column of ['BilledCost','EffectiveCost','ListCost','ContractedCost']) {
    const result = parseFocusCostUsageCsv(csv([base,{...base,[column]:''}]));
    assert.equal(result.state,'invalid');
    assert.equal(result.issues[0]?.row,3);
    assert.equal(result.issues[0]?.column,column);
    assert.equal('dataset' in result,false);
  }
});

test('delegates header and standard cell checks with row and rule evidence', () => {
  for (const columns of [Object.keys(base).filter(name => name !== 'ListCost'),[...Object.keys(base),'ListCost'],
    [...Object.keys(base),'Unknown'],Object.keys(base).map(name => name === 'ServiceProviderName' ? 'ProviderName' : name)]) {
    const issue = issues(csv([base],columns))[0];
    assert.equal(issue?.row,1);
    assert.equal(issue?.code,'header');
    assert.ok(issue?.column);
  }
  for (const [column,value] of [['BillingCurrency','ZZZ'],['ChargePeriodStart','2024-02-30T01:00:00Z']]) {
    const issue = issues(csv([{...base,[column!]:value!}]))[0];
    assert.equal(issue?.row,2);
    assert.equal(issue?.column,column);
    assert.ok(issue?.rule);
  }
});

test('captures the declaration used for checking a file and leaves unspecified capabilities unknown', () => {
  const result = parseFocusCostUsageCsv(csv([base]),{TAGGING_SUPPORTED:false,ACCOUNT_NAMING_SUPPORTED:true});
  assert.equal(result.state,'ready');
  assert.deepEqual(result.dataset.validation.applicability.applicable,['ACCOUNT_NAMING_SUPPORTED']);
  assert.deepEqual(result.dataset.validation.applicability.notApplicable,['TAGGING_SUPPORTED']);
  assert.ok(result.dataset.validation.applicability.unknown.includes('COMMITMENT_DISCOUNT_SUPPORTED'));
  const missing = parseFocusCostUsageCsv(csv([base]),{TAGGING_SUPPORTED:true});
  assert.equal(missing.state,'invalid');
  assert.equal(missing.issues[0]?.column,'Tags');
});

test('checks SKU price identity inside the provider namespace and reports the conflicting physical row', () => {
  const first = {...base,x_Source:'a\nb'};
  const conflicting = {...base,SkuId:'different'};
  const issue = issues(csv([first,conflicting]))[0];
  assert.equal(issue?.row,4);
  assert.ok(issue?.rule);
  ready(csv([first,{...conflicting,ServiceProviderName:'another provider'}]));
  ready(csv([conflicting]));
});
