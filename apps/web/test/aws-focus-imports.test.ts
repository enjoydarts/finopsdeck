import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync, type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {createToken} from '../../../packages/core/src/security.ts';
import {
  awsFocusPreviewFormLimit, confirmAwsFocusImport, createAwsFocusPreview, listAwsFocusImports,
  loadAwsFocusImport, loadAwsFocusSource, undoAwsFocusImport
} from '../src/lib/server/aws-focus-imports.ts';
import {loadAwsInvoiceReconciliation} from '../src/lib/server/aws-invoice-reconciliation.ts';
import {listAwsFocusCostUsageCandidates,loadAwsFocusCostUsageArchive} from '../src/lib/server/aws-focus-cost-usage-export.ts';
import {confirmFocusInvoiceImport,createFocusInvoicePreview,undoFocusInvoiceImport} from '../src/lib/server/focus-invoice-imports.ts';

const origin = 'https://admin.example';
const now = '2026-12-03T00:00:00.000Z';
const arn = 'arn:aws:bcm-data-exports:us-east-1:111122223333:export/demo-12345678-1234-1234-1234-123456789012';
const row = {
  BillingAccountId:'444455556666', BillingAccountType:'Management Account', SubAccountId:'', BillingCurrency:'USD',
  BillingPeriodStart:'2026-11-01T00:00:00Z', BillingPeriodEnd:'2026-12-01T00:00:00Z',
  ChargePeriodStart:'2026-11-01T00:00:00Z', ChargePeriodEnd:'2026-11-02T00:00:00Z',
  InvoiceId:'', ChargeCategory:'Usage', ChargeClass:'', ServiceName:'Amazon EC2', ResourceId:'',
  CapacityReservationStatus:'', x_ServiceCode:'AmazonEC2', BilledCost:'-0.03', EffectiveCost:'0.02',
  ContractedCost:'0.1', ListCost:'0.2'
};

function exportRun(executionId = 'run-1', groups = [['Amazon EC2']], exportArn = arn, month = '2026-11', fields:Record<string,string> = {}) {
  const sourceRow = {...row,...fields};
  const columns = Object.keys(sourceRow).map(name => ({
    name,type:name.endsWith('Cost') || name === 'PricingQuantity' ? 'double' : /(?:Start|End)$/.test(name) ? 'timestamp_milliseconds' : 'string'
  }));
  const parts = groups.map((group,index) => {
    const name = 'demo-' + String(index+1).padStart(5,'0') + '.csv.gz';
    const periodEnd = new Date(month+'-01T00:00:00Z');
    periodEnd.setUTCMonth(periodEnd.getUTCMonth()+1);
    const lines = group.map(ServiceName => Object.values({...sourceRow,ServiceName,
      BillingPeriodStart:month+'-01T00:00:00Z',BillingPeriodEnd:periodEnd.toISOString().replace('.000Z','Z'),
      ChargePeriodStart:month+'-01T00:00:00Z',ChargePeriodEnd:month+'-02T00:00:00Z'
    }).join(','));
    const csv = [columns.map(column => column.name).join(','),...lines].join('\r\n') + '\r\n';
    return {name,gzip:gzipSync(csv).toString('base64')};
  });
  const manifest = JSON.stringify({
    exportArn,executionId,columns,additionalInfo:{rowCount:groups.flat().length},
    dataFiles:parts.map(({name}) => 's3://example-bucket/prefix/demo/data/BILLING_PERIOD='+month+'/' + name)
  },null,2) + '\n';
  return {manifest,parts};
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0071_aws_focus_imports.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0063_focus_invoice_detail.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0132_aws_focus_export_history.sql',import.meta.url),'utf8'));
  function prepare(query:string, args:SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      first:async () => statement.get(...args) ?? null,
      all:async () => ({results:statement.all(...args)}),
      run:async () => ({meta:statement.run(...args)})
    };
  }
  const db = {prepare} as unknown as D1Database;
  const key = createToken();
  const tryPreview = (source:ReturnType<typeof exportRun>) => createAwsFocusPreview(db,key,origin,source,now);
  async function preview(source:ReturnType<typeof exportRun>) {
    const result = await tryPreview(source);
    if (result.state !== 'ready') assert.fail(JSON.stringify(result));
    return result.preview;
  }
  const confirm = (token:string, when = now) => confirmAwsFocusImport(db,key,origin,token,when);
  async function save(source:ReturnType<typeof exportRun>) {
    const result = await confirm((await preview(source)).token);
    if (result.state !== 'saved') assert.fail(JSON.stringify(result));
    return result.id;
  }
  return {db,key,sql,tryPreview,preview,confirm,save,[Symbol.dispose]:() => sql.close()};
}

