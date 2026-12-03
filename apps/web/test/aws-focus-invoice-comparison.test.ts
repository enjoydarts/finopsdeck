import assert from 'node:assert/strict';
import test from 'node:test';
import type { AwsFocusRow } from '../src/lib/server/aws-focus-format.ts';
import type { FocusInvoiceDataset } from '../src/lib/server/focus-invoice-format.ts';
import { compareAwsInvoiceDetail } from '../src/lib/server/aws-focus-invoice-comparison.ts';

const scope = {issuer:'Seller',accountId:'000000000001',periodStart:'2026-11-01T00:00:00Z',periodEnd:'2026-12-01T00:00:00Z'};
type Detail = FocusInvoiceDataset['rows'][number];
function invoice(overrides:Partial<Detail> = {}):Detail {
  return {row:2,detailId:'line',invoiceId:'A',status:'Issued',category:'Usage',currency:'USD',billedCost:'1',
    paymentCurrency:'EUR',paymentCost:'999',...overrides};
}
function aws(overrides:Partial<AwsFocusRow> = {}):AwsFocusRow {
  return {file:'aws.csv.gz',row:2,billingAccountId:scope.accountId,subAccountId:null,invoiceId:'A',invoiceIssuerName:scope.issuer,
    billingStart:scope.periodStart,billingEnd:scope.periodEnd,chargeStart:scope.periodStart,chargeEnd:scope.periodEnd,
    currency:'USD',service:'EC2',resourceId:null,chargeCategory:'Usage',chargeClass:null,billed:'1',effective:'999',
    list:'999',contracted:'999',...overrides};
}
function compare(awsRows:AwsFocusRow[], rows:Detail[]) {
  const result = compareAwsInvoiceDetail(awsRows,{...scope,rows});
  assert.equal(result.state,'ready');
  return result;
}

test('aggregates signed native BilledCost per invoice and reports typed zero, counts, and AWS-minus-invoice deltas', () => {
  const invoiceRows = [invoice({billedCost:'9007199254740993.00000001'}),invoice({detailId:'2',category:'Tax',billedCost:'0'}),
    invoice({detailId:'3',category:'Credit',billedCost:'-3'}),invoice({invoiceId:'B',billedCost:'0'})];
  const awsRows = [aws({billed:'9007199254740993.00000001'}),aws({chargeCategory:'Credit',billed:'-3.00000001'}),
    aws({chargeCategory:'Tax',billed:'0.00000001'}),aws({invoiceId:'B',billed:'0'})];
  assert.deepEqual(compare(awsRows,invoiceRows),{state:'ready',unassignedRows:0,rows:[
    {invoiceId:'A',currency:'USD',invoiceStatus:'Issued',state:'different',
      invoice:{total:'9007199254740990.00000001',nonTax:'9007199254740990.00000001',tax:'0',lines:3},
      aws:{total:'9007199254740990.00000001',nonTax:'9007199254740990',tax:'0.00000001',lines:3},
      delta:{total:'0',nonTax:'-0.00000001',tax:'0.00000001'}},
    {invoiceId:'B',currency:'USD',invoiceStatus:'Issued',state:'matched',
      invoice:{total:'0',nonTax:'0',tax:null,lines:1},aws:{total:'0',nonTax:'0',tax:null,lines:1},delta:{total:'0',nonTax:'0',tax:null}}
  ]});
});

test('respects exact issuer, account and both period endpoints and shows both one-sided snapshots', () => {
  const foreign = [aws({billingAccountId:'000000000002',subAccountId:scope.accountId}),aws({billingEnd:scope.periodStart}),
    aws({billingStart:scope.periodEnd})];
  assert.deepEqual(compareAwsInvoiceDetail(foreign,{...scope,rows:[invoice()]}),{state:'scope'});
  const result = compare([...foreign,aws({invoiceIssuerName:'SELLER'}),aws({invoiceIssuerName:'Seller ',invoiceId:null}),
    aws({invoiceId:'C',chargeCategory:'Tax',billed:'-2'})],[invoice()]);
  assert.equal(result.unassignedRows,0);
  assert.deepEqual(result.rows,[
    {invoiceId:'A',currency:'USD',invoiceStatus:'Issued',state:'missingAws',
      invoice:{total:'1',tax:null,nonTax:'1',lines:1},aws:null,delta:null},
    {invoiceId:'C',currency:'USD',invoiceStatus:null,state:'missingInvoice',
      aws:{total:'-2',tax:'-2',nonTax:null,lines:1},invoice:null,delta:null}
  ]);
});

test('isolates uncertain identities and withholds deltas from every possibly affected invoice', () => {
  const detail = [invoice(),invoice({invoiceId:'B'})];
  const exact = [aws(),aws({invoiceId:'B'})];
  const one = compare([...exact,aws({invoiceIssuerName:null})],detail);
  assert.equal(one.unassignedRows,1);
  assert.deepEqual(one.rows.map(r => [r.state,r.aws?.lines,r.delta]),[
    ['identityUnknown',1,null],['matched',1,{total:'0',nonTax:'0',tax:null}]
  ]);
  for (const issuer of [null,scope.issuer]) {
    const all = compare([...exact,aws({invoiceIssuerName:issuer,invoiceId:null})],detail);
    assert.equal(all.unassignedRows,1);
    assert.deepEqual(all.rows.map(r => [r.state,r.delta]),[['identityUnknown',null],['identityUnknown',null]]);
  }
});

test('exposes each native currency of the same invoice separately without calculating mixed-currency deltas', () => {
  for (const currencies of [['EUR'],['EUR','USD']]) {
    const {rows} = compare(currencies.map(currency => aws({currency})),[invoice()]);
    assert.deepEqual(rows.map(r => [r.currency,r.state,r.invoice?.total,r.aws?.total,r.delta]),[
      ['EUR','currencyMismatch',undefined,'1',null],['USD','currencyMismatch','1',currencies.includes('USD') ? '1' : undefined,null]
    ]);
  }
});

test('keeps open and voided invoice evidence visible without reporting agreement', () => {
  for (const status of ['Open','Voided'] as const) {
    const result = compare([aws()],[invoice({status})]);
    assert.deepEqual(result.rows.map(r => [r.invoiceStatus,r.state,r.delta,r.invoice?.total]),[[status,'notIssued',null,'1']]);
  }
});

test('detects an equal nonzero total assigned entirely to opposite categories while leaving component deltas unknown', () => {
  for (const [awsCategory,invoiceCategory] of [['Tax','Credit'],['Credit','Tax']] as const) {
    for (const [amount,state] of [['-0.001','different'],['0','matched']] as const) {
      const {rows} = compare([aws({chargeCategory:awsCategory,billed:amount})],[invoice({category:invoiceCategory,billedCost:amount})]);
      assert.deepEqual(rows.map(r => [r.state,r.delta]),[[state,{total:'0',tax:null,nonTax:null}]]);
    }
  }
});
