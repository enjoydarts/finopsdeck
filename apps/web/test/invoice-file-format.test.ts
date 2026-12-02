import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeInvoiceFile, invoiceFileFields, invoiceFileLimits, invoiceIdentity, parseInvoiceFile, type InvoiceFileFormat } from '../src/lib/server/invoice-file-format.ts';

const invoice = {
  issuer: 'Café, "Ltd"', billingAccountId: 'A1', invoiceId: 'I-1', currency: 'EUR',
  billingPeriodStart: '2024-02-29', billingPeriodEnd: '2024-03-01', issuedOn: '2024-04-02',
  billedAmount: '-900719925474099312345.000030'
};

function issues(format: InvoiceFileFormat, text: string) {
  const result = parseInvoiceFile(format, text);
  assert.equal(result.state, 'invalid');
  return result.issues;
}

test('round trips exact invoice data and normalizes issuer identity in both formats', () => {
  for (const format of ['json', 'csv'] as const) {
    const text = encodeInvoiceFile(format, [{...invoice, issuer: invoice.issuer.normalize('NFD')}]);
    assert.deepEqual(parseInvoiceFile(format, '\uFEFF' + text), {state: 'ready', rows: [{
      row: format === 'json' ? 1 : 2, invoice, identity: JSON.stringify([invoice.issuer.toUpperCase(), 'A1', 'I-1'])
    }]});
  }
});

test('supports reordered CSV header, rejects duplicate headers and reports original record lines', () => {
  const fields = [...invoiceFileFields].reverse();
  const csv = fields.join(',') + '\n' + fields.map(key => key === 'issuer' ? '"a\nb"' : invoice[key]).join(',') + '\r\nonly-one';
  assert.deepEqual(issues('csv', csv), [{row: 2, field: 'issuer', code: 'value'}, {row: 4, code: 'schema'}]);
  assert.deepEqual(issues('csv', csv.replace('currency','issuer')), [{row: 1, code: 'schema'}]);
  for (const suffix of ['x"y', '"x"y', '"unclosed', 'bare\rCR']) {
    assert.deepEqual(issues('csv', fields.join(',') + '\n' + suffix), [{row: 2, code: 'schema'}]);
  }
});

test('validates every relevant field and strict JSON shape, type and duplicate keys', () => {
  const invalid = {...invoice, issuer: ' issuer', billingAccountId: 'a\u0000', invoiceId: '\ud800', currency: 'ZZZ',
    billingPeriodStart: '2023-02-29', billingPeriodEnd: '2024-13-01', issuedOn: '2024-12-01T00:00:00Z', billedAmount: '-1e10'};
  assert.deepEqual(issues('json', JSON.stringify([invalid])).map(i => i.field), invoiceFileFields);
  assert.deepEqual(issues('json',JSON.stringify([{...invoice, billingPeriodEnd: invoice.billingPeriodStart}])), [{row: 1, field: 'billingPeriodEnd', code: 'value'}]);
  assert.equal(issues('json',JSON.stringify([{...invoice, billedAmount: 0}]))[0]?.field, 'billedAmount');
  for (const data of [invoice, [{...invoice, extra: ''}], [{}], [null]]) {
    assert.equal(issues('json', JSON.stringify(data))[0]?.code, 'schema');
  }
  assert.equal(issues('json', JSON.stringify([invoice]).replace('"issuer":','"issuer":"first","\\u0069ssuer":'))[0]?.code, 'schema');
});

test('flags duplicate identities across corrected invoices but distinguishes account and document case', () => {
  const amended = {...invoice, issuer: invoice.issuer.toUpperCase(), currency: 'USD', billedAmount: '0'};
  assert.deepEqual(issues('json', JSON.stringify([invoice, amended])), [{row: 2, code: 'duplicate'}]);
  for (const different of [{billingAccountId: 'a1'}, {invoiceId: 'i-1'}]) {
    const parsed = parseInvoiceFile('json', JSON.stringify([invoice, {...amended, ...different}]));
    assert.equal(parsed.state, 'ready');
    assert.equal(parsed.rows[1]?.invoice.billedAmount, '0');
  }
});