const costUsageFields = {BillingAccountName:'Synthetic payer',ChargeDescription:'Reported charge',InvoiceIssuerName:'Synthetic issuer',
  PricingQuantity:'2.1',PricingUnit:'Hours',ProviderName:'AWS',PublisherName:'AWS',ServiceCategory:'Compute'};

test('exports exact active AWS originals independently of stored summaries and rejects changed archive evidence', async () => {
  using f = fixture();
  const november = await f.save(exportRun('november',undefined,arn,'2026-11',costUsageFields));
  const octoberSource = exportRun('october',[['Amazon EC2','Amazon EC2']],arn,'2026-10',
    {...costUsageFields,BilledCost:'9007199254740993.000000000000000001',EffectiveCost:'0',PricingQuantity:'2e+1'});
  const october = await f.save(octoberSource);
  f.sql.prepare("UPDATE aws_focus_batches SET report='{}' WHERE id=?").run(october);
  const before = f.sql.prepare('SELECT total_changes() AS n').get()?.n;
  const result = await loadAwsFocusCostUsageArchive(f.db,[november,october]);
  if (result.state !== 'ready') assert.fail(JSON.stringify(result));
  assert.deepEqual(result.months.map(({billingMonth,rowCount}) => [billingMonth,rowCount]),[['2026-10',2],['2026-11',1]]);
  assert.equal(result.months[0]?.totals[0]?.billed,'18014398509481986.000000000000000002');
  assert.equal(result.months[0]?.totals[0]?.effective,'0');
  assert.match(result.csv,/2E1/);
  assert.equal(f.sql.prepare('SELECT total_changes() AS n').get()?.n,before);

  const stored = f.sql.prepare('SELECT source_manifest AS manifest, source_parts AS parts FROM aws_focus_batches WHERE id=?').get(october)!;
  f.sql.prepare('UPDATE aws_focus_batches SET source_manifest=source_manifest||? WHERE id=?').run('\n',october);
  assert.deepEqual(await loadAwsFocusCostUsageArchive(f.db,[october]),{state:'invalid',reason:'archive',billingMonth:'2026-10'});
  f.sql.prepare('UPDATE aws_focus_batches SET source_manifest=?, source_parts=? WHERE id=?')
    .run(stored.manifest!,'[]',october);
  assert.deepEqual(await loadAwsFocusCostUsageArchive(f.db,[october]),{state:'invalid',reason:'archive',billingMonth:'2026-10'});
  f.sql.prepare('UPDATE aws_focus_batches SET source_parts=?, row_count=1 WHERE id=?').run(stored.parts!,october);
  assert.deepEqual(await loadAwsFocusCostUsageArchive(f.db,[october]),{state:'invalid',reason:'archive',billingMonth:'2026-10'});
  assert.equal(await undoAwsFocusImport(f.db,october,now),true);
  assert.deepEqual(await loadAwsFocusCostUsageArchive(f.db,[october,november]),{state:'invalid',reason:'unavailable'});
});

