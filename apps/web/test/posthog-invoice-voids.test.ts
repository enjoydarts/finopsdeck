import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { runCollection } from '../src/lib/server/collector.ts';
import type { CollectionPage } from '../../../packages/plugin-sdk/src/index.ts';

const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const credentials = {region:'eu',organizationUuid:'497F6ECA-6276-4993-BFEB-53CBBBBA6F08'};
const accountId = 'eu/497f6eca-6276-4993-bfeb-53cbbbba6f08';
const received = '2026-11-30T12:00:00.000Z';
const earlier = '2026-11-28T12:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  function prepare(query:string,args:SQLInputValue[] = []) {
    const stmt = sql.prepare(query);
    const all = () => ({results:stmt.all(...args)});
    const run = () => ({meta:stmt.run(...args)});
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),first:()=>stmt.get(...args) ?? null,
      all,run,execute:()=>stmt.columns().length ? all() : run()};
  }
  const db = {prepare,batch(statements:ReturnType<typeof prepare>[]) {
    sql.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.execute());
      sql.exec('COMMIT');
      return results;
    } catch (cause) {sql.exec('ROLLBACK'); throw cause;}
  }} as unknown as D1Database;
  return {sql,db,[Symbol.dispose]:()=>sql.close()};
}

test('durable PostHog voids retain first receipt across a bounded batch and require the current snapshot claim', async () => {
  using f = fixture();
  const {sql,db} = f;
  const markerTable = sql.prepare("SELECT name FROM sqlite_schema WHERE name='posthog_void_invoices'").get();
  assert.equal(markerTable?.name,'posthog_void_invoices');
  const { posthogInvoiceScope, posthogSnapshotCommit, posthogVoidInvoiceWrites } = await import('../src/lib/server/posthog-invoice-voids.ts');
  const scope = await posthogInvoiceScope(credentials);
  assert.equal(scope.id,accountId);
  const job = {connectionId:'one',generation:0,leaseToken:'active'};
  const processingUntil = Date.now() + 60_000;
  const rows = Array.from({length:400},(_,i) => ({
    metricId:'posthog.invoice_total',resourceId:'invoice/' + String(i).padStart(3,'0') + 'x'.repeat(125),observedAt:earlier,billingAccountId:accountId
  }));
  const page: CollectionPage = {observations:[],sources:[{id:'invoices',status:'available'}],withdrawnCosts:rows};
  async function write(candidate:CollectionPage = page, observedAt = received) {
    sql.exec("UPDATE connections SET lease_token='active'");
    const commit = posthogSnapshotCommit(db,job,processingUntil);
    const writes = posthogVoidInvoiceWrites(db,commit.job,candidate,scope,observedAt);
    await db.batch([commit.begin,...writes]);
    return writes.length;
  }
  const count = () => sql.prepare('SELECT count(*) AS n FROM posthog_void_invoices').get()?.n;
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,lease_until,processing_until)
    VALUES ('one','posthog','PostHog','connected','2026-11-30',0,'active',0,?)`).run(processingUntil);
  await write();
  assert.equal(count(),0);
  sql.prepare('UPDATE connections SET lease_until=?, processing_until=?').run(processingUntil,processingUntil+1);
  await write();
  assert.equal(count(),0);
  sql.prepare('UPDATE connections SET processing_until=?, generation=1').run(processingUntil);
  await write();
  assert.equal(count(),0);
  sql.exec('UPDATE connections SET generation=0');
  await write({...page,sources:[{id:'invoices',status:'unavailable'}]});
  await write({...page,withdrawnCosts:[...rows,{...rows[0]!,resourceId:'invoice/overflow'}]});
  await write({...page,withdrawnCosts:[...rows.slice(1),{...rows[0]!,billingAccountId:'us/' + credentials.organizationUuid.toLowerCase()}]});
  assert.equal(count(),0);
  assert.equal(await write(),1);
  assert.equal(count(),400);
  await write(page,earlier);
  sql.exec('DELETE FROM connections');
  const first = sql.prepare('SELECT * FROM posthog_void_invoices WHERE invoice_resource_id=?').get(rows[0]!.resourceId);
  assert.equal(first?.billing_account_key,scope.key);
  assert.equal(first?.first_observed_at,received);
  assert.equal(count(),400);
});

test('a PostHog Queue snapshot whose lease expires before D1 execution stores no void, positive invoice or completion', async t => {
  using f = fixture();
  const {sql,db} = f;
  const key = createToken();
  const actual = Date.now();
  const workerClock = actual - 10_000;
  const expiredLease = actual - 1;
  t.mock.method(Date,'now',() => workerClock);
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token,lease_until)
    VALUES ('one','posthog','PostHog','pending','2026-11-30',0,'active',?)`).run(expiredLease);
  sql.prepare('INSERT INTO credentials VALUES (?,?)').run('one',await encryptCredentials(key,'one',
    {...credentials,apiKey:'phx_fixture'}));
  let invoiceReads = 0;
  t.mock.method(globalThis,'fetch',async (input: string | URL) => {
    const url = new URL(input);
    assert.equal(url.origin,'https://eu.posthog.com');
    if (url.pathname.endsWith('/invoices/')) {
      invoiceReads++;
      return Response.json({next:null,results:[
        {id:'in_void',status:'void'},
        {id:'in_open',status:'open',number:'PH-42',currency:'eur',total:'2.5',amount_due:'2.5',amount_paid:'0',
          period_start:'2026-10-01T00:00:00Z',period_end:'2026-11-01T00:00:00Z'}
      ]});
    }
    return new Response(null,{status:429,headers:{'Retry-After':'10'}});
  });
  const collect = () => runCollection({DB:db,DATA_ENCRYPTION_KEY_V1:key} as Env,
    {connectionId:'one',generation:0,leaseToken:'active',observedAt:received},() => received);
  await collect();
  assert.equal(invoiceReads,1);
  for (const table of ['posthog_void_invoices','cost_records','observations','metric_current','collection_resources','alerts']) {
    assert.equal(sql.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,0,table);
  }
  const connection = sql.prepare('SELECT status, last_collected_at, lease_token FROM connections').get();
  assert.equal(connection?.status,'pending');
  assert.equal(connection?.last_collected_at,null);
  assert.equal(connection?.lease_token,'active');

  // Inject an error at completion after a valid rotation and the invoice writes.
  sql.prepare('UPDATE connections SET lease_until=?, processing_until=NULL').run(actual + 60_000);
  sql.exec(`CREATE TRIGGER reject_completion BEFORE UPDATE OF status ON connections
    BEGIN SELECT RAISE(ABORT,'fixture batch failure'); END`);
  await assert.rejects(collect(),/fixture batch failure/);
  assert.equal(sql.prepare('SELECT lease_token FROM connections').get()?.lease_token,'active');
  assert.equal(sql.prepare('SELECT count(*) AS n FROM posthog_void_invoices').get()?.n,0);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM cost_records').get()?.n,0);

  // A fresh lease proves the same response carries both explicit void and billable evidence.
  sql.exec('DROP TRIGGER reject_completion; UPDATE connections SET processing_until=NULL');
  await collect();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM posthog_void_invoices').get()?.n,1);
  assert.equal(sql.prepare('SELECT billed_cost FROM cost_records').get()?.billed_cost,'2.5');
  assert.equal(sql.prepare('SELECT lease_token FROM connections').get()?.lease_token,null);
});
