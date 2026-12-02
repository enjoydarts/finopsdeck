import assert from 'node:assert/strict';
import {test} from 'node:test';
import {focusInvoiceLimits, parseFocusInvoiceCsv} from '../src/lib/server/focus-invoice-format.ts';

const base: Record<string, string> = {
  BillingAccountId: 'Account A', InvoiceIssuerName: ' Example, "Ltd." ', InvoiceId: 'i', InvoiceDetailId: '1',
  BillingPeriodStart: '2024-02-01T00:00:00Z', BillingPeriodEnd: '2024-03-01T00:00:00Z',
  InvoiceDetailCreated: '2024-02-29T23:59:59Z', InvoiceDetailLastUpdated: '2024-03-01T00:00:00Z',
  InvoiceIssueDate: '', PaymentDueDate: '', PaymentTerms: 'Net 30', InvoiceIssueStatus: 'Issued',
  InvoiceDetailDescription: '', InvoiceDetailGrain: '', ReferenceInvoiceId: 'i',
  BilledCost: '12.34', BillingCurrency: 'USD', ChargeCategory: 'Usage'
};
const headers = Object.keys(base);
function csv(rows: Record<string, string>[], columns = Object.keys(rows[0] ?? base), quote = false): string {
  function encode(value: string) {
    return quote || /[,"\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  }
  return [columns, ...rows.map(r => columns.map(c => r[c] ?? ''))].map(r => r.map(encode).join(',')).join('\r\n');
}
function ready(text: string) {
  const result = parseFocusInvoiceCsv(text);
  assert.equal(result.state, 'ready', JSON.stringify(result));
  return result.dataset;
}
function issues(text: string) {
  const result = parseFocusInvoiceCsv(text);
  assert.equal(result.state, 'invalid');
  return result.issues;
}

test('preserves source strings, accepts nullable columns, separates statuses, sums exact issued billing currency', () => {
  const rows = [
    {...base, BilledCost: '90071992547409931234.00005', InvoiceDetailDescription: 'A, "B"\r\nC'},
    {...base, BilledCost: '-5E-5', InvoiceDetailId: '2', ChargeCategory: 'Credit'},
    {...base, InvoiceId: 'j', BillingCurrency: 'JPY', BilledCost: '-0.0'},
    {...base, InvoiceId: 'k', InvoiceIssueStatus: 'Open', BilledCost: '374'},
    {...base, InvoiceId: 'l', InvoiceIssueStatus: 'Voided', BilledCost: '921'}
  ];
  const dataset = ready('\uFEFF' + csv(rows) + '\r\n');
  assert.deepEqual(dataset.scope, {issuer: base.InvoiceIssuerName, accountId: base.BillingAccountId,
    periodStart: base.BillingPeriodStart, periodEnd: base.BillingPeriodEnd});
  assert.deepEqual(dataset.rows.map(r => [r.row, r.status]), [[2,'Issued'],[4,'Issued'],[5,'Issued'],[6,'Open'],[7,'Voided']]);
  assert.deepEqual(dataset.totals, [{currency: 'JPY', amount: '0'},{currency: 'USD', amount: '90071992547409931234.00000'}]);
  assert.equal(dataset.rows[1]?.billedCost, '-0.00005');
  assert.equal(dataset.rows[2]?.billedCost, '0');
  assert.equal(dataset.rows[1]?.paymentCost, null);
  assert.deepEqual(ready(csv(rows.slice(-2))).totals, []);
});

test('semantic identity ignores serialization, column and row order, and numeric spelling', () => {
  const row = {...base, BilledCost: '1E-2', PaymentCurrency: 'JPY', PaymentCurrencyBilledCost: '0001.0', x_Unit: '0001'};
  const other = {...row, InvoiceDetailId: '3', x_Unit: '001'};
  const a = ready(csv([row, other]));
  const b = ready(csv([other, {...row, BilledCost: '0.0100', PaymentCurrencyBilledCost: '1'}], Object.keys(row).reverse(), true));
  assert.equal(a.semanticKey, b.semanticKey);
  assert.notEqual(a.semanticKey, ready(csv([other, {...row, x_Unit: '1'}])).semanticKey);
  assert.deepEqual(a.rows.map(r => [r.billedCost,r.paymentCost]), [['0.01','1'],['0.01','1']]);
});

test('rejects wrong header sets, absent required values, invalid codes, numbers and dates', () => {
  for (const key of headers) assert.equal(issues(csv([base], headers.filter(c => c !== key)))[0]?.column, key);
  for (const extra of ['BillingAccountName', 'InvoiceId', 'x_']) assert.equal(issues(csv([base], [...headers, extra]))[0]?.code, 'header');
  for (const column of headers.filter(k => !['InvoiceDetailGrain','InvoiceDetailDescription','InvoiceIssueDate','PaymentDueDate'].includes(k))) {
    assert.ok(issues(csv([{...base, [column]: ''}])).some(i => i.column === column));
  }
  for (const token of ['+3','1e2','1E+2','1 0','1,000',' 1','NaN','1/2','1\n']) {
    assert.equal(issues(csv([{...base, BilledCost: token}]))[0]?.column, 'BilledCost');
  }
  for (const token of ['usd','AAA','XDR','BTC']) assert.equal(issues(csv([{...base, BillingCurrency: token}]))[0]?.column, 'BillingCurrency');
  for (const token of ['2024-02-30T00:00:00Z','2023-02-29T23:59:59Z','2024-02-29T24:00:00Z',
    '2024-02-29','2024-02-29T00:00:00+00:00','2024-02-29T00:00:00.0001Z']) {
    assert.equal(issues(csv([{...base, InvoiceIssueDate: token}]))[0]?.column, 'InvoiceIssueDate');
  }
  for (const [column,value] of [['BillingPeriodEnd',base.BillingPeriodStart!], ['InvoiceDetailLastUpdated','2024-02-29T23:59:58Z'],
    ['InvoiceIssueStatus','issued'],['ChargeCategory','Fee']]) assert.equal(issues(csv([{...base, [column!]: value!}]))[0]?.column, column);
});

test('allows flat typed grain properties, detects escaped duplicate keys and unsupported structures', () => {
  const valid = JSON.stringify({ResourceId: 'r', ServiceName: 'db', x_Number: 12, x_Tag: null, x_OK: true});
  ready(csv([{...base, InvoiceDetailGrain: valid, PurchaseOrderNumber: ''}]));
  for (const value of ['{"RegionId":null}', '{"SkuId":23}', '{"regionId":"x"}', '{}{}', '[]','null','1',
    '{"x_foo":[]}', '{"x_foo":{}}', '{"x_a":1,"x_\\u0061":2}']) {
    assert.equal(issues(csv([{...base, InvoiceDetailGrain: value}]))[0]?.column, 'InvoiceDetailGrain');
  }
});

test('validates source scope, invoice header consistency and detail identity per invoice', () => {
  for (const [column,value] of [['InvoiceIssuerName','other'],['BillingAccountId','a'],['BillingPeriodStart','2024-02-01T00:00:01Z'],
    ['BillingPeriodEnd','2024-03-01T00:00:01Z']]) {
    assert.deepEqual(issues(csv([base, {...base, InvoiceId:'j', [column!]: value!}])), [{row:3,column,code:'scope'}]);
  }
  assert.deepEqual(issues(csv([base, base])), [{row:3,column:'InvoiceDetailId',code:'duplicate'}]);
  for (const [column,value] of [['InvoiceIssueStatus','Open'],['BillingCurrency','EUR'],['PaymentTerms','Net 15']]) {
    assert.equal(issues(csv([base, {...base,InvoiceDetailId:'2',[column!]:value!}]))[0]?.column,column);
  }
});

test('settlement aggregation points to the owning detail within its invoice and is never added to issued totals', () => {
  const child = {...base, PaymentCurrency:'EUR', PaymentCurrencyBilledCost:'-0E2', PaymentCurrencyInvoiceDetailId:'S'};
  const target = {...child, InvoiceDetailId:'S', PaymentCurrencyBilledCost:'10', BilledCost:'0'};
  assert.deepEqual(ready(csv([child, target])).totals, [{currency:'USD',amount:'12.34'}]);
  for (const row of [{...child,PaymentCurrencyBilledCost:'2'}, {...child,PaymentCurrencyInvoiceDetailId:'missing'},
    {...child,InvoiceId:'other'}]) assert.equal(issues(csv([row,target]))[0]?.column,'PaymentCurrencyInvoiceDetailId');
  for (const column of ['PaymentCurrency','PaymentCurrencyBilledCost','PaymentCurrencyInvoiceDetailId']) {
    assert.equal(issues(csv([{...child,[column]:''}]))[0]?.column,column);
  }
  for (const column of ['PaymentCurrency','PaymentCurrencyBilledCost','PaymentCurrencyInvoiceDetailId']) {
    assert.equal(issues(csv([base], [...headers,column]))[0]?.code,'header');
  }
  assert.equal(issues(csv([{...target, PaymentCurrency:'eur'}]))[0]?.column, 'PaymentCurrency');
});

test('same-currency settlements reconcile to exact billed amounts at the source settlement grain', () => {
  const payment = {...base,PaymentCurrency:'USD',PaymentCurrencyBilledCost:'12.34000'};
  ready(csv([payment]));
  assert.equal(issues(csv([{...payment,PaymentCurrencyBilledCost:'12000'}]))[0]?.column,'PaymentCurrencyBilledCost');
  const detail = {...payment,PaymentCurrencyInvoiceDetailId:'summary',PaymentCurrencyBilledCost:'0'};
  const credit = {...detail,InvoiceDetailId:'credit',BilledCost:'-2.0001',ChargeCategory:'Credit'};
  const target = {...detail,InvoiceDetailId:'summary',BilledCost:'0.01',PaymentCurrencyBilledCost:'10.3499'};
  assert.deepEqual(ready(csv([detail,credit,target])).totals,[{currency:'USD',amount:'10.3499'}]);
  assert.equal(issues(csv([detail,credit,{...target,PaymentCurrencyBilledCost:'10.35'}]))[0]?.column,'PaymentCurrencyBilledCost');
  const largeAmount = '7'.repeat(90) + 'E50';
  ready(csv([{...detail,BilledCost:largeAmount},{...target,BilledCost:'0',PaymentCurrencyBilledCost:largeAmount}]));
});

test('native CSV availability inspects all textual fields including extensions after whitespace and controls', () => {
  assert.ok(ready(csv([{...base,BilledCost:'-12.2E-8'}])).csvSafe);
  for (const [column, value] of [['InvoiceId',' -11'], ['InvoiceDetailDescription','\t\n＋x'],
    ['PaymentTerms','\u0001@x'],['x_note','\uFEFF＝1'],['PurchaseOrderNumber','＠x'],['InvoiceDetailId','－3']]) {
    assert.equal(ready(csv([{...base,[column!]:value!}])).csvSafe,false);
  }
});

test('bounds rows, columns, UTF-8 source bytes, numeric expansions and error count', () => {
  assert.deepEqual(focusInvoiceLimits,{bytes:131072,rows:250});
  const records = Array.from({length:250}, (_, i) => ({...base,InvoiceDetailId:String(i)}));
  assert.equal(ready(csv(records)).rows.length,250);
  assert.equal(issues(csv([...records,base]))[0]?.code,'limit');
  assert.equal(issues(csv([base], [...headers, ...Array.from({length:47}, (_,i) => 'x_' + i)]))[0]?.code,'limit');
  assert.equal(issues(csv([{...base,InvoiceDetailDescription:'日'.repeat(45000)}]))[0]?.code,'limit');
  assert.equal(issues(csv([{...base,BilledCost:'1E99999999999999'}]))[0]?.code,'limit');
  assert.equal(issues(csv(records.map(v => ({...v,ChargeCategory:'Other'})))).length,50);
  assert.equal(issues(csv([]))[0]?.code,'empty');
});

test('strict CSV grammar handles trailing records and identifies the physical start line of malformed input', () => {
  const text = csv([{...base,InvoiceDetailDescription:'a\nb'}]) + '\r\n';
  for (const tail of ['"abc', '"q"z', 'un,qu"oted', 'bare\r', 'too,few']) {
    assert.deepEqual(issues(text + tail), [{row:4,code:'value'}]);
  }
});