test('pages AWS CSV candidates by anchor scope and month range without source fields', async () => {
  using f = fixture();
  const ids = [];
  for (let index = 0; index < 43; index++) {
    ids.push(await f.save(exportRun(`synthetic-${index}`,undefined,arn,'2026-10',costUsageFields)));
  }
  const anchor = ids[0]!;
  await f.save(exportRun('later',undefined,arn,'2026-11',costUsageFields));
  const otherArn = arn.replace('12345678-','87654321-');
  await f.save(exportRun('other-scope',undefined,otherArn,'2026-10',costUsageFields));
  assert.equal(await undoAwsFocusImport(f.db,ids[1]!,now),true);
  const first = await listAwsFocusCostUsageCandidates(f.db,{anchor,from:'2026-10',to:'2026-10'});
  assert.equal(first.anchor,anchor);
  assert.equal(first.candidates.length,20);
  assert.ok(first.next);
  assert.equal(first.previous,null);
  const second = await listAwsFocusCostUsageCandidates(f.db,{anchor,from:'2026-10',to:'2026-10',before:first.next});
  assert.equal(second.candidates.length,20);
  assert.equal(second.previous,'');
  assert.ok(second.next);
  const third = await listAwsFocusCostUsageCandidates(f.db,{anchor,from:'2026-10',to:'2026-10',before:second.next});
  assert.equal(third.candidates.length,2);
  assert.equal(third.previous,first.next);
  assert.equal(third.next,null);
  const candidates = [...first.candidates,...second.candidates,...third.candidates];
  assert.deepEqual(candidates.map(candidate => candidate.id).sort(),ids.filter(id=>id !== ids[1]).sort());
  assert.deepEqual(Object.keys(candidates[0]!).sort(),['billingMonth','createdAt','executionId','exportArn','id','rowCount']);
  assert.equal(first.anchorCandidate?.id,anchor);

  // A keyset cursor still identifies its place after undo. Previous must end before the current page.
  const range = {anchor:first.candidates[0]!.id,from:'2026-10',to:'2026-10'};
  assert.equal(await undoAwsFocusImport(f.db,second.next,now),true);
  const current = await listAwsFocusCostUsageCandidates(f.db,{...range,before:second.next});
  assert.ok(current.previous);
  const previous = await listAwsFocusCostUsageCandidates(f.db,{...range,before:current.previous});
  const currentIds = current.candidates.map(candidate=>candidate.id);
  assert.equal(previous.candidates.some(candidate=>currentIds.includes(candidate.id)),false);
  assert.ok(previous.next);
  const roundTrip = await listAwsFocusCostUsageCandidates(f.db,{...range,before:previous.next});
  assert.deepEqual(roundTrip.candidates,current.candidates);
});

