import assert from 'node:assert/strict';
import {test} from 'node:test';
import {buildFocusInvoiceExport} from '../src/lib/server/focus-invoice-export-format.ts';

const base = {
  BilledCost: '-0001.20E-2', BillingAccountId: 'Account 01', BillingCurrency: 'USD',
  BillingPeriodEnd: '2026-02-01T00:00:00Z', BillingPeriodStart: '2026-01-01T00:00:00Z',
  ChargeCategory: 'Credit', InvoiceDetailCreated: '2026-02-01T00:00:00Z',
  InvoiceDetailDescription: 'Credit, "A"\r\nsecond line', InvoiceDetailGrain: '{"ServiceName":"Compute"}',
  InvoiceDetailId: '02', InvoiceDetailLastUpdated: '2026-02-01T00:00:00Z', InvoiceId: 'Jan',
  InvoiceIssueDate: '', InvoiceIssuerName: 'Issuer', InvoiceIssueStatus: 'Issued',
  PaymentCurrency: 'EUR', PaymentCurrencyBilledCost: '-0001.01', PaymentCurrencyInvoiceDetailId: '02',
  PaymentDueDate: '', PaymentTerms: 'Net 30', PurchaseOrderNumber: '00001', ReferenceInvoiceId: 'Previous',
  x_Alpha: '001', x_Zebra: ' last '
};
type Row = Record<string,string>;
const canonical = Object.keys(base);
function csv(rows: Row[], columns = canonical, lineEnd = '\r\n') {
  const quote = (s: string) => /[",\r\n]/.test(s) ? '"' + s.replaceAll('"','""') + '"' : s;
  return [columns,...rows.map(row => columns.map(c => row[c]!))].map(row => row.map(quote).join(',')).join(lineEnd);
}
function batch(id: string, rows: Row[], columns = canonical) {
  return {id, source: csv(rows,columns)};
}
const march = {...base, BillingPeriodStart:'2026-03-01T00:00:00Z', BillingPeriodEnd:'2026-04-01T00:00:00Z', InvoiceId:'Mar'};

test('combines disjoint periods in chronological order with exact source cells, source line order and one canonical header', () => {
  const january = [base,{...base, InvoiceDetailId:'01', PaymentCurrencyBilledCost:'-0E2', BilledCost:'90071992547409931234.012'}];
  const later = [
    {...march, BillingCurrency:'JPY', BilledCost:'013.100'},
    {...march, InvoiceId:'Other', BilledCost:'-0.001'},
    {...march, InvoiceId:'Open', InvoiceIssueStatus:'Open', BilledCost:'100'},
    {...march, InvoiceId:'Voided', InvoiceIssueStatus:'Voided', BilledCost:'400'}
  ];
  const sources = [batch('b',later,[...canonical].reverse()),{id:'a', source:'\uFEFF' + csv(january)}];
  const result = buildFocusInvoiceExport(sources);
  assert.equal(result.state,'ready');
  assert.equal(result.csv, csv([...january,...later]) + '\r\n');
  assert.deepEqual(result.summary,{
    issuer:'Issuer', accountId:'Account 01', rowCount:6,
    periods:[
      {id:'a',periodStart:base.BillingPeriodStart,periodEnd:base.BillingPeriodEnd},
      {id:'b',periodStart:march.BillingPeriodStart,periodEnd:march.BillingPeriodEnd}
    ],
    totals:[{currency:'JPY',amount:'13.1'},{currency:'USD',amount:'90071992547409931233.999'}]
  });
  assert.deepEqual(buildFocusInvoiceExport(sources.reverse()),result);
});

test('requires the same issuer, account and column set, disjoint periods, and issuer-unique invoice identities', () => {
  const first = batch('first',[base]);
  for (const [changed,state] of [
    [{...march, InvoiceIssuerName:'issuer'},'scope'],
    [{...march, BillingAccountId:'Account 01 '},'scope'],
    [{...march, BillingPeriodStart:'2026-01-31T00:00:00Z'},'overlap'],
    [{...march, InvoiceId:base.InvoiceId},'invoiceConflict']
  ] as const) {
    assert.deepEqual(buildFocusInvoiceExport([first,batch('second',[changed])]),{state});
  }
  for (const omit of ['x_Alpha','PurchaseOrderNumber','PaymentCurrencyInvoiceDetailId']) {
    assert.deepEqual(buildFocusInvoiceExport([first,batch('second',[march],canonical.filter(c => c !== omit))]),{state:'columns'});
  }
  assert.equal(buildFocusInvoiceExport([first,batch('adjacent',[{...march, BillingPeriodStart:base.BillingPeriodEnd}])]).state,'ready');
});

test('revalidates archived input and never returns partial output', () => {
  for (const source of ['BilledCost,InvoiceId\n10,id', csv([{...march, PaymentCurrencyInvoiceDetailId:'absent'}]),
    csv([{...march, BilledCost:'-1+2'}]),csv([march,march])]) {
    assert.deepEqual(buildFocusInvoiceExport([batch('a',[base]),{id:'b',source}]),{state:'invalid'});
  }
});

test('rejects formula risks in standard text, extensions and headers, including alternate delimiters and quote/control prefixes', () => {
  for (const value of ['=1','@sum',' -23','note;\u200b"\'＋1','left,=1','line\r\n-1','field\t＠1']) {
    for (const field of ['x_Alpha','InvoiceDetailDescription']) {
      assert.deepEqual(buildFocusInvoiceExport([batch('a',[{...base,[field]:value}])]),{state:'unsafe'});
    }
  }
  const header = 'x_Name;"=1';
  assert.deepEqual(buildFocusInvoiceExport([batch('a',[{...base,[header]:'ordinary'}],[...canonical,header])]),{state:'unsafe'});
});

test('enforces input and output byte, batch and detail limits', () => {
  const single = batch('a',[base]);
  assert.deepEqual(buildFocusInvoiceExport(Array(9).fill(single)),{state:'limit'});
  assert.deepEqual(buildFocusInvoiceExport([{...single,source:'界'.repeat(45_000)}]),{state:'limit'});
  const rows = (row: typeof base, count: number) => Array.from({length:count}, (_,i) =>
    ({...row, InvoiceDetailId:String(i), PaymentCurrencyInvoiceDetailId:String(i)}));
  assert.deepEqual(buildFocusInvoiceExport([batch('a',rows(base,251))]),{state:'limit'});
  const periods = [base,march,{...march, InvoiceId:'May',BillingPeriodStart:'2026-05-01T00:00:00Z',BillingPeriodEnd:'2026-06-01T00:00:00Z'}];
  const sources = periods.map((r,i) => batch(String(i),rows(r,i === 2 ? 1 : 250)));
  assert.equal(buildFocusInvoiceExport(sources.slice(0,2)).state,'ready');
  assert.deepEqual(buildFocusInvoiceExport(sources),{state:'limit'});
  const large = periods.map((r,i) => batch(String(i),[{...r, x_Alpha:'界'.repeat(30_000)}]));
  assert.deepEqual(buildFocusInvoiceExport(large),{state:'limit'});
});
