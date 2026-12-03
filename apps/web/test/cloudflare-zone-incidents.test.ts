import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { subtractDecimal } from '../../../packages/pricing/src/decimal.ts';
import { cloudflareAnomalyMetric } from '../src/lib/server/cloudflare-cost-anomaly-tracking.ts';
import { loadCloudflareCostIncidentAssessment } from '../src/lib/server/cloudflare-cost-anomalies.ts';
import { acknowledgeCostAnomaly, applyCostAnomalyAssessment, loadCostAnomalyIncidentPage, nextCostAnomalyPending }
  from '../src/lib/server/cost-anomaly-incidents.ts';

const payer = 'payer';
const zoneIds = ['a','b','c'].map(letter=>letter.repeat(32));
const day = (n:number) => '2026-11-'+String(n).padStart(2,'0');
const received = (n:number) => day(n+1)+'T03:00:00.000Z';
const zoneMetric = 'cloudflare.daily_zone_billed_usage_cost';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  sql.limits.exprDepth = 100;
  function prepare(query:string,args:SQLInputValue[] = []) {
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),first:()=>sql.prepare(query).get(...args) ?? null,
      all:()=>({results:sql.prepare(query).all(...args)}),run:()=>({meta:sql.prepare(query).run(...args)})};
  }
  let beforeBatch:(()=>void)|undefined;
  const db = {prepare,batch(statements:ReturnType<typeof prepare>[]) {
    beforeBatch?.();
    beforeBatch = undefined;
    sql.exec('BEGIN');
    try {
      const results = statements.map(s=>s.run());
      sql.exec('COMMIT');
      return results;
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES ('cf','cloudflare','Cloudflare','connected','2026-01-01',0);
    INSERT INTO admin VALUES (1,'hash','https://admin.example','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','fixture',1);
    UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='cf',enabled=1`);
  function receipt(n:number,amounts:(string|null)[],metric=cloudflareAnomalyMetric,total='100') {
    const zones = amounts.flatMap((amount,i)=>amount === null ? [] : [[zoneIds[i],`label-${n}-${i}`,amount]]).reverse();
    const unattributed = amounts.reduce<string>((rest,amount)=>subtractDecimal(rest,amount ?? '0'),total);
    sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges)
      VALUES ('cf',?,?,?,?,?)`).run(day(n),received(n),payer,JSON.stringify([['USD',metric,total,'2026-11-01T00:00:00.000Z',false]]),
        JSON.stringify([['USD',unattributed,zones]]));
  }
  async function apply(n:number,amounts:(string|null)[],metric=cloudflareAnomalyMetric,total='100') {
    receipt(n,amounts,metric,total);
    sql.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_source_record_key,pending_billing_account_key) SELECT id,?,'USD',?,generation,?,?,?,? FROM connections WHERE id='cf'
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,pending_generation=excluded.pending_generation,
      pending_token=excluded.pending_token,pending_at=excluded.pending_at,pending_source_record_key=excluded.pending_source_record_key,
      pending_billing_account_key=excluded.pending_billing_account_key`)
      .run(cloudflareAnomalyMetric,day(n),'token-'+n,received(n),JSON.stringify([day(n),'USD',received(n)]),payer);
    const pending = await nextCostAnomalyPending(db,new Date(received(n)));
    assert.ok(pending);
    const report = await loadCloudflareCostIncidentAssessment(db,pending);
    assert.ok(report);
    const options = {assessedAt:received(n),cloudflareProducts:report.products,cloudflareZones:report.zones};
    await applyCostAnomalyAssessment(db,pending,report.account,options);
    return () => applyCostAnomalyAssessment(db,pending,report.account,options);
  }
  const notices = () => sql.prepare('SELECT anomaly_incident_id FROM notification_outbox').all().map(r=>r.anomaly_incident_id);
  const items = async () => (await loadCostAnomalyIncidentPage(db)).items.toSorted((a,b)=>(a.resourceId ?? '').localeCompare(b.resourceId ?? ''));
  return {db,sql,receipt,apply,items,notices,beforeNextBatch:(callback:()=>void)=>{beforeBatch=callback;},[Symbol.dispose]:()=>sql.close()};
}

test('zone openings retain identity and evidence, acknowledge independently, and choose one exact-delta representative',async()=>{
  using f = fixture();
  for (let n=5;n<15;n++) f.receipt(n,['0','0','0']);
  const replay = await f.apply(15,['20.000000000000000001','20.000000000000000002','20.000000000000000002']);
  const incidents = await f.items();
  assert.deepEqual(incidents.map(i=>[i.scopeKind,i.metricId,i.resourceId,i.resourceLabel]),
    zoneIds.map((id,i)=>['resource',zoneMetric,id,'label-15-'+i]));
  assert.deepEqual(f.notices(),[incidents[1]!.id]);
  assert.equal(await replay(),'stale');
  assert.equal(await acknowledgeCostAnomaly(f.db,incidents[1]!.id,received(15)),true);
  assert.deepEqual((await f.items()).map(i=>i.acknowledgedAt),[null,received(15),null]);
  assert.throws(()=>f.sql.prepare('UPDATE cost_anomaly_incidents SET cloudflare_zone_label=? WHERE id=?')
    .run('new',incidents[1]!.id),/immutable/);
  assert.throws(()=>f.sql.prepare('UPDATE cost_anomaly_incidents SET cloudflare_zone_receipt_at=? WHERE id=?')
    .run(received(16),incidents[1]!.id),/immutable/);

  await f.apply(16,['0','0','0']);
  await f.apply(17,[null,'0',null]);
  assert.deepEqual((await f.items()).map(i=>i.resolvedDay),[null,day(17),null]);
  assert.equal(f.notices().length,0);
  await f.apply(18,['0','0','0']);
  f.sql.exec('UPDATE connections SET generation=generation+1');
  await f.apply(19,['0','0','0']);
  assert.deepEqual((await f.items()).map(i=>i.healthyDays),[1,2,1]);
  await f.apply(20,['0','0','0']);
  assert.deepEqual((await f.items()).map(i=>[i.resolvedDay,i.resourceLabel]),[
    [day(20),'label-15-0'],[day(17),'label-15-1'],[day(20),'label-15-2']]);
});

test('withdrawn candidate or baseline zone evidence and later peer conflicts leave independent account and product openings intact',async()=>{
  const product = 'cloudflare.daily_workers_billed_usage_cost';
  for (const race of ['candidate','baseline','peer'] as const) {
    using f = fixture();
    for (let n=5;n<15;n++) f.receipt(n,['0'],product,'10');
    f.beforeNextBatch(()=>{
      if (race === 'peer') {
        f.sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
          VALUES ('peer','cloudflare','Peer','connected','2026-01-01',0)`);
        f.sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges)
          SELECT 'peer',charge_date,?,billing_account_key,charges,? FROM cloudflare_daily_billing_receipts
          WHERE connection_id='cf' AND charge_date=?`).run(received(15),JSON.stringify([['USD','0',[[zoneIds[0],'peer','10']]]]),day(12));
      } else {
        f.sql.prepare("UPDATE cloudflare_daily_billing_receipts SET zone_charges=NULL WHERE connection_id='cf' AND charge_date=?")
          .run(day(race === 'candidate' ? 15 : 12));
      }
    });
    const replay = await f.apply(15,['20'],product);
    const incidents = await f.items();
    assert.deepEqual(incidents.map(i=>i.scopeKind),['account','service'],race);
    assert.deepEqual(f.notices(),[incidents[0]!.id],race);
    assert.equal(await replay(),'stale');
  }
});

test('a withdrawn proof blocks the second recovery day and deselection cancels a pending zone notice',async()=>{
  using f = fixture();
  for (let n=5;n<15;n++) f.receipt(n,['0']);
  await f.apply(15,['20']);
  await f.apply(16,['0']);
  const [opened] = await f.items();
  assert.deepEqual(f.notices(),[opened!.id]);
  f.beforeNextBatch(()=>{
    f.sql.prepare("UPDATE cloudflare_daily_billing_receipts SET zone_charges=NULL WHERE charge_date=?").run(day(16));
  });
  await f.apply(17,['0']);
  const [after] = await f.items();
  assert.deepEqual([after!.healthyDays,after!.resolvedDay],[1,null]);
  assert.deepEqual(f.notices(),[opened!.id]);
  f.sql.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id=NULL");
  assert.equal(f.notices().length,0);
});

test('a withdrawn, conflicting or revised first recovery receipt cannot complete a two-day zone recovery',async()=>{
  for (const change of ['withdrawn','conflict','revised'] as const) {
    using f = fixture();
    for (let n=5;n<15;n++) f.receipt(n,['0']);
    await f.apply(15,['20']);
    await f.apply(16,['0']);
    const [first] = await f.items();
    assert.equal(first!.healthyDays,1);
    if (change === 'withdrawn') {
      f.sql.prepare('UPDATE cloudflare_daily_billing_receipts SET zone_charges=NULL WHERE charge_date=?').run(day(16));
    } else if (change === 'conflict') {
      f.sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
        VALUES ('peer','cloudflare','Peer','connected','2026-01-01',0)`);
      f.sql.prepare(`INSERT INTO cloudflare_daily_billing_receipts(connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges)
        SELECT 'peer',charge_date,observed_at,billing_account_key,charges,? FROM cloudflare_daily_billing_receipts WHERE charge_date=?`)
        .run(JSON.stringify([['USD','80',[[zoneIds[0],'renamed','20']]]]),day(16));
    } else {
      f.sql.prepare('UPDATE cloudflare_daily_billing_receipts SET observed_at=?,zone_charges=? WHERE charge_date=?')
        .run(day(17)+'T04:00:00.000Z',JSON.stringify([['USD','80',[[zoneIds[0],'renamed','20']]]]),day(16));
    }
    await f.apply(17,['0']);
    const [second] = await f.items();
    assert.deepEqual([second!.healthyDays,second!.resolvedDay],[1,null],change);
    await f.apply(18,['0']);
    assert.equal((await f.items())[0]!.resolvedDay,day(18));
  }
});