test('bounds UTF-8 bytes, rows, identifier lengths and diagnostics, and rejects empty batches', () => {
  assert.deepEqual(invoiceFileLimits, {bytes: 65536, rows: 100});
  for (const format of ['csv', 'json'] as const) {
    assert.equal(issues(format, encodeInvoiceFile(format, []))[0]?.code, 'empty');
    assert.equal(issues(format, '日'.repeat(22000))[0]?.code, 'limit');
    const invoices = Array.from({length:100}, (_, i) => ({...invoice, invoiceId: String(i)}));
    assert.equal(parseInvoiceFile(format, encodeInvoiceFile(format, invoices)).state, 'ready');
    assert.equal(issues(format, encodeInvoiceFile(format, [...invoices, invoice]))[0]?.code, 'limit');
  }
  assert.equal(issues('json',JSON.stringify([{...invoice, invoiceId: 'i'.repeat(129)}]))[0]?.field, 'invoiceId');
  assert.ok(issues('json', JSON.stringify(Array(90).fill({}))).length < 90);
});

test('CSV exports protect formula-like text while retaining exact signed amounts and JSON identifiers', () => {
  const record = {...invoice, invoiceId: '=1+1'};
  assert.ok(encodeInvoiceFile('csv', [record]).includes('"\'=1+1"'));
  assert.ok(encodeInvoiceFile('csv', [record]).includes('"' + invoice.billedAmount + '"'));
  assert.deepEqual(JSON.parse(encodeInvoiceFile('json', [record])), [record]);
});

test('rejects an over-wide CSV record before counting the following records', () => {
  const csv = encodeInvoiceFile('csv', []) + ','.repeat(60_000) + '\n' + '\n'.repeat(100);
  assert.deepEqual(issues('csv', csv), [{row: 2, code: 'schema'}]);
});

test('recreates the parsed identity from an invoice payload', () => {
  const raw = {...invoice, issuer: invoice.issuer.normalize('NFD'), invoiceId: 'Café'.normalize('NFD')};
  const result = parseInvoiceFile('json', encodeInvoiceFile('json', [raw]));
  assert.equal(result.state, 'ready');
  assert.equal(invoiceIdentity(raw), result.rows[0]!.identity);
});

test('matches the uppercase forms of a Unicode issuer and keeps account and invoice case significant',() => {
  const named = {...invoice,issuer:'Straße GmbH'};
  assert.equal(invoiceIdentity(named),invoiceIdentity({...named,issuer:'STRASSE GMBH'}));
  assert.equal(invoiceIdentity(named),invoiceIdentity({...named,issuer:'STRAẞE GMBH'}));
  assert.notEqual(invoiceIdentity(named),invoiceIdentity({...named,billingAccountId:'a1'}));
  assert.notEqual(invoiceIdentity(named),invoiceIdentity({...named,invoiceId:'i-1'}));
});

test('marked exports preserve identities with spreadsheet formula prefixes or literal apostrophes', () => {
  const prefixes = ['=', '+', '-', '@', "'", "'=", "''"];
  const invoices = prefixes.map(prefix => ({
    ...invoice, issuer: prefix + 'Issuer', billingAccountId: prefix + 'Account', invoiceId: prefix + 'Invoice'
  }));
  const csv = encodeInvoiceFile('csv', invoices);
  assert.ok(csv.startsWith('"issuerEscapedV1",'));
  const result = parseInvoiceFile('csv', csv);
  assert.equal(result.state, 'ready');
  assert.deepEqual(result.rows.map(row => row.invoice), invoices);
  assert.deepEqual(result.rows.map(row => row.identity), invoices.map(invoiceIdentity));
  for (const record of invoices) {
    assert.ok(csv.includes('"' + "'" + record.invoiceId + '"'));
  }
});

test('plain templates keep literal apostrophes and marked headers allow reordered fields', () => {
  const plain = encodeInvoiceFile('csv', []);
  assert.ok(plain.startsWith('"issuer",'));
  const raw = "'=literal";
  const values = [raw, raw, raw, invoice.currency, invoice.billingPeriodStart, invoice.billingPeriodEnd, invoice.issuedOn, invoice.billedAmount];
  const parsed = parseInvoiceFile('csv', plain + values.join(','));
  assert.equal(parsed.state, 'ready');
  for (const field of ['issuer','billingAccountId','invoiceId'] as const) assert.equal(parsed.rows[0]?.invoice[field], raw);

  const marked = ['billedAmount','issuerEscapedV1',...invoiceFileFields.slice(1,-1)].join(',') + '\n' +
    [invoice.billedAmount,"''=literal",...values.slice(1,-1)].join(',');
  const reordered = parseInvoiceFile('csv', marked);
  assert.equal(reordered.state, 'ready');
  assert.equal(reordered.rows[0]?.invoice.issuer, raw);
  assert.equal(reordered.rows[0]?.invoice.billingAccountId, '=literal');
});
