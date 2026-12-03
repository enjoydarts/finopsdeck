import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { cloudflareAnomalyEligible, cloudflareAnomalyMetric, cloudflareCostAnomalyPendingWrites } from '../src/lib/server/cloudflare-cost-anomaly-tracking.ts';
import { loadCloudflareCostIncidentAssessment } from '../src/lib/server/cloudflare-cost-anomalies.ts';
import { acknowledgeCostAnomaly, applyCostAnomalyAssessment, loadCostAnomalyIncidentPage, nextCostAnomalyPending,
  type CostAnomalyPending } from '../src/lib/server/cost-anomaly-incidents.ts';

const day = '2026-11-24', at = '2026-11-25T04:06:08.000Z';
const payer = 'a'.repeat(64), anchor = '2026-11-01T00:00:00.000Z';
const job = {connectionId:'one',generation:1,leaseToken:'live-lease',historyDate:day};
const charge = (currency:string,amount:string,adjustment=false) => [currency,cloudflareAnomalyMetric,amount,anchor,adjustment];
const workers = 'cloudflare.daily_workers_billed_usage_cost', r2 = 'cloudflare.daily_r2_billed_usage_cost';
const product = (id:string,amount:string|null,cycle=anchor,adjustment:boolean|null=false) => ['USD',id,amount,cycle,adjustment];

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  const queries:string[]=[];
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...args:SQLInputValue[])=>prepare(query,args),run:()=>({meta:sql.prepare(query).run(...args)}),
      first:()=>sql.prepare(query).get(...args) ?? null,all:()=>({results:sql.prepare(query).all(...args)})};
  }
  const db = {prepare(query:string) {queries.push(query); return prepare(query);},batch(statements:ReturnType<typeof prepare>[]) {
    sql.exec('BEGIN');
    try {
      const results = statements.map(statement=>statement.run());
      sql.exec('COMMIT');
      return results;
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,generation,created_at,due_at,lease_token)
    VALUES ('one','cloudflare','One','connected',1,'2026-01-01',0,'live-lease'),
      ('other','cloudflare','Other','connected',1,'2026-01-01',0,'other-lease');
    UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='one';
    INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('one','2026-11-24','2026-11-25','pending')`);
  const receipt = (charges:unknown[],date=day,observedAt=at,account:string|null=payer) => sql.prepare(
    'INSERT OR REPLACE INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)').run('one',date,observedAt,account,JSON.stringify(charges));
  const enqueue = async (received=at,identity=job) => {
    const writes = cloudflareCostAnomalyPendingWrites(db,identity,received);
    for (const write of writes) await write.run();
  };
  const eligible = () => sql.prepare(`SELECT p.currency FROM cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE ${cloudflareAnomalyEligible} ORDER BY p.currency`).all().map(r=>r.currency);
  const pending = ():CostAnomalyPending => ({
    connectionId:'one',generation:1,date:day,provider:'cloudflare',metricId:cloudflareAnomalyMetric,currency:'USD',
    token:'pending-token',observedThrough:at,sourceRecordKey:JSON.stringify([day,'USD',at]),billingAccountKey:payer
  });
  return {db,sql,queries,receipt,enqueue,eligible,pending,[Symbol.dispose]:()=>sql.close()};
}

test('Cloudflare tracks each selected receipt currency and only once per payer, day and receipt',async()=>{
  using f=fixture();
  f.receipt([charge('USD','9007199254740993.000000001'),charge('EUR','0')]);
  await f.enqueue();
  assert.deepEqual(f.eligible(),['EUR','USD']);
  const progress=()=>f.sql.prepare(`SELECT pending_generation,pending_billing_account_key,pending_source_record_key,pending_token
    FROM cost_anomaly_progress WHERE currency='USD'`).get()!;
  const first=progress();
  assert.deepEqual([first.pending_generation,first.pending_billing_account_key,first.pending_source_record_key],
    [1,payer,JSON.stringify([day,'USD',at])]);
  await f.enqueue();
  assert.equal(progress().pending_token,first.pending_token);
  f.sql.prepare('INSERT INTO cloudflare_cost_anomaly_assessed_days VALUES (?,?,?)').run(payer,'USD',day);
  assert.deepEqual(f.eligible(),['EUR']);
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='one'");
  assert.deepEqual(f.eligible(),[]);
});

test('Cloudflare withholds empty, oversized, superseded, non-yesterday and stale backfill work',async()=>{
  using f=fixture();
  f.receipt([]); await f.enqueue();
  f.receipt(Array.from({length:17},(_,i)=>charge('AA'+String.fromCharCode(65+i),'1'))); await f.enqueue();
  assert.deepEqual(f.eligible(),[]);
  f.receipt([charge('USD','1')]);
  await f.enqueue(at,{...job,leaseToken:'expired'});
  await f.enqueue(at,{...job,generation:2});
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='other'");
  await f.enqueue(); assert.deepEqual(f.eligible(),[]);
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM cost_anomaly_progress').get()?.count,0);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='one'");
  await f.enqueue('2026-11-25T03:00:00.000Z');
  assert.equal(cloudflareCostAnomalyPendingWrites(f.db,{...job,historyDate:'2026-11-19'},at).length,0);
  f.sql.exec("UPDATE connection_backfills SET status='completed'");
  await f.enqueue(); assert.deepEqual(f.eligible(),[]);
  f.sql.exec("UPDATE connection_backfills SET status='pending'");
  await f.enqueue(); assert.deepEqual(f.eligible(),['USD']);
  f.receipt([],day,'2026-11-25T05:00:00.000Z',null); assert.deepEqual(f.eligible(),[]);
});

test('Cloudflare eligibility rechecks baseline revisions, account changes, selected scope and exact receipt identity',async()=>{
  using f=fixture();
  f.receipt([charge('USD','8')]); await f.enqueue();
  f.receipt([charge('USD','1')],'2026-11-23','2026-11-25T04:06:09.000Z'); assert.deepEqual(f.eligible(),[]);
  f.receipt([charge('USD','1')],'2026-11-23',at,'b'.repeat(64)); assert.deepEqual(f.eligible(),[]);
  f.receipt([charge('USD','1')],'2026-11-23',at); assert.deepEqual(f.eligible(),['USD']);
  f.sql.exec("UPDATE cost_anomaly_progress SET pending_source_record_key='foreign'"); assert.deepEqual(f.eligible(),[]);
  f.sql.prepare('UPDATE cost_anomaly_progress SET pending_source_record_key=?').run(JSON.stringify([day,'USD',at]));
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='other'"); assert.deepEqual(f.eligible(),[]);
});

test('Cloudflare incident scoring uses the original currency, receipt, payer and same-cycle baseline',async()=>{
  using f=fixture();
  for(let i=15;i<24;i++) f.receipt([charge('USD','1')],'2026-11-'+i,at);
  f.receipt([charge('USD','100.0000000000000001'),charge('EUR','3')]); const marker=f.pending();
  const assessed=await loadCloudflareCostIncidentAssessment(f.db,marker);
  assert.deepEqual([assessed?.account.kind,assessed?.account.observed,assessed?.account.expected,assessed?.account.baseline.usableDays],
    ['spike','100.0000000000000001','1',9]);
  assert.equal(f.queries.length,2);
  f.sql.exec(`INSERT INTO cost_anomaly_thresholds(currency,minimum_absolute_increase,minimum_relative_increase_bps,revision)
    VALUES ('USD','900',5000,'revision'),('EUR','0',0,'other')`);
  assert.equal((await loadCloudflareCostIncidentAssessment(f.db,marker))?.account.kind,'normal');
  for(const wrong of [{currency:'GBP'},{sourceRecordKey:'other'},{billingAccountKey:'other'},{observedThrough:'2026-11-25T05:00:00.000Z'}]) {
    assert.equal(await loadCloudflareCostIncidentAssessment(f.db,{...marker,...wrong}),null);
  }
  f.receipt([charge('USD','3',true)]);
  assert.equal(await loadCloudflareCostIncidentAssessment(f.db,marker),null);
  f.receipt([charge('USD','bad')]); assert.equal(await loadCloudflareCostIncidentAssessment(f.db,marker),null);
});

test('Cloudflare can assess a later comparable receipt for an unscored day',async()=>{
  using f=fixture();
  const marker=f.pending();
  f.receipt([charge('USD','1')]);
  assert.equal(await loadCloudflareCostIncidentAssessment(f.db,marker),null);
  for(let i=17;i<24;i++) f.receipt([charge('USD','1')],'2026-11-'+i,at);
  const adjustment='2026-11-25T05:00:00.000Z',correction='2026-11-25T06:00:00.000Z';
  const assess=(received:string)=>loadCloudflareCostIncidentAssessment(f.db,{...marker,
    sourceRecordKey:JSON.stringify([day,'USD',received]),observedThrough:received});
  f.receipt([charge('USD','10',true)],day,adjustment);
  await f.enqueue(adjustment);
  assert.equal(await assess(adjustment),null);
  f.receipt([charge('USD','10')],day,correction);
  await f.enqueue(correction);
  assert.equal(await assess(adjustment),null);
  assert.deepEqual(f.eligible(),['USD']);
  assert.equal((await assess(correction))?.account.kind,'spike');
});

test('Cloudflare scores each product in its own cycle and does not infer spend from a missing product',async()=>{
  using f=fixture();
  const r2Cycle = '2026-11-12T00:00:00.000Z';
  for(let i=15;i<24;i++) f.receipt([product(workers,'0'),product(r2,'2',r2Cycle)],'2026-11-'+i,at);
  f.receipt([product(workers,'9007199254740993.123456789'),product(r2,'500',r2Cycle,true)]);
  const result = await loadCloudflareCostIncidentAssessment(f.db,f.pending());
  assert.equal(result?.account.kind,'unavailable');
  assert.deepEqual(result?.products.map(item=>[item.id,item.billingPeriodStart,item.assessment.kind,item.assessment.observed]),
    [[workers,anchor,'new_spend','9007199254740993.123456789']]);
  f.receipt([product(workers,null),product(r2,'500',r2Cycle,null)]);
  assert.equal(await loadCloudflareCostIncidentAssessment(f.db,f.pending()),null);
  f.receipt([product(workers,'900'),product(workers,'901'),product(r2,'500',r2Cycle,true)]);
  assert.equal(await loadCloudflareCostIncidentAssessment(f.db,f.pending()),null);
});

test('Cloudflare product incidents acknowledge, coalesce openings, and recover only across explicit consecutive readings',async()=>{
  using f=fixture();
  f.sql.exec(`INSERT INTO admin VALUES(1,'hash','https://admin.example','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','revision','fixture',1);
    UPDATE cost_anomaly_notification_settings SET enabled=1`);
  const r2Cycle = '2026-11-12T00:00:00.000Z';
  for(let i=15;i<24;i++) f.receipt([product(workers,'0'),product(r2,'0',r2Cycle)],'2026-11-'+i,at);
  const run = async (date:string,items:unknown[]) => {
    const receiptAt = new Date(Date.parse(date) + 86_400_000 + 7 * 3_600_000).toISOString();
    f.sql.prepare('UPDATE connection_backfills SET next_date=?,end_date=?').run(date,date);
    f.receipt(items,date,receiptAt);
    await f.enqueue(receiptAt,{...job,historyDate:date});
    const pending = await nextCostAnomalyPending(f.db,new Date(receiptAt));
    assert.ok(pending);
    const report = await loadCloudflareCostIncidentAssessment(f.db,pending);
    if (report) await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:receiptAt,cloudflareProducts:report.products});
    return {pending,report,receiptAt};
  };
  const opening = await run(day,[product(workers,'20'),product(r2,'30',r2Cycle)]);
  const listed = () => loadCostAnomalyIncidentPage(f.db).then(page=>page.items);
  const incidents = await listed();
  assert.deepEqual(incidents.map(i=>[i.metricId,i.scopeKind,i.resourceLabel,i.observed]).sort(),[
    [r2,'service','R2','30'],[workers,'service','Workers','20']
  ]);
  const r2Incident = incidents.find(i=>i.metricId===r2)!;
  assert.equal(await acknowledgeCostAnomaly(f.db,r2Incident.id,opening.receiptAt),true);
  assert.deepEqual(f.sql.prepare('SELECT anomaly_incident_id AS id FROM notification_outbox').all().map(row=>row.id),[r2Incident.id]);
  assert.equal(await applyCostAnomalyAssessment(f.db,opening.pending,opening.report!.account,{assessedAt:opening.receiptAt,
    cloudflareProducts:opening.report!.products}),'stale');
  await run('2026-11-25',[product(workers,'0'),product(r2,'0',r2Cycle)]);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='other'; UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='one'");
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM notification_outbox').get()?.count,0);
  await run('2026-11-26',[product(workers,'0')]);
  assert.equal((await listed()).find(i=>i.metricId===workers)?.healthyDays,1);
  await run('2026-11-27',[product(workers,'0'),product(r2,'0',r2Cycle)]);
  assert.equal((await listed()).find(i=>i.metricId===r2)?.healthyDays,1);
  await run('2026-11-28',[product(workers,'0'),product(r2,'0',r2Cycle)]);
  assert.deepEqual((await listed()).map(i=>[i.metricId,i.resolvedDay]).sort(),[[r2,'2026-11-28'],[workers,'2026-11-27']]);
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM notification_outbox').get()?.count,0);
});

test('Cloudflare keeps product incidents isolated when a connection changes billing accounts',async()=>{
  using f=fixture();
  const oldPayer = 'b'.repeat(64);
  for(let i=15;i<24;i++) f.receipt([product(workers,'0')],'2026-11-'+i,at);
  f.receipt([product(workers,'20')]);
  await f.enqueue();
  const pending = await nextCostAnomalyPending(f.db,new Date(at));
  assert.ok(pending);
  const report = await loadCloudflareCostIncidentAssessment(f.db,pending);
  assert.ok(report?.products.length);
  f.sql.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,billing_account_key,opened_day,
    opened_at,opening_assessment,recovery_threshold,last_anomaly_day,cloudflare_product_label,cloudflare_product_last_day,
    cloudflare_product_context,cloudflare_product_receipt_at)
    VALUES ('prior-product','one',?,'USD',?,'2026-09-01','2026-09-02T08:00:00.000Z',?,'0','2026-09-01',
      'Workers','2026-09-01',json_array('one',0,'2026-09-01T00:00:00.000Z'),'2026-09-02T07:00:00.000Z')`)
    .run(workers,oldPayer,JSON.stringify(report.products[0]!.assessment));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:at,cloudflareProducts:report.products}),'opened');
  assert.deepEqual(f.sql.prepare(`SELECT billing_account_key AS payer FROM cost_anomaly_incidents WHERE metric_id=? AND resolved_at IS NULL
    ORDER BY billing_account_key`).all(workers).map(row=>row.payer),[payer,oldPayer]);
});