test('reconciles active invoices using the archived AWS originals for legacy data and performing no writes', async () => {
  using f = fixture();
  const issuer = 'Synthetic AWS issuer';
  const aws = await f.save(exportRun('reconcile-run',undefined,arn,'2026-11',{InvoiceId:'AWS-1',InvoiceIssuerName:issuer,ChargeCategory:'Credit'}));
  const month = row.BillingPeriodStart;
  const invoiceData = {
    BilledCost:'-0.03000',BillingAccountId:row.BillingAccountId,BillingCurrency:row.BillingCurrency,
    BillingPeriodStart:month,BillingPeriodEnd:row.BillingPeriodEnd,ChargeCategory:'Credit',InvoiceDetailCreated:'2026-12-01T02:00:00Z',
    InvoiceDetailDescription:'Reported credit',InvoiceDetailGrain:'{}',InvoiceDetailId:'d1',InvoiceDetailLastUpdated:'2026-12-01T02:00:00Z',
    InvoiceId:'AWS-1',InvoiceIssueDate:'2026-12-01T02:00:00Z',InvoiceIssuerName:issuer,InvoiceIssueStatus:'Issued',
    PaymentDueDate:'',PaymentTerms:'Net 30',ReferenceInvoiceId:'AWS-1'
  };
  const archiveInvoice = async (billed:string,delivered:string,fields:Partial<typeof invoiceData> = {},
    additionalRows:Partial<typeof invoiceData>[] = []) => {
    const lines = [fields,...additionalRows].map(line=>Object.values({...invoiceData,BilledCost:billed,...line}).join(','));
    const csv = [Object.keys(invoiceData).join(','),...lines,''].join('\n');
    const preview = await createFocusInvoicePreview(f.db,f.key,origin,csv,delivered,now);
    if (preview.state !== 'ready') assert.fail(JSON.stringify(preview));
    const confirmed = await confirmFocusInvoiceImport(f.db,f.key,origin,preview.preview.token,now);
    if (confirmed.state !== 'saved') assert.fail(JSON.stringify(confirmed));
    return confirmed.id;
  };
  const invoice = await archiveInvoice('-0.03000','2026-12-02T23:30:00Z');
  const getWrites = () => f.sql.prepare('SELECT total_changes() AS n').get()!.n;
  const before = getWrites();
  const modern = await loadAwsInvoiceReconciliation(f.db,aws,invoice);
  assert.equal(getWrites(),before);
  if (modern.state !== 'ready' || modern.comparison.result.state !== 'ready') assert.fail(JSON.stringify(modern));
  assert.equal(modern.comparison.result.rows[0]?.state,'matched');
  assert.deepEqual(modern.comparison.result.rows[0]?.delta,{total:'0',nonTax:'0',tax:null});

  const blankIssuer = await archiveInvoice('-0.03000','2026-12-02T23:35:00Z',{InvoiceIssuerName:'  '});
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,blankIssuer),{state:'invalidEvidence'});
  const blankInvoice = await archiveInvoice('-0.03000','2026-12-02T23:40:00Z',{},[
    {InvoiceId:'  ',ReferenceInvoiceId:'  ',InvoiceDetailId:'d2',BilledCost:'2'}
  ]);
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,blankInvoice),{state:'invalidEvidence'});
  assert.equal(await undoFocusInvoiceImport(f.db,blankInvoice,now),true);

  const original = f.sql.prepare('SELECT source_manifest AS manifest, report FROM aws_focus_batches WHERE id=?').get(aws)!;
  f.sql.prepare('UPDATE aws_focus_batches SET source_manifest=? WHERE id=?').run('not needed for version 1',aws);
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,invoice),modern);
  const legacy = JSON.parse(String(original.report));
  delete legacy.invoiceEvidenceVersion;
  for (const item of legacy.rows) delete item.invoiceIssuerName;
  f.sql.prepare('UPDATE aws_focus_batches SET report=?,source_manifest=? WHERE id=?').run(JSON.stringify(legacy),String(original.manifest),aws);
  const beforeFallback = getWrites();
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,invoice),modern);
  assert.equal(getWrites(),beforeFallback);
  f.sql.prepare('UPDATE aws_focus_batches SET source_manifest=? WHERE id=?').run('not a valid archive',aws);
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,invoice),{state:'invalidEvidence'});
  f.sql.prepare('UPDATE aws_focus_batches SET source_manifest=? WHERE id=?').run(String(original.manifest),aws);

  const updated = await archiveInvoice('0','2026-12-02T23:45:00Z');
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,invoice),{state:'unavailable'});
  const superseded = await loadAwsInvoiceReconciliation(f.db,aws,updated);
  if (superseded.state !== 'ready' || superseded.comparison.result.state !== 'ready') assert.fail(JSON.stringify(superseded));
  assert.equal(superseded.comparison.result.rows[0]?.delta?.total,'-0.03');
  assert.equal(await undoFocusInvoiceImport(f.db,updated,now),true);
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,invoice),modern);
  assert.equal(await undoAwsFocusImport(f.db,aws,now),true);
  assert.deepEqual(await loadAwsInvoiceReconciliation(f.db,aws,invoice),{state:'unavailable'});
});