test('a withdrawn baseline used by only one zone preserves the other opening, notice and recovery',async()=>{
  using f = fixture();
  f.receipt(5,['0',null]);
  for (let n=6;n<15;n++) f.receipt(n,['0','0']);
  const withdraw = (n:number) => f.sql.prepare("UPDATE cloudflare_daily_billing_receipts SET zone_charges=NULL WHERE charge_date=?").run(day(n));
  f.beforeNextBatch(()=>withdraw(5));
  await f.apply(15,['60','20']);
  const first = await f.items();
  assert.deepEqual(first.map(i=>i.resourceId),[zoneIds[1]]);
  assert.deepEqual(f.notices(),[first[0]!.id]);

  await f.apply(16,['60','0']);
  const both = await f.items();
  assert.deepEqual(both.map(i=>[i.resourceId,i.healthyDays]),[[zoneIds[0],0],[zoneIds[1],1]]);
  await f.apply(17,['0',null]);
  await f.apply(18,['60','0']);
  f.beforeNextBatch(()=>withdraw(17));
  await f.apply(19,['0','0']);
  assert.deepEqual((await f.items()).map(i=>[i.resourceId,i.healthyDays,i.resolvedDay]),[[zoneIds[0],0,null],[zoneIds[1],2,day(19)]]);
});
