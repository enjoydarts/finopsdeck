import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { compareUploadedOciReports, ociCostReportUploadLimits } from '../src/lib/server/oci-cost-report-upload.ts';

const header = [
  'lineItem/referenceNo','lineItem/TenantId','lineItem/intervalUsageStart','lineItem/intervalUsageEnd',
  'product/service','product/region','product/compartmentId','product/resourceId','cost/subscriptionId','cost/productSku','cost/billingUnitReadable',
  'cost/overageFlag','cost/currencyCode','cost/myCost','usage/billedQuantity','cost/unitPrice',
  'lineItem/isCorrection','lineItem/backReferenceNo'
].join(',') + '\r\n';
const tenancy = 'ocid1.tenancy.oc1..' + 'a'.repeat(60);
const asOf = '2026-12-01T00:00:00.000Z';
function csv(reference: string, day: string, quantity = 1) {
  return header + [reference,tenancy,day+'T01:00:00Z',day+'T02:00:00Z',
    'Compute','us-ashburn-1','compartment-one','instance-one','subscription-one','B12345','ONE OCPU HOUR','false','USD',2*quantity,
    quantity,'2','false',''].join(',') + '\r\n';
}

function body(previous: readonly File[], current: readonly File[]) {
  const form = new FormData();
  for (const file of previous) form.append('previous',file);
  for (const file of current) form.append('current',file);
  return new Request('https://unit.test/costs/changes/oci-reports',{method:'POST',body:form});
}
const file = (contents: string, name = 'report.csv') => new File([contents],name);
const zipped = (contents: string) => new File([new Uint8Array(gzipSync(contents))],'report.csv.gz');

test('analyzes a mix of OCI CSV and gzip parts without combining currencies or sources', async () => {
  const previous = [file(csv('prev','2026-11-22'))];
  const current = [zipped(csv('part1','2026-11-29',2)),file(csv('part2','2026-11-29',3))];
  const result = await compareUploadedOciReports(body(previous,current),asOf);
  assert.equal(result.state,'ready');
  if (result.state !== 'ready') throw new Error('comparison unavailable');
  assert.equal(result.spans.current.rows,2);
  assert.deepEqual(result.comparisons.map(({currency,previous,current,volume,rate}) => ({currency,previous,current,volume,rate})),
    [{currency:'USD',previous:'2',current:'10',volume:'8',rate:'0'}]);
});

test('reports invalid row numbers and ignores names as proof of content', async () => {
  const previous = [file(csv('prev','2026-11-22'))];
  assert.deepEqual(await compareUploadedOciReports(body(previous,[file('not,a,report.csv')]),asOf),{state:'schema',file:2});
  const malformed = csv('current','2026-11-29').replace(',USD,2,1,2,',',USD,,1,2,');
  assert.deepEqual(await compareUploadedOciReports(body(previous,[file(malformed)]),asOf),{state:'row',file:2,row:2});
  const invalidGzip = new File([Uint8Array.of(31,139,1,2)],'report.csv.gz');
  assert.deepEqual(await compareUploadedOciReports(body(previous,[invalidGzip]),asOf),{state:'bad_file'});
});

test('rejects missing files, too many parts and decompression past the shared limit', async () => {
  const previous = file(csv('prev','2026-11-22'));
  assert.deepEqual(await compareUploadedOciReports(body([],[previous]),asOf),{state:'bad_file'});
  assert.deepEqual(await compareUploadedOciReports(body(Array(ociCostReportUploadLimits.files).fill(previous),[previous]),asOf),
    {state:'limit'});
  const expanded = zipped('x'.repeat(ociCostReportUploadLimits.csvBytes));
  assert.deepEqual(await compareUploadedOciReports(body([previous],[expanded]),asOf),{state:'limit'});
});
