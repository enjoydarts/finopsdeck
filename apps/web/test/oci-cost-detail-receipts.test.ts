import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { ociCostDetailReceiptWrites } from '../src/lib/server/oci-cost-detail-receipts.ts';

const periodStart = '2026-11-20T00:00:00.000Z';
const periodEnd = '2026-11-21T00:00:00.000Z';
const first = '2026-11-24T03:00:00.000Z';
const second = '2026-11-24T05:00:00.000Z';
const third = '2026-11-25T05:00:00.000Z';
const job = {connectionId:'one',generation:3,leaseToken:'lease'};

function account(observedAt:string): ProviderObservation {
  return {metricId:'oci.daily_cost',resourceId:'account',kind:'cost',unit:'money',currency:'USD',value:'14.25',
    observedAt,periodStart,periodEnd,source:'api',quality:'actual',coverage:'account',completeness:'complete',
    costEvidence:{billingAccountId:'tenancy'}};
}

function details(observedAt:string,amount = '2.125'): ProviderObservation[] {
  return [
    {...account(observedAt),metricId:'oci.daily_service_cost',coverage:'resource',resourceId:'service/Compute',value:amount},
    {...account(observedAt),metricId:'oci.daily_resource_cost',coverage:'resource',resourceId:'resource/VM',value:'2'}
  ];
}

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES ('one','oci','one','connected','2026-01-01',0,3,'lease');
    INSERT INTO connection_backfills (connection_id,next_date,end_date,status)
    VALUES ('one','2026-11-20','2026-11-21','pending')`);
  const db = {prepare(query:string) {return {bind(...args:SQLInputValue[]) {
    return {run:() => sql.prepare(query).run(...args)};
  }};}} as unknown as D1Database;
  async function write(observedAt:string,points:ProviderObservation[], options: {
    guard?: typeof job & {historyDate?:string}; ledger?:boolean
  } = {}) {
    const records = await mapCostRecords('oci','one',[account(observedAt)]);
    const guard = options.guard ?? job;
    const writes = [...(options.ledger === false ? [] : costRecordWrites(db,guard,records)),
      ...ociCostDetailReceiptWrites(db,guard,records,points)];
    for (const write of writes) await write.run();
  }
  function read() {
    const row = sql.prepare('SELECT observed_at,details FROM oci_cost_detail_receipts').get()!;
    return [row.observed_at,row.details === null ? null : JSON.parse(row.details as string)];
  }
  return {sql,write,read,[Symbol.dispose]:() => sql.close()};
}

test('OCI recollection anchors all current siblings, unchanged amounts and currency-only revisions',async () => {
  using f = fixture();
  const rows = [['service','service/Compute','2.125'],['resource','resource/VM','2']];
  await f.write(first,details(first));
  assert.deepEqual(f.read(),[first,rows]);
  await f.write(second,details(second));
  assert.deepEqual(f.read(),[second,rows]);
  await f.write(third,[...details(third,'3.4'),...details(second),{...details(third)[0]!,currency:'EUR'}],
    {guard:{...job,historyDate:'2026-11-20'}});
  assert.deepEqual(f.read(),[third,[['service','service/Compute','3.4'],rows[1]]]);
  await f.write(third,[]);
  await f.write(first,details(first));
  assert.deepEqual(f.read(),[third,[['service','service/Compute','3.4'],rows[1]]]);
  await f.write('2026-11-26T03:00:00.000Z',[]);
  assert.deepEqual(f.read(),['2026-11-26T03:00:00.000Z',[]]);
});

test('OCI rejects stale generation, lease and backfill position even for an existing ledger receipt',async () => {
  using f = fixture();
  await f.write(first,details(first));
  f.sql.exec('DELETE FROM oci_cost_detail_receipts');
  for (const guard of [{...job,generation:2},{...job,leaseToken:'old'},{...job,historyDate:'2026-11-19'}]) {
    await f.write(first,details(first),{guard,ledger:false});
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM oci_cost_detail_receipts').get()?.n,0);
  }
});

test('duplicate identities or UTF-8 snapshots above 512 KiB withhold all detail on the receipt',async () => {
  using f = fixture();
  await f.write(first,[...details(first),...details(first)]);
  assert.deepEqual(f.read(),[first,null]);
  const row = details(second)[0]!;
  await f.write(second,[{...row,resourceId:'service/' + '猫'.repeat(180000)}]);
  assert.deepEqual(f.read(),[second,null]);
});