test('preview is read-only and confirmation retains exact original files, costs, and paged rows',async () => {
  using f = fixture();
  const source = exportRun('run-1',[Array(50).fill('Amazon EC2'),['=formula','Amazon EC2']]);
  const draft = await f.preview(source);
  assert.deepEqual(draft.scope,{exportArn:arn,billingMonth:'2026-11'});
  assert.equal(draft.rowCount,52);
  assert.equal(draft.rows.length,50);
  assert.deepEqual((await listAwsFocusImports(f.db)).items,[]);
  const [saved,retry] = await Promise.all([f.confirm(draft.token),f.confirm(draft.token)]);
  if (saved.state !== 'saved') assert.fail(JSON.stringify(saved));
  assert.deepEqual(retry,saved);
  const report = f.sql.prepare("SELECT report ->> '$.invoiceEvidenceVersion' AS version FROM aws_focus_batches WHERE id=?").get(saved.id);
  assert.equal(report?.version,1);
  const first = await loadAwsFocusImport(f.db,saved.id);
  assert.deepEqual(first?.rows,draft.rows);
  assert.deepEqual(first?.totals,draft.totals);
  assert.deepEqual(draft.totals,[{billingAccountId:row.BillingAccountId,currency:'USD',
    billingStart:row.BillingPeriodStart,billingEnd:row.BillingPeriodEnd,lines:52,
    billed:'-1.56',effective:'1.04',contracted:'5.2',list:'10.4'}]);
  assert.equal(first?.batch.rowCount,52);
  const page = await loadAwsFocusImport(f.db,saved.id,999);
  assert.equal(page?.page,2);
  assert.equal(page.totalPages,2);
  assert.equal(page.rows.length,2);
  assert.deepEqual(await loadAwsFocusSource(f.db,saved.id),{source:source.manifest,csvSafe:true});
  for (const [index,part] of source.parts.entries()) {
    assert.deepEqual(await loadAwsFocusSource(f.db,saved.id,part.name),{source:part.gzip,csvSafe:index===0});
  }
  assert.equal(await loadAwsFocusSource(f.db,saved.id,'other.csv.gz'),null);
  assert.equal(await loadAwsFocusSource(f.db,'unknown',source.parts[0]!.name),null);
  assert.equal(await loadAwsFocusImport(f.db,'unknown'),null);
  assert.deepEqual(await f.tryPreview({...source,parts:[...source.parts].reverse()}),{state:'unchanged'});
});

test('independent previews racing for an execution preserve the winning receipt and reject changed bytes',async () => {
  using f = fixture();
  const original = exportRun();
  const changed = {...original,manifest:' ' + original.manifest};
  const [a,b,c] = await Promise.all([f.preview(original),f.preview(original),f.preview(changed)]);
  const [first,second] = await Promise.all([f.confirm(a.token),f.confirm(b.token)]);
  assert.deepEqual([first.state,second.state].sort(),['saved','unchanged']);
  assert.deepEqual(await f.confirm(c.token),{state:'conflict'});
  assert.deepEqual(await f.tryPreview(changed),{state:'conflict'});
  // Changing the GZIP modification time leaves every expanded CSV byte unchanged.
  const gzip = Buffer.from(original.parts[0]!.gzip,'base64');
  gzip.writeUInt32LE(1,4);
  assert.deepEqual(await f.tryPreview({...original,parts:[{name:original.parts[0]!.name,gzip:gzip.toString('base64')}]}),
    {state:'conflict'});
  const invoice = await listAwsFocusImports(f.db);
  assert.equal(invoice.items.length,1);
  assert.equal((await loadAwsFocusSource(f.db,invoice.items[0]!.id))?.source,original.manifest);

  const left = await f.preview(exportRun('run-2',[['first']]));
  const right = await f.preview(exportRun('run-2',[['second']]));
  assert.deepEqual((await Promise.all([f.confirm(left.token),f.confirm(right.token)])).map(r=>r.state).sort(),['conflict','saved']);
});

