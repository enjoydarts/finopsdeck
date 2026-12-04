import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {createToken,digestToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {confirmAwsFocusImport} from '../src/lib/server/aws-focus-imports.ts';
import {awsFocusS3Budget,confirmAwsFocusS3Read,listAwsFocusS3Connections,prepareAwsFocusS3Read} from '../src/lib/server/aws-focus-s3.ts';

const origin = 'https://admin.example';
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const month = '2026-11';
const bucket = 'fixture-billing';
const owner = '123456789012';
const root = 'reports/demo';
const executionId = '0ec59f4a-239a-44dd-a71b-fce260029af4';
const run = '2026-12-01T05-30-00Z-' + executionId;
const manifestKey = root + '/metadata/BILLING_PERIOD=' + month + '/' + run + '/demo-Manifest.json';
const name = 'demo-00001.csv.gz';
const objectKey = root + '/data/BILLING_PERIOD=' + month + '/' + run + '/' + name;
const uri = 's3://' + bucket + '/' + manifestKey;
const credentials = {accessKeyId:'AKIA'+'X'.repeat(16),secretAccessKey:'p'.repeat(40)};
const row = {
  BillingAccountId:'444455556666',BillingAccountType:'Management Account',SubAccountId:'',BillingCurrency:'USD',
  BillingPeriodStart:'2026-11-01T00:00:00Z',BillingPeriodEnd:'2026-12-01T00:00:00Z',
  ChargePeriodStart:'2026-11-01T00:00:00Z',ChargePeriodEnd:'2026-11-02T00:00:00Z',
  InvoiceId:'',ChargeCategory:'Usage',ChargeClass:'',ServiceName:'Amazon EC2',ResourceId:'',
  CapacityReservationStatus:'',x_ServiceCode:'AmazonEC2',BilledCost:'-0.03',EffectiveCost:'0.02',
  ContractedCost:'0.1',ListCost:'0.2'
};
const columns = Object.keys(row).map(name => ({
  name,type:name.endsWith('Cost') ? 'double' : /(?:Start|End)$/.test(name) ? 'timestamp_milliseconds' : 'string'
}));
const object = Uint8Array.from(gzipSync([Object.keys(row).join(','),Object.values(row).join(','),''].join('\n')));
function manifest(dataKeys = [objectKey]) {
  return new TextEncoder().encode(JSON.stringify({
    exportArn:'arn:aws:bcm-data-exports:us-east-1:111122223333:export/demo-12345678-1234-1234-1234-123456789012',
    executionId,columns,additionalInfo:{rowCount:dataKeys.length},dataFiles:dataKeys.map(key => 's3://' + bucket + '/' + key)
  }));
}

async function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const stamp = Date.now();
  let now = new Date(stamp);
  const key = createToken();
  const token = createToken();
  const otherToken = createToken();
  const cipher = await encryptCredentials(key,id,credentials);
  sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?,'aws','Billing fixture','connected',?,0)`).run(id,now.toISOString());
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run(id,cipher);
  sql.prepare(`INSERT INTO workspace_members (id,role,status,locale,time_zone,display_currency,created_at)
    VALUES ('fixture-admin','admin','active','en','UTC','USD',?)`).run(now.toISOString());
  for (const rawToken of [token,otherToken]) {
    sql.prepare('INSERT INTO workspace_member_sessions VALUES (?,?,?)')
      .run(await digestToken(rawToken),'fixture-admin',stamp+86400000);
  }
  let databaseCalls = 0;
  function prepare(query:string,args:SQLInputValue[] = []) {
    const stmt = sql.prepare(query);
    return {
      bind:(...values:SQLInputValue[]) => prepare(query,values),
      first:async (column?:string) => {
        databaseCalls++;
        const row = stmt.get(...args);
        return (column ? row?.[column] : row) ?? null;
      },
      all:async () => ({results:stmt.all(...args).map(row => ({...row}))}),
      run:async () => {
        databaseCalls++;
        return {meta:stmt.run(...args)};
      }
    };
  }
  const db = {prepare,batch:async (statements:ReturnType<typeof prepare>[]) => {
    databaseCalls++;
    return Promise.all(statements.map(stmt => stmt.all()));
  }} as unknown as D1Database;
  const env = {DB:db,DATA_ENCRYPTION_KEY_V1:key} as Env;
  const reads:string[] = [];
  let fetchedManifest = manifest();
  let selectSize = object.length;
  let changeOnHead = false;
  const fetcher:typeof fetch = async (url,init) => {
    const request = new Request(url,init);
    const target = new URL(request.url);
    const path = decodeURIComponent(target.pathname);
    assert.equal(target.origin,'https://s3.us-east-1.amazonaws.com');
    assert.equal(request.headers.get('x-amz-expected-bucket-owner'),owner);
    assert.equal(request.redirect,'manual');
    reads.push(request.method + ' ' + path);
    const selected = path.endsWith(manifestKey) ? fetchedManifest : object;
    const length = path.endsWith(manifestKey) ? selected.length : selectSize;
    const headers = {
      'content-length':String(length),etag:'"eaff00000"','x-amz-version-id':'fixture-version',
      'x-amz-server-side-encryption':'AES256'
    };
    if (request.method === 'HEAD') {
      if (changeOnHead) sql.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').run(id);
      return new Response(null,{headers});
    }
    assert.equal(target.searchParams.get('versionId'),'fixture-version');
    assert.equal(request.headers.get('if-match'),headers.etag);
    assert.equal(request.headers.get('range'),'bytes=0-' + (length-1));
    return new Response(selected,{status:206,headers:{...headers,'content-range':`bytes 0-${length-1}/${length}`}});
  };
  return {sql,db,env,token,otherToken,reads,advance:(minutes:number) => { now = new Date(now.getTime()+minutes*60000); },
    prepare:(location=uri,account=owner) => prepareAwsFocusS3Read(env,token,origin,id,location,account,now),
    confirm:(quote:string,actor=token,site=origin) => confirmAwsFocusS3Read(env,actor,site,quote,{clock:()=>now,fetcher}),
    archive:(preview:string) => confirmAwsFocusImport(db,key,origin,preview,now.toISOString()),
    badManifest:() => { fetchedManifest = manifest([objectKey.replace('/'+run+'/', '/different-run/')]); },
    maxParts:() => {
      fetchedManifest = manifest(Array.from({length:12},(_,index) => objectKey.replace('00001',String(index+1).padStart(5,'0'))));
    },
    databaseCalls:() => databaseCalls,
    tooLarge:() => { selectSize = awsFocusS3Budget.bytes; },
    rotate:() => { changeOnHead = true; },
    [Symbol.dispose]:() => sql.close()
  };
}

test('S3 charges require an explicit single-use quote and a separate review before archiving FOCUS rows',async () => {
  using f = await fixture();
  assert.deepEqual(await listAwsFocusS3Connections(f.db),[{id,label:'Billing fixture'}]);
  const quote = await f.prepare();
  if (quote.state !== 's3Quote') assert.fail(JSON.stringify(quote));
  assert.deepEqual(f.reads,[]);
  assert.equal((await f.confirm(quote.quote.id,f.otherToken)).state,'s3Error');
  assert.equal((await f.confirm(quote.quote.id,f.token,'https://other.example')).state,'s3Error');
  assert.deepEqual(f.reads,[]);
  const results = await Promise.all([f.confirm(quote.quote.id),f.confirm(quote.quote.id)]);
  const result = results.find(item => item.state === 'ready');
  if (result?.state !== 'ready') assert.fail(JSON.stringify(results));
  assert.equal(results.filter(item => item.state === 'ready').length,1);
  assert.deepEqual(f.reads,[`HEAD /${bucket}/${manifestKey}`,`GET /${bucket}/${manifestKey}`,
    `HEAD /${bucket}/${objectKey}`,`GET /${bucket}/${objectKey}`]);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM aws_focus_batches').get()?.n,0);
  assert.equal(result.preview.rows[0]?.billed,'-0.03');
  assert.equal((await f.archive(result.preview.token)).state,'saved');
  assert.equal((await f.confirm(quote.quote.id)).state,'s3Error');
  assert.equal(f.reads.length,4);
});

test('S3 workflow rejects expired quotes and stops after a credential, delivery or size mismatch',async () => {
  using expired = await fixture();
  assert.equal((await expired.prepare('https://example.org/Manifest.json')).state,'s3Error');
  assert.equal((await expired.prepare(uri,'invalid')).state,'s3Error');
  const expiredQuote = await expired.prepare();
  if (expiredQuote.state !== 's3Quote') assert.fail();
  expired.advance(11);
  assert.equal((await expired.confirm(expiredQuote.quote.id)).state,'s3Error');
  assert.deepEqual(expired.reads,[]);

  using changed = await fixture();
  const changedQuote = await changed.prepare();
  if (changedQuote.state !== 's3Quote') assert.fail();
  changed.rotate();
  assert.equal((await changed.confirm(changedQuote.quote.id)).state,'s3Error');
  assert.equal(changed.reads.length,1);

  using mismatch = await fixture();
  const mismatchQuote = await mismatch.prepare();
  if (mismatchQuote.state !== 's3Quote') assert.fail();
  mismatch.badManifest();
  const bad = await mismatch.confirm(mismatchQuote.quote.id);
  assert.ok('error' in bad && bad.error === 'deliveryMismatch');
  assert.equal(mismatch.reads.length,2);

  using limit = await fixture();
  const limitQuote = await limit.prepare();
  if (limitQuote.state !== 's3Quote') assert.fail();
  limit.tooLarge();
  const oversized = await limit.confirm(limitQuote.quote.id);
  assert.ok('error' in oversized && oversized.error === 'limit');
  assert.equal(limit.reads.length,3);
});

test('S3 maximum-size inventory stays within its AWS request budget and leaves D1 capacity for the route',async () => {
  using f = await fixture();
  f.maxParts();
  const quote = await f.prepare();
  if (quote.state !== 's3Quote') assert.fail();
  const before = f.databaseCalls();
  const result = await f.confirm(quote.quote.id);
  if (result.state !== 'ready') assert.fail(JSON.stringify(result));
  assert.equal(result.preview.rowCount,12);
  assert.equal(f.reads.length,awsFocusS3Budget.requests);
  assert.equal(f.databaseCalls() - before,32);
});