test('undo erases original artifacts and report and durably prevents confirmation for the same execution',async () => {
  using f = fixture();
  const source = exportRun();
  const draft = await f.preview(source);
  const result = await f.confirm(draft.token);
  if (result.state !== 'saved') assert.fail(JSON.stringify(result));
  const {id} = result;
  assert.equal(await undoAwsFocusImport(f.db,id,'2026-12-02T23:59:00.000Z'),false);
  assert.equal(await undoAwsFocusImport(f.db,id,now),true);
  const writes = f.sql.prepare('SELECT total_changes() AS writes').get()!.writes;
  assert.equal(await undoAwsFocusImport(f.db,id,'2026-12-03T00:01:00.000Z'),true);
  assert.equal(f.sql.prepare('SELECT total_changes() AS writes').get()!.writes,writes);
  assert.deepEqual(await f.confirm(draft.token),{state:'undone'});
  assert.deepEqual(await f.tryPreview(source),{state:'undone'});
  assert.equal(await loadAwsFocusSource(f.db,id),null);
  assert.equal(await loadAwsFocusSource(f.db,id,source.parts[0]!.name),null);
  const details = await loadAwsFocusImport(f.db,id);
  assert.equal(details?.batch.undoneAt,now);
  assert.equal(details.batch.rowCount,1);
  assert.deepEqual([details.rows,details.parts,details.totals],[[],[],[]]);
  assert.deepEqual({...f.sql.prepare('SELECT source_manifest,source_parts,report FROM aws_focus_batches WHERE id=?').get(id)},
    {source_manifest:null,source_parts:null,report:null});
  assert.equal(await undoAwsFocusImport(f.db,'unknown',now),false);
  const otherArn = arn.replace('111122223333','777788889999');
  const other = await f.save(exportRun('run-1',[['separate export']],otherArn));
  assert.equal((await loadAwsFocusImport(f.db,other))?.batch.exportArn,otherArn);
  const otherMonth = await f.save(exportRun('run-1',[['separate month']],arn,'2026-10'));
  assert.equal((await loadAwsFocusImport(f.db,otherMonth))?.batch.billingMonth,'2026-10');
});

test('preview is bound to origin and expiry and snapshots caller-owned data before asynchronous decoding',async () => {
  using f = fixture();
  const upload = exportRun();
  const {manifest,parts} = structuredClone(upload);
  const pending = f.preview(upload);
  upload.parts[0]!.gzip = 'not valid';
  upload.manifest = '{}';
  const draft = await pending;
  assert.deepEqual(await f.confirm(draft.token,'2026-12-03T00:15:00.000Z'),{state:'expired'});
  assert.deepEqual(await confirmAwsFocusImport(f.db,f.key,'https://other.example',draft.token,now),{state:'expired'});
  assert.deepEqual(await f.confirm('a'.repeat(awsFocusPreviewFormLimit+1)),{state:'expired'});
  assert.deepEqual(await f.confirm(draft.token.slice(0,-8)),{state:'expired'});
  assert.deepEqual(await f.confirm(draft.token+'\n'),{state:'expired'});
  assert.deepEqual((await listAwsFocusImports(f.db)).items,[]);
  const saved = await f.confirm(draft.token);
  if (saved.state !== 'saved') assert.fail(JSON.stringify(saved));
  assert.deepEqual(await loadAwsFocusSource(f.db,saved.id),{source:manifest,csvSafe:true});
  assert.deepEqual(await loadAwsFocusSource(f.db,saved.id,parts[0]!.name),{source:parts[0]!.gzip,csvSafe:true});
});

test('bad compressed files, oversized receipts and invalid manifests never create archive rows',async () => {
  using f = fixture();
  const source = exportRun();
  assert.deepEqual(await f.tryPreview({...source,parts:[{name:source.parts[0]!.name,gzip:'broken'}]}),{state:'badFile'});
  assert.deepEqual(await f.tryPreview({...source,manifest:' '.repeat(16*1024+1)}),{state:'limit'});
  assert.equal((await f.tryPreview({...source,manifest:'{}'})).state,'invalid');
  assert.deepEqual((await listAwsFocusImports(f.db)).items,[]);
});

test('history keyset pagination includes distinct executions created at the same instant',async () => {
  using f = fixture();
  const ids:string[] = [];
  for (let i=0;i<21;i++) ids.push(await f.save(exportRun('run-'+i)));
  const first = await listAwsFocusImports(f.db);
  assert.equal(first.items.length,20);
  assert.ok(first.next);
  const last = await listAwsFocusImports(f.db,first.next);
  assert.equal(last.before,first.next);
  assert.equal(last.next,null);
  assert.deepEqual([...first.items,...last.items].map(item=>item.id).sort(),ids.sort());
});
