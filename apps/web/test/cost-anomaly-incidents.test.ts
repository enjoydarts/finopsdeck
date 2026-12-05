import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { costRecordWrites } from '../src/lib/server/cost-records.ts';
import { loadOpenRouterCostIncidentAssessment } from '../src/lib/server/openrouter-cost-anomalies.ts';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { vercelBilledMetric, vercelChargeDocs } from '../src/lib/server/vercel-billing-coverage.ts';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../packages/providers/github/billing.ts';
import { accountKey, mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { evaluateDailyCostAnomaly, subtractDecimal } from '../../../packages/pricing/src/index.ts';
import {
  acknowledgeCostAnomaly, activeCostAnomaly, applyCostAnomalyAssessment, costAnomalyPendingWrite,
  loadCostAnomalyIncidentPage, nextCostAnomalyPending, ociCostAnomalyPendingWrite, discardCostAnomalyPending,
  discardOciCostAnomalyPending, ociEmptyCostAnomalyWrite,
  readIncidentCursor
} from '../src/lib/server/cost-anomaly-incidents.ts';

const dayMs = 86_400_000;
const connectionId = 'anthropic-one';
const start = '2026-11-29';
const stamp = (date: string, hour = 12) => new Date(Date.parse(date) + dayMs + hour * 3_600_000).toISOString();
const dateAfter = (date: string, days: number) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
const loadCostAnomalyIncidents = async (...args: Parameters<typeof loadCostAnomalyIncidentPage>) =>
  (await loadCostAnomalyIncidentPage(...args)).items;

function assessment(date: string, observed: string | null, baseline = '10', relativeBps = 5000) {
  return evaluateDailyCostAnomaly({
    date, currency: 'USD', minimumAbsoluteIncrease: '1', minimumRelativeIncreaseBps: relativeBps,
    samples: [{ date, amount: observed }, ...Array.from({ length: 7 }, (_, index) =>
      ({ date: dateAfter(date, -3 - index), amount: baseline }))]
  });
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  sqlite.limits.exprDepth = 100;
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sqlite.prepare(query);
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      first: async () => statement.get(...args) ?? null,
      all: async () => ({ results: statement.all(...args) }),
      run: () => ({ meta: statement.run(...args) })
    };
  }
  let beforeBatch: (() => void) | undefined;
  const db = {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      const callback = beforeBatch;
      beforeBatch = undefined;
      callback?.();
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
    }
  } as unknown as D1Database;
  const connect = (id: string) => sqlite.prepare(`INSERT INTO connections
    (id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES (?,'anthropic','Synthetic Anthropic','connected','2026-11-01',0,'lease')`).run(id);
  connect(connectionId);

  function markerWrite(date: string, options: { generation?: number; leaseToken?: string; hour?: number; historyDate?: string } = {}) {
    return costAnomalyPendingWrite(db, {
      connectionId, generation: options.generation ?? 0, leaseToken: options.leaseToken ?? 'lease',
      observedAt: stamp(date, options.hour), historyDate: options.historyDate
    }, date);
  }
  async function mark(date: string, options?: Parameters<typeof markerWrite>[1]) {
    await db.batch([markerWrite(date, options)]);
    return nextCostAnomalyPending(db, new Date(stamp(date)));
  }
  async function record(date: string, observed: string | null, baseline?: string) {
    const pending = await mark(date);
    assert.ok(pending, 'Expected work for ' + date);
    return applyCostAnomalyAssessment(db, pending, assessment(date, observed, baseline), { assessedAt: stamp(date) });
  }
  return {
    sqlite, db, connect, mark, markerWrite, record,
    beforeNextBatch: (callback: () => void) => { beforeBatch = callback; },
    [Symbol.dispose]: () => sqlite.close()
  };
}

test('a settings change during a pending assessment defers it and preserves the applied thresholds after opening', async () => {
  using f = fixture();
  const pending = await f.mark(start);
  assert.ok(pending);
  const existingAssessment = assessment(start,'20');
  f.beforeNextBatch(() => {
    f.sqlite.prepare(`INSERT INTO cost_anomaly_thresholds
      (currency,minimum_absolute_increase,minimum_relative_increase_bps,revision) VALUES ('USD','1',7500,'fixture')`).run();
  });
  const options = {assessedAt: stamp(start)};
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,existingAssessment,options),'stale');
  assert.equal(await activeCostAnomaly(f.db,connectionId),null);
  assert.equal((await nextCostAnomalyPending(f.db,new Date(options.assessedAt)))?.token,pending.token);

  const currentAssessment = assessment(start,'20','10',7500);
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,currentAssessment,options),'opened');
  f.sqlite.exec("DELETE FROM cost_anomaly_thresholds WHERE currency='USD'");
  const opened = await activeCostAnomaly(f.db,connectionId);
  assert.equal(opened?.minimumAbsoluteIncrease,'1');
  assert.equal(opened?.minimumRelativeIncreaseBps,7500);
});

test('concurrent consumers persist one immutable incident and reject replay of the assessed day', async () => {
  using f = fixture();
  const pending = await f.mark(start);
  assert.ok(pending);
  const reading = assessment(start, '17.12345678901234567890');
  const options = { assessedAt: stamp(start) };
  const results = await Promise.all([
    applyCostAnomalyAssessment(f.db, pending, reading, options),
    applyCostAnomalyAssessment(f.db, pending, reading, options)
  ]);
  assert.deepEqual(results.toSorted(), ['opened', 'stale']);
  const incident = await activeCostAnomaly(f.db, connectionId);
  assert.ok(incident);
  assert.equal(incident.recoveryThreshold, '10');
  assert.equal(incident.openedDay, start);
  assert.equal(incident.lastAnomalyDay, start);
  const stored = f.sqlite.prepare('SELECT opening_assessment FROM cost_anomaly_incidents WHERE id=?').get(incident.id)!;
  assert.deepEqual(JSON.parse(String(stored.opening_assessment)), reading);
  assert.equal(incident.observed, '17.1234567890123456789');
  assert.throws(() => f.sqlite.prepare("UPDATE cost_anomaly_incidents SET recovery_threshold='20' WHERE id=?")
    .run(incident.id), /immutable/);
  assert.equal(await f.mark(start), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, reading, options), 'stale');
  assert.equal(await f.mark(dateAfter(start, -1)), null);
});

const openRouter = 'synthetic-openrouter';
const openRouterMetric = 'openrouter.daily_inference_cost';
const openRouterSource = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint';
const exactOpenRouterAmount = '17.1234567890123456789';

function openRouterFixture() {
  const f = fixture();
  f.connect(openRouter);
  f.sqlite.prepare("UPDATE connections SET provider_id='openrouter' WHERE id=?").run(openRouter);
  function receipt(date:string,amount:string,observedAt = stamp(date)) {
    const utcStart = date + 'T00:00:00.000Z';
    const utcEnd = dateAfter(date,1) + 'T00:00:00.000Z';
    const key = JSON.stringify([openRouterMetric,'account','USD',utcStart,utcEnd]);
    f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET reported_cost=excluded.reported_cost,observed_at=excluded.observed_at`)
      .run(openRouter,key,openRouterSource,utcStart,utcEnd,amount,openRouterMetric,observedAt);
    f.sqlite.prepare(`INSERT OR REPLACE INTO openrouter_activity_receipts(connection_id,charge_date,observed_at,credit_amount)
      VALUES (?,?,?,?)`).run(openRouter,date,observedAt,amount);
    return key;
  }
  const select = () => f.sqlite.prepare(`UPDATE cost_anomaly_notification_settings SET openrouter_connection_id=?
    WHERE id=1`).run(openRouter);
  function marker(date:string,amount:string) {
    const key = receipt(date,amount);
    f.sqlite.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
      pending_token,pending_at,pending_source_record_key,pending_reported_cost) VALUES (?,?,'USD',?,0,'token',?,?,?)
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
        pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
        pending_source_record_key=excluded.pending_source_record_key,pending_reported_cost=excluded.pending_reported_cost`)
      .run(openRouter,openRouterMetric,date,stamp(date),key,amount);
    return key;
  }
  return {...f,receipt,select,marker};
}

test('Cron recognizes the selected OpenRouter connection and retains the exact candidate identity',async () => {
  using f = openRouterFixture();
  const key = f.marker(start,exactOpenRouterAmount);
  const next = () => nextCostAnomalyPending(f.db,new Date(stamp(start)));
  assert.equal(await next(),null);
  f.select();
  assert.deepEqual({...await next()},{
    connectionId:openRouter,generation:0,date:start,token:'token',observedThrough:stamp(start),provider:'openrouter',
    currency:'USD',metricId:openRouterMetric,sourceRecordKey:key,billingAccountKey:null,reportedCost:exactOpenRouterAmount
  });
  f.sqlite.prepare("UPDATE openrouter_activity_receipts SET credit_amount=NULL WHERE connection_id=?").run(openRouter);
  assert.equal(await next(),null);
  assert.equal(f.sqlite.prepare('SELECT pending_day FROM cost_anomaly_progress WHERE connection_id=?').get(openRouter)?.pending_day,null);
});

test('the OpenRouter incident write rejects a changed baseline and consumes the confirmed day once',async () => {
  using f = openRouterFixture();
  f.select();
  const baseline = dateAfter(start,-7);
  for (let days = -7; days < 0; days++) f.receipt(dateAfter(start,days),'10');
  f.marker(start,exactOpenRouterAmount);
  const pending = await nextCostAnomalyPending(f.db,new Date(stamp(start)));
  assert.ok(pending);
  const original = await loadOpenRouterCostIncidentAssessment(f.db,pending);
  assert.ok(original);
  assert.equal(original.account.kind,'spike');
  assert.equal(original.account.observed,exactOpenRouterAmount);
  const apply = (report:typeof original) =>
    applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:stamp(start),openRouterEvidence:report});
  f.beforeNextBatch(()=>f.receipt(baseline,'20'));
  assert.equal(await apply(original),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  const revised = await loadOpenRouterCostIncidentAssessment(f.db,pending);
  assert.ok(revised);
  assert.equal(await apply(revised),'opened');
  assert.equal(await apply(revised),'stale');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(stamp(start))),null);
  const [incident] = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual([incident?.provider,incident?.observed,incident?.delta],
    ['openrouter',exactOpenRouterAmount,'7.1234567890123456789']);
});

test('a corrected or withdrawn first healthy OpenRouter day cannot resolve an incident on the next day',async () => {
  for (const revisedAmount of ['30',null]) {
    using f = openRouterFixture();
    f.select();
    for (let days = -7; days < 0; days++) f.receipt(dateAfter(start,days),'10');
    async function score(date:string,amount:string) {
      f.marker(date,amount);
      const pending = await nextCostAnomalyPending(f.db,new Date(stamp(date)));
      assert.ok(pending);
      const current = await loadOpenRouterCostIncidentAssessment(f.db,pending);
      assert.ok(current);
      return applyCostAnomalyAssessment(f.db,pending,current.account,{assessedAt:stamp(date),openRouterEvidence:current});
    }
    assert.equal(await score(start,exactOpenRouterAmount),'opened');
    const firstHealthy = dateAfter(start,1);
    const secondHealthy = dateAfter(start,2);
    assert.equal(await score(firstHealthy,'0'),'assessed');
    const revisionAt = stamp(secondHealthy,10);
    if (revisedAmount === null) {
      f.sqlite.prepare("UPDATE openrouter_activity_receipts SET credit_amount=NULL,observed_at=? WHERE connection_id=? AND charge_date=?")
        .run(revisionAt,openRouter,firstHealthy);
    } else {
      f.receipt(firstHealthy,revisedAmount,revisionAt);
    }
    assert.equal(await score(secondHealthy,'0'),'assessed');
    assert.equal((await loadCostAnomalyIncidents(f.db))[0]?.resolvedDay,null);
    assert.equal(await score(dateAfter(start,3),'0'),'resolved');
  }
});

function openRouterGroupsFixture() {
  const f = openRouterFixture();
  f.select();
  f.sqlite.exec(`INSERT INTO admin VALUES (1,'hash','https://admin.example','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','fixture',1),('discord','rev','fixture',0);
    UPDATE cost_anomaly_notification_settings SET enabled=1,openrouter_group_connection_id=openrouter_connection_id`);
  const split = (date:string,provider:string,model:string,total:string) => {
    const details = [[['Provider A',provider],['Other provider',subtractDecimal(total,provider)]],
      [['org/model',model],['Other model',subtractDecimal(total,model)]]];
    f.sqlite.prepare('UPDATE openrouter_activity_receipts SET breakdowns=? WHERE connection_id=? AND charge_date=?')
      .run(JSON.stringify(details),openRouter,date);
  };
  for (let n=-10;n<0;n++) {
    const date = dateAfter(start,n);
    f.receipt(date,'100');
    split(date,'0','0','100');
  }
  async function score(n:number,provider:string,model:string,total='100') {
    const date = dateAfter(start,n);
    f.marker(date,total);
    f.sqlite.prepare(`UPDATE cost_anomaly_progress SET pending_generation=(SELECT generation FROM connections WHERE id=?)
      WHERE connection_id=?`).run(openRouter,openRouter);
    split(date,provider,model,total);
    const pending = await nextCostAnomalyPending(f.db,new Date(stamp(date)));
    assert.ok(pending);
    const report = await loadOpenRouterCostIncidentAssessment(f.db,pending);
    assert.ok(report);
    const apply = () => applyCostAnomalyAssessment(f.db,pending,report.account,{assessedAt:stamp(date),openRouterEvidence:report});
    return {result:await apply(),replay:apply};
  }
  const items = async () => (await loadCostAnomalyIncidents(f.db)).toSorted((a,b)=>a.scopeKind.localeCompare(b.scopeKind));
  const notices = () => f.sqlite.prepare('SELECT anomaly_incident_id AS id FROM notification_outbox').all().map(row=>row.id);
  return {...f,split,score,items,notices};
}

test('OpenRouter group openings preserve exact deltas and independently recover from explicit consecutive zero receipts',async()=>{
  using f = openRouterGroupsFixture();
  const {result,replay} = await f.score(0,'20.000000000000000001','20.000000000000000002');
  assert.equal(result,'assessed');
  assert.equal(await replay(),'stale');
  const items = await f.items();
  assert.deepEqual(items.map(i=>[i.scopeKind,i.metricId,i.resourceId,i.resourceLabel]),[
    ['resource',openRouterMetric,'model/org%2Fmodel','org/model'],['service',openRouterMetric,'provider/Provider%20A','Provider A']]);
  assert.deepEqual(f.notices(),[items[0]!.id]);
  assert.equal(await acknowledgeCostAnomaly(f.db,items[0]!.id,stamp(start)),true);
  assert.deepEqual((await f.items()).map(i=>i.acknowledgedAt),[stamp(start),null]);
  await f.score(1,'21','20');
  assert.equal((await f.items()).length,2);
  await f.score(2,'0','0');
  // An older snapshot cannot attest to the preceding healthy day.
  const previous = dateAfter(start,2);
  f.receipt(previous,'100',stamp(previous,11));
  f.split(previous,'0','0','100');
  await f.score(3,'0','20');
  assert.deepEqual((await f.items()).map(i=>[i.healthyDays,i.resolvedDay]),[[0,null],[1,null]]);
  f.sqlite.prepare('UPDATE connections SET generation=generation+1 WHERE id=?').run(openRouter);
  await f.score(4,'0','0');
  assert.deepEqual((await f.items()).map(i=>[i.healthyDays,i.resolvedDay]),[[1,null],[1,null]]);
  await f.score(5,'0','0');
  assert.deepEqual((await f.items()).map(i=>[i.healthyDays,i.resolvedDay]),[[2,dateAfter(start,5)],[2,dateAfter(start,5)]]);
  assert.deepEqual(f.notices(),[]);
});

test('OpenRouter recovery counts a confirmed healthy day after refresh and rejects an upward correction',async()=>{
  for (const hour of [12,13]) {
    using f = openRouterGroupsFixture();
    await f.score(0,'20','30');
    await f.score(1,'0','0');
    const previous = dateAfter(start,1);
    f.receipt(previous,'100',stamp(previous,hour));
    f.split(previous,'10','0','100');
    await f.score(2,'0','0');
    assert.deepEqual((await f.items()).map(i=>[i.scopeKind,i.healthyDays,i.resolvedDay]),[
      ['resource',2,dateAfter(start,2)],['service',1,null]],'receipt hour '+hour);
    await f.score(3,'0','0');
    assert.equal((await f.items())[1]!.resolvedDay,dateAfter(start,3));
  }
});

test('active OpenRouter groups recover from comparable days after older breakdowns become unavailable',async()=>{
  using f = openRouterGroupsFixture();
  await f.score(0,'20','0');
  f.sqlite.prepare('UPDATE openrouter_activity_receipts SET breakdowns=NULL WHERE connection_id=? AND charge_date=?')
    .run(openRouter,dateAfter(start,-4));
  await f.score(1,'0','30');
  assert.deepEqual((await f.items()).map(i=>[i.scopeKind,i.healthyDays]),[['service',1]]);
  await f.score(2,'0','30');
  assert.deepEqual((await f.items()).map(i=>[i.scopeKind,i.resolvedDay]),[['service',dateAfter(start,2)]]);
});

test('OpenRouter split revisions and opt-out during commit retain a simultaneous account opening',async()=>{
  for (const race of ['baseline','candidate','opt-out','stale','none']) {
    using f = openRouterGroupsFixture();
    f.beforeNextBatch(()=>{
      if (race==='opt-out') f.sqlite.exec('UPDATE cost_anomaly_notification_settings SET openrouter_group_connection_id=NULL');
      if (race==='stale') f.sqlite.exec("UPDATE cost_anomaly_progress SET pending_token='new'");
      if (race==='baseline' || race==='candidate') {
        f.sqlite.prepare('UPDATE openrouter_activity_receipts SET breakdowns=NULL WHERE charge_date=?')
          .run(race==='candidate' ? start : dateAfter(start,-7));
      }
    });
    const {result} = await f.score(0,'130','140','200');
    const items = await f.items();
    assert.equal(result,race==='stale' ? 'stale' : 'opened',race);
    assert.deepEqual(items.map(i=>i.scopeKind),race==='stale' ? [] : race==='none' ? ['account','resource','service'] : ['account'],race);
    assert.deepEqual(f.notices(),items.filter(i=>i.scopeKind==='account').map(i=>i.id),race);
  }
});

test('an older settings writer switching the OpenRouter source cannot transfer or restore group consent',async()=>{
  using f = openRouterGroupsFixture();
  f.sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('other','openrouter','Other','connected','2026-01-01',0)`);
  // The previous worker only writes the account selection.
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET openrouter_connection_id='other' WHERE id=1");
  f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET openrouter_connection_id=? WHERE id=1').run(openRouter);
  await f.score(0,'20','30');
  assert.deepEqual(await f.items(),[]);
  assert.deepEqual(f.notices(),[]);
});

test('OpenRouter group opt-out and source deselection cancel pending group deliveries with an active lease',async()=>{
  for (const setting of ['openrouter_group_connection_id=NULL','openrouter_connection_id=NULL']) {
    using f = openRouterGroupsFixture();
    await f.score(0,'20','30');
    assert.equal(f.notices().length,1);
    f.sqlite.exec("UPDATE notification_outbox SET lease_token='worker'");
    await f.score(1,'90','100','200');
    const incidents = await f.items();
    const account = incidents.find(i=>i.scopeKind==='account');
    assert.ok(account);
    assert.equal(f.notices().length,2);
    f.sqlite.exec('UPDATE cost_anomaly_notification_settings SET '+setting);
    assert.deepEqual(f.notices(),setting==='openrouter_group_connection_id=NULL' ? [account.id] : []);
    assert.deepEqual(await f.items(),incidents);
  }
});

const moonshotMetric = 'moonshot.daily_billed_fee';
const moonshotPayer = 'e'.repeat(64);
const moonshotAt = (date:string) => moonshotReportingDay(date).readyAt;

function moonshotFixture() {
  const f = fixture();
  for (const id of ['ks-first','ks-second']) {
    f.connect(id);
    f.sqlite.prepare("UPDATE connections SET provider_id='moonshot' WHERE id=?").run(id);
  }
  const select = (id:string) => f.sqlite.prepare(`UPDATE cost_anomaly_notification_settings SET moonshot_connection_id=?
    WHERE id=1`).run(id);
  function receipt(id:string,date:string,amount:string|null,observedAt = moonshotAt(date)) {
    const {periodStart,periodEnd} = moonshotReportingDay(date);
    const key = JSON.stringify([moonshotMetric,moonshotPayer,date]);
    f.sqlite.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,
      metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api','https://platform.kimi.com/docs/admin-api/billing-daily-bills',
      ?,'CNY',?,?,?,?,?,'daily','account',?,?)`)
      .run(id,key,amount===null ? 'moonshot/empty_daily_bill' : 'moonshot/1',moonshotPayer,periodStart,periodEnd,date,amount,
        moonshotMetric,amount===null ? 'unknown' : 'complete',observedAt);
    return key;
  }
  function marker(id:string,date:string,amount:string) {
    const key = receipt(id,date,amount);
    f.sqlite.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
      pending_token,pending_at,pending_source_record_key,pending_reported_cost,pending_billing_account_key)
      VALUES (?,?,'CNY',?,0,?,?,?,?,?)
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
        pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
        pending_source_record_key=excluded.pending_source_record_key,pending_reported_cost=excluded.pending_reported_cost,
        pending_billing_account_key=excluded.pending_billing_account_key`)
      .run(id,moonshotMetric,date,`token-${id}-${date}`,moonshotAt(date),key,amount,moonshotPayer);
    return key;
  }
  return {...f,select,receipt,marker};
}

test('Moonshot Cron admits the newly published Shanghai date even when it equals the current UTC date',async () => {
  using f = moonshotFixture();
  const amount = '15.00001';
  const key = f.marker('ks-first',start,amount);
  const at = moonshotAt(start);
  assert.equal(at,start+'T23:00:00.000Z');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(at)),null);
  f.select('ks-first');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(Date.parse(at)-1)),null);
  assert.deepEqual({...await nextCostAnomalyPending(f.db,new Date(at))},{
    connectionId:'ks-first',generation:0,date:start,token:`token-ks-first-${start}`,observedThrough:at,provider:'moonshot',
    currency:'CNY',metricId:moonshotMetric,sourceRecordKey:key,billingAccountKey:moonshotPayer,reportedCost:amount
  });
});

test('Moonshot shares the payer watermark and active incident across selected keys',async () => {
  using f = moonshotFixture();
  const {loadMoonshotCostIncidentAssessment} = await import('../src/lib/server/moonshot-cost-anomalies.ts');
  for (const id of ['ks-first','ks-second']) {
    for (let days=-7; days<0; days++) f.receipt(id,dateAfter(start,days),'10');
  }
  async function score(id:string,date:string,amount:string) {
    const at = moonshotAt(date);
    const now = new Date(at);
    f.marker(id,date,amount);
    const pending = await nextCostAnomalyPending(f.db,now);
    assert.ok(pending);
    const evidence = await loadMoonshotCostIncidentAssessment(f.db,pending,now);
    assert.ok(evidence);
    return applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:at,moonshotEvidence:evidence});
  }
  f.select('ks-first');
  assert.equal(await score('ks-first',start,'25.00001'),'opened');
  const [opened] = await loadCostAnomalyIncidents(f.db);
  assert.ok(opened);
  assert.deepEqual([opened.provider,opened.connectionId,opened.delta],['moonshot','ks-first','15.00001']);
  assert.deepEqual({...f.sqlite.prepare('SELECT last_assessed_day FROM moonshot_cost_anomaly_assessed_days WHERE billing_account_key=? AND currency=?')
    .get(moonshotPayer,'CNY')},{last_assessed_day:start});

  f.select('ks-second');
  f.marker('ks-second',start,'25.00001');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(moonshotAt(start))),null);
  assert.equal(await score('ks-second',dateAfter(start,1),'0'),'assessed');
  assert.equal(await score('ks-second',dateAfter(start,2),'0'),'resolved');
  const [resolved] = await loadCostAnomalyIncidents(f.db);
  assert.equal(resolved?.id,opened.id);
  assert.equal(resolved?.resolvedDay,dateAfter(start,2));
});

test('Moonshot rechecks a competing organization bill before committing an incident',async () => {
  using f = moonshotFixture();
  const {loadMoonshotCostIncidentAssessment} = await import('../src/lib/server/moonshot-cost-anomalies.ts');
  f.select('ks-first');
  for (let days=-7;days<0;days++) f.receipt('ks-first',dateAfter(start,days),'10');
  f.marker('ks-first',start,'28.00001');
  const at = moonshotAt(start);
  const now = new Date(at);
  const pending = await nextCostAnomalyPending(f.db,now);
  assert.ok(pending);
  const evidence = await loadMoonshotCostIncidentAssessment(f.db,pending,now);
  assert.ok(evidence);
  f.beforeNextBatch(()=>f.receipt('ks-second',start,null,at));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:at,moonshotEvidence:evidence}),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM moonshot_cost_anomaly_assessed_days').get()?.count,0);
  assert.equal(await loadMoonshotCostIncidentAssessment(f.db,pending,now),null);
});

test('Moonshot rejects an in-flight incident when a current-generation wallet proves another payer',async () => {
  using f = moonshotFixture();
  const {loadMoonshotCostIncidentAssessment} = await import('../src/lib/server/moonshot-cost-anomalies.ts');
  f.select('ks-first');
  for (let days=-7;days<0;days++) f.receipt('ks-first',dateAfter(start,days),'10');
  f.marker('ks-first',start,'28.00001');
  const now = new Date(Date.parse(moonshotAt(start))+60_000);
  const pending = await nextCostAnomalyPending(f.db,now);
  assert.ok(pending);
  const evidence = await loadMoonshotCostIncidentAssessment(f.db,pending,now);
  assert.ok(evidence);
  f.beforeNextBatch(() => f.sqlite.prepare(`INSERT INTO moonshot_wallet_receipts
    (connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day) VALUES ('ks-first',0,?,'CNY',?,?)`)
    .run('f'.repeat(64),now.toISOString(),start));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:now.toISOString(),moonshotEvidence:evidence}),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
});

const githubMetric = 'github.daily_metered_cost';
const githubUser = 'user/123';
const githubPayer = await accountKey('github',githubUser);
const githubOrg = 'organization-id/123';
const githubOrgPayer = await accountKey('github','123');
const githubAt = (date:string) => stamp(date,0);

function githubIncidentFixture(organization = false) {
  const f = fixture();
  const account = organization ? githubOrg : githubUser;
  const payer = organization ? githubOrgPayer : githubPayer;
  const source = organization ? githubOrganizationSummaryUrl : githubPersonalSummaryUrl;
  const absence = organization ? 'github/organization-absence' : 'github/personal-absence';
  for (const id of ['gh-first','gh-second']) {
    f.connect(id);
    f.sqlite.prepare("UPDATE connections SET provider_id='github' WHERE id=?").run(id);
  }
  const select = (id:string) => f.sqlite.prepare(`UPDATE cost_anomaly_notification_settings SET github_connection_id=?
    WHERE id=1`).run(id);
  function receipt(id:string,date:string,amount:string|null,observedAt = githubAt(date),resource = account) {
    const begins = date+'T00:00:00.000Z', ends = githubAt(date);
    const key = JSON.stringify(amount === null ? [absence,payer,begins] : [githubMetric,resource,'USD',begins,ends]);
    f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,
      resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,?,?,?,'daily','account',?,?)
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET reported_cost=excluded.reported_cost,
        observed_at=excluded.observed_at`)
      .run(id,key,amount===null ? absence : 'github/1',source,payer,
        begins,ends,amount,amount===null ? resource : null,githubMetric,amount===null ? 'unknown' : 'complete',observedAt);
    return key;
  }
  function marker(id:string,date:string,amount:string) {
    const key = receipt(id,date,amount);
    f.sqlite.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
      pending_token,pending_at,pending_source_record_key,pending_reported_cost,pending_billing_account_key)
      VALUES (?,?,'USD',?,0,?,?,?,?,?)
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
        pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
        pending_source_record_key=excluded.pending_source_record_key,pending_reported_cost=excluded.pending_reported_cost,
        pending_billing_account_key=excluded.pending_billing_account_key`)
      .run(id,githubMetric,date,`token-${id}-${date}`,githubAt(date),key,amount,payer);
  }
  return {...f,select,receipt,marker};
}

test('GitHub Cron selects the opted-in personal previous UTC day and skips a consumed payer day',async () => {
  using f = githubIncidentFixture();
  f.marker('gh-first',start,'30');
  const at = githubAt(start);
  assert.equal(await nextCostAnomalyPending(f.db,new Date(at)),null);
  f.select('gh-first');
  f.marker('gh-first',start,'30');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(Date.parse(at)-1)),null);
  assert.equal((await nextCostAnomalyPending(f.db,new Date(at)))?.provider,'github');
  f.sqlite.prepare(`INSERT INTO github_personal_cost_anomaly_assessed_days(billing_account_key,last_assessed_day)
    VALUES (?,?)`).run(githubPayer,start);
  assert.equal(await nextCostAnomalyPending(f.db,new Date(at)),null);
});

test('GitHub rechecks late peer evidence even when it committed after the assessment clock',async () => {
  using f = githubIncidentFixture();
  const {loadGitHubPersonalCostIncidentAssessment} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  f.select('gh-first');
  for (let days=-7;days<0;days++) f.receipt('gh-first',dateAfter(start,days),'10');
  f.marker('gh-first',start,'42.00001');
  const now = new Date(Date.parse(githubAt(start)) + 60_000);
  const pending = await nextCostAnomalyPending(f.db,now);
  assert.ok(pending);
  const evidence = await loadGitHubPersonalCostIncidentAssessment(f.db,pending,now);
  assert.ok(evidence);
  assert.equal(evidence.account.observed,'42.00001');
  const late = new Date(now.getTime()+1).toISOString();
  f.beforeNextBatch(()=>f.receipt('gh-second',start,null,late));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:now.toISOString(),githubEvidence:evidence}),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM github_personal_cost_anomaly_assessed_days').get()?.count,0);
});

test('GitHub App organization incident rejects a newer same-value sibling receipt at commit',async () => {
  using f = githubIncidentFixture(true);
  const {loadGitHubOrganizationCostIncidentAssessment} = await import('../src/lib/server/github-organization-cost-anomaly-tracking.ts');
  f.select('gh-first');
  for (let offset=-7;offset<0;offset++) {
    const date = dateAfter(start,offset);
    f.receipt('gh-first',date,'10',githubAt(date),'organization/legacy');
  }
  f.marker('gh-first',start,'42.000000000000000003');
  const now = new Date(Date.parse(githubAt(start)) + 60_000);
  const pending = await nextCostAnomalyPending(f.db,now);
  assert.ok(pending);
  assert.equal(pending.billingAccountKey,githubOrgPayer);
  assert.notEqual(pending.billingAccountKey,githubPayer);
  const evidence = await loadGitHubOrganizationCostIncidentAssessment(f.db,pending,now);
  assert.equal(evidence?.account.kind,'spike');
  assert.ok(evidence);
  const late = new Date(now.getTime()+1).toISOString();
  f.beforeNextBatch(()=>f.receipt('gh-second',start,'42.000000000000000003',late));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:now.toISOString(),githubEvidence:evidence}),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM notification_outbox').get()?.count,0);
  assert.equal((await nextCostAnomalyPending(f.db,now))?.token,pending.token);
  assert.equal(await loadGitHubOrganizationCostIncidentAssessment(f.db,pending,new Date(late)),null);
});

test('GitHub recovery stays payer-scoped and ignores a first healthy day that was later corrected',async () => {
  using f = githubIncidentFixture();
  const {loadGitHubPersonalCostIncidentAssessment} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  for (const id of ['gh-first','gh-second']) {
    for (let days=-7;days<0;days++) f.receipt(id,dateAfter(start,days),'10');
  }
  async function score(id:string,date:string,amount:string) {
    f.marker(id,date,amount);
    const now = new Date(githubAt(date));
    const pending = await nextCostAnomalyPending(f.db,now);
    assert.ok(pending);
    const evidence = await loadGitHubPersonalCostIncidentAssessment(f.db,pending,now);
    assert.ok(evidence);
    return applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:now.toISOString(),githubEvidence:evidence});
  }
  f.select('gh-first');
  assert.equal(await score('gh-first',start,'45.00001'),'opened');
  const [opened] = await loadCostAnomalyIncidents(f.db);
  assert.ok(opened);
  assert.equal(opened.delta,'35.00001');
  assert.equal(await acknowledgeCostAnomaly(f.db,opened.id,githubAt(start)),true);
  f.select('gh-second');
  f.marker('gh-second',start,'45.00001');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(githubAt(start))),null);
  const firstHealthy = dateAfter(start,1);
  const secondHealthy = dateAfter(start,2);
  assert.equal(await score('gh-second',firstHealthy,'0'),'assessed');
  f.receipt('gh-second',firstHealthy,'28',githubAt(secondHealthy));
  assert.equal(await score('gh-second',secondHealthy,'0'),'assessed');
  assert.equal((await loadCostAnomalyIncidents(f.db))[0]?.resolvedDay,null);
  const resolves = dateAfter(start,3);
  assert.equal(await score('gh-second',resolves,'0'),'resolved');
  const [resolved] = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual([resolved?.id,resolved?.resolvedDay,resolved?.acknowledgedAt],[opened.id,resolves,githubAt(start)]);
});

test('GitHub keeps a newer spike pending if deletion removes the opening credential during evaluation',async () => {
  using f = githubIncidentFixture();
  const {loadGitHubPersonalCostIncidentAssessment} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  for (const id of ['gh-first','gh-second']) {
    for (let days=-7;days<0;days++) f.receipt(id,dateAfter(start,days),'10');
  }
  async function score(date:string,afterRead?:()=>void) {
    const now = new Date(githubAt(date));
    const pending = await nextCostAnomalyPending(f.db,now);
    assert.ok(pending);
    const evidence = await loadGitHubPersonalCostIncidentAssessment(f.db,pending,now);
    assert.ok(evidence);
    if (afterRead) f.beforeNextBatch(afterRead);
    return applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:now.toISOString(),githubEvidence:evidence});
  }
  f.select('gh-first');
  f.marker('gh-first',start,'40');
  assert.equal(await score(start),'opened');
  f.select('gh-second');
  const next = dateAfter(start,1);
  f.marker('gh-second',next,'45');
  assert.equal(await score(next,()=>f.sqlite.exec("DELETE FROM connections WHERE id='gh-first'")),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  assert.equal(f.sqlite.prepare(`SELECT last_assessed_day AS day
    FROM github_personal_cost_anomaly_assessed_days WHERE billing_account_key=?`).get(githubPayer)?.day,start);
  assert.equal(await score(next),'opened');
  const [incident] = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual([incident?.connectionId,incident?.openedDay],['gh-second',next]);
});

const cloudflarePayer = 'a'.repeat(64);
const cloudflareMetric = 'cloudflare.daily_billed_usage_cost';
const cloudflareDay = '2026-11-20';

function cloudflareFixture() {
  const f = fixture();
  f.sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES
      ('cf-one','cloudflare','Cloudflare usage','connected','2026-11-01',0),
      ('cf-replacement','cloudflare','Replacement credentials','connected','2026-11-01',0);
    UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='cf-one',enabled=1;
    INSERT INTO admin VALUES (1,'hash','https://example.test','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','one','cipher',1);`);

  function receipt(id: string,date: string,amount: string,observedAt = stamp(date),adjustment = false) {
    f.sqlite.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)`)
      .run(id,date,observedAt,cloudflarePayer,JSON.stringify([['USD',cloudflareMetric,amount,'2026-11-01T00:00:00.000Z',adjustment]]));
  }

  function mark(date: string,amount: string,id = 'cf-one',adjustment = false,observedAt = stamp(date)) {
    receipt(id,date,amount,observedAt,adjustment);
    f.sqlite.prepare(`INSERT INTO cost_anomaly_progress
      (connection_id,metric_id,currency,pending_day,pending_generation,pending_token,pending_at,pending_source_record_key,pending_billing_account_key)
      VALUES (?,?,'USD',?,0,?,?,?,?)
      ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,pending_generation=0,
        pending_token=excluded.pending_token,pending_at=excluded.pending_at,pending_source_record_key=excluded.pending_source_record_key,
        pending_billing_account_key=excluded.pending_billing_account_key`).run(id,cloudflareMetric,date,'token-'+id+'-'+date,
      observedAt,JSON.stringify([date,'USD',observedAt]),cloudflarePayer);
    return nextCostAnomalyPending(f.db,new Date(observedAt));
  }
  const outbox = () => f.sqlite.prepare("SELECT anomaly_incident_id FROM notification_outbox WHERE state='pending'").all();
  return {...f,mark,receipt,outbox};
}

test('Cloudflare opens and acknowledges once, then requires two consecutive healthy receipt days', async () => {
  using f = cloudflareFixture();
  const opening = await f.mark(cloudflareDay,'40');
  assert.equal(opening?.provider,'cloudflare');
  const reading = assessment(cloudflareDay,'40');
  const time = {assessedAt:stamp(cloudflareDay)};
  assert.deepEqual((await Promise.all([
    applyCostAnomalyAssessment(f.db,opening,reading,time),
    applyCostAnomalyAssessment(f.db,opening,reading,time)
  ])).sort(),['opened','stale']);
  const [incident] = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual([incident?.provider,incident?.observed,incident?.expected],['cloudflare','40','10']);
  assert.equal(f.outbox().length,1);
  assert.equal(await acknowledgeCostAnomaly(f.db,incident!.id,time.assessedAt),true);

  const days = [1,2,3,4].map(offset=>dateAfter(cloudflareDay,offset));
  for (const [index,date] of days.entries()) {
    const adjustment = index === 1;
    const pending = await f.mark(date,adjustment ? '5' : '10','cf-one',adjustment);
    assert.ok(pending);
    const result = await applyCostAnomalyAssessment(f.db,pending,assessment(date,adjustment ? null : '10'),{assessedAt:stamp(date)});
    assert.equal(result,adjustment ? 'stale' : index === 3 ? 'resolved' : 'assessed');
    if (adjustment) await discardCostAnomalyPending(f.db,pending);
  }
  const [resolved] = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual([resolved?.id,resolved?.acknowledgedAt,resolved?.resolvedDay,resolved?.healthyDays],
    [incident!.id,time.assessedAt,days[3],2]);
  assert.equal(f.outbox().length,0);
});

test('a noncomparable Cloudflare candidate does not consume its payer day before a valid correction', async () => {
  using f = cloudflareFixture();
  const original = await f.mark(cloudflareDay,'40','cf-one',true);
  assert.ok(original);
  assert.equal(await applyCostAnomalyAssessment(f.db,original,assessment(cloudflareDay,null),
    {assessedAt:stamp(cloudflareDay)}),'stale');
  await discardCostAnomalyPending(f.db,original);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM cloudflare_cost_anomaly_assessed_days').get()!.count,0);

  const revisedAt = stamp(cloudflareDay,13);
  const revised = await f.mark(cloudflareDay,'40','cf-one',false,revisedAt);
  assert.ok(revised);
  assert.equal(await applyCostAnomalyAssessment(f.db,revised,assessment(cloudflareDay,'40'),{assessedAt:revisedAt}),'opened');
  assert.equal(f.outbox().length,1);
});

test('Cloudflare rechecks the captured candidate and shares the consumed day across credential changes', async () => {
  using f = cloudflareFixture();
  const pending = await f.mark(cloudflareDay,'40');
  assert.ok(pending);
  const earlierDay = dateAfter(cloudflareDay,-1);
  f.beforeNextBatch(()=>f.receipt('cf-one',earlierDay,'10',stamp(cloudflareDay,13)));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(cloudflareDay,'40'),
    {assessedAt:stamp(cloudflareDay,14)}),'stale');
  assert.equal(f.outbox().length,0);
  f.receipt('cf-one',earlierDay,'10',stamp(earlierDay));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(cloudflareDay,'40'),
    {assessedAt:stamp(cloudflareDay,14)}),'opened');

  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET cloudflare_connection_id='cf-replacement'");
  assert.equal(f.outbox().length,0);
  assert.equal(await f.mark(cloudflareDay,'40','cf-replacement'),null);
  const nextDay = dateAfter(cloudflareDay,1);
  const replacement = await f.mark(nextDay,'42','cf-replacement');
  assert.ok(replacement);
  assert.equal(await applyCostAnomalyAssessment(f.db,replacement,assessment(nextDay,'42'),{assessedAt:stamp(nextDay)}),'assessed');
  assert.equal((await loadCostAnomalyIncidents(f.db)).length,1);
  assert.equal(f.outbox().length,0);
});

test('an older incident remains accessible from its notification when recent results fill the list', async () => {
  using f = fixture();
  assert.equal(await f.record(start,'25'),'opened');
  const [first] = await loadCostAnomalyIncidents(f.db);
  assert.ok(first);
  await f.record(dateAfter(start,1),'10');
  await f.record(dateAfter(start,2),'10');
  assert.equal(await f.record(dateAfter(start,3),'30'),'opened');
  const [recent] = await loadCostAnomalyIncidents(f.db,1);
  assert.notEqual(recent?.id,first.id);
  assert.deepEqual((await loadCostAnomalyIncidents(f.db,1,first.id)).map(item=>item.id),[recent?.id,first.id]);
  assert.deepEqual((await loadCostAnomalyIncidents(f.db,1,recent?.id)).map(item=>item.id),[recent?.id]);
});

test('recovery is inclusive at the frozen amount and does not overwrite acknowledgment or opening evidence', async () => {
  using f = fixture();
  assert.equal(await f.record(start, '16'), 'opened');
  const opened = await activeCostAnomaly(f.db, connectionId);
  assert.ok(opened);
  assert.equal(await acknowledgeCostAnomaly(f.db, opened.id, stamp(start, 13)), true);
  assert.equal(await acknowledgeCostAnomaly(f.db, opened.id, stamp(start, 14)), true);
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.resolvedAt, null);

  assert.equal(await f.record(dateAfter(start, 1), '10.000001', '100'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 0);
  assert.equal(await f.record(dateAfter(start, 2), '10.000000001', '100'), 'assessed');
  const day = dateAfter(start, 3);
  assert.equal(await f.record(day, '10', '100'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 1);
  const resolvedDay = dateAfter(start, 4);
  const pending = await f.mark(resolvedDay);
  assert.ok(pending);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(resolvedDay, '10', '100'),
    { assessedAt: stamp(resolvedDay) }), 'resolved');
  assert.equal(await activeCostAnomaly(f.db, connectionId), null);
  assert.equal(await f.mark(resolvedDay), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(resolvedDay, '30'),
    { assessedAt: stamp(resolvedDay, 13) }), 'stale');
  const stored = f.sqlite.prepare(`SELECT opening_assessment,acknowledged_at,resolved_day,resolved_at
    FROM cost_anomaly_incidents WHERE id=?`).get(opened.id);
  assert.deepEqual({ ...stored }, {
    opening_assessment: JSON.stringify(assessment(start, '16')),
    acknowledged_at: stamp(start, 13), resolved_day: resolvedDay, resolved_at: stamp(resolvedDay)
  });
  assert.equal(await f.record(dateAfter(start, 5), '16'), 'opened');
  const entries = await loadCostAnomalyIncidents(f.db);
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0].id, opened.id);
  assert.equal(entries[0].connectionLabel, 'Synthetic Anthropic');
  assert.equal(entries[0].kind, 'spike');
  assert.equal(entries[1].id, opened.id);
  assert.equal(entries[1].resolvedDay, resolvedDay);
});

test('missing and reset-gap days interrupt recovery and explicit zero can recover a new-spend incident', async () => {
  using f = fixture();
  assert.equal(await f.record(start, '2', '0'), 'opened');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.recoveryThreshold, '0');
  assert.equal(await f.record(dateAfter(start, 1), '0', '0'), 'assessed');
  assert.equal(await f.record(dateAfter(start, 2), null, '0'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 0);
  assert.equal(await f.record(dateAfter(start, 3), '0', '0'), 'assessed');
  assert.equal(await f.record(dateAfter(start, 5), '0', '0'), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 1);
  assert.equal(await f.record(dateAfter(start, 6), '0', '0'), 'resolved');
});

test('pending generation and unambiguous Anthropic scope are enforced at recording and consumption', async () => {
  using f = fixture();
  assert.equal(await f.mark(start, { leaseToken: 'stale' }), null);
  assert.equal(await f.mark(start, { historyDate: start }), null);
  const stale = await f.mark(start);
  assert.ok(stale);
  f.sqlite.exec("UPDATE connections SET generation=1 WHERE id='anthropic-one'");
  assert.equal(await nextCostAnomalyPending(f.db, new Date(stamp(start))), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, stale, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');
  const pending = await f.mark(start, { generation: 1 });
  assert.ok(pending);
  f.connect('two');
  assert.equal(await nextCostAnomalyPending(f.db, new Date(stamp(start))), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');
  assert.equal(await activeCostAnomaly(f.db, connectionId), null);
});

test('a generation reset interrupts recovery even on adjacent control days', async () => {
  using f = fixture();
  await f.record(start, '20');
  await f.record(dateAfter(start, 1), '10');
  f.sqlite.exec("UPDATE connections SET generation=1 WHERE id='anthropic-one'");
  const date = dateAfter(start, 2);
  const pending = await f.mark(date, { generation: 1 });
  assert.ok(pending);
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(date, '10'), { assessedAt: stamp(date) }), 'assessed');
  assert.equal((await activeCostAnomaly(f.db, connectionId))?.healthyDays, 1);
});

test('a scope change after the incident read still blocks the batch at its write guard', async () => {
  using f = fixture();
  const pending = await f.mark(start);
  assert.ok(pending);
  f.beforeNextBatch(() => f.connect('during-assessment'));
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db), []);
  f.sqlite.exec("DELETE FROM connections WHERE id='during-assessment'");
  assert.equal((await nextCostAnomalyPending(f.db, new Date(stamp(start))))?.token, pending.token);
});

test('coalesced work invalidates stale tokens and a failed batch leaves the incident and marker retryable', async () => {
  using f = fixture();
  const obsolete = await f.mark(start);
  const newerSameDay = await f.mark(start, { hour: 13 });
  assert.ok(obsolete && newerSameDay);
  assert.notEqual(obsolete.token, newerSameDay.token);
  assert.equal(await applyCostAnomalyAssessment(f.db, obsolete, assessment(start, '20'), { assessedAt: stamp(start) }), 'stale');

  const next = dateAfter(start, 1);
  const pending = await f.mark(next);
  assert.ok(pending);
  assert.equal(await f.mark(start, { hour: 14 }), null);
  assert.equal(await applyCostAnomalyAssessment(f.db, newerSameDay, assessment(start, '20'),
    { assessedAt: stamp(start, 13) }), 'stale');
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(start, '20'),
    { assessedAt: stamp(next) }), 'stale');
  f.sqlite.exec(`CREATE TRIGGER simulate_failure BEFORE UPDATE OF last_assessed_day ON cost_anomaly_progress
    BEGIN SELECT RAISE(ABORT,'test_progress_failure'); END;`);
  await assert.rejects(applyCostAnomalyAssessment(f.db, pending, assessment(next, '20'),
    { assessedAt: stamp(next) }), /test_progress_failure/);
  assert.equal(await activeCostAnomaly(f.db, connectionId), null);
  assert.equal((await nextCostAnomalyPending(f.db, new Date(stamp(next))))?.token, pending.token);

  f.sqlite.exec('DROP TRIGGER simulate_failure');
  assert.equal(await applyCostAnomalyAssessment(f.db, pending, assessment(next, '20'), { assessedAt: stamp(next) }), 'opened');
  assert.equal(await nextCostAnomalyPending(f.db, new Date(stamp(next))), null);
});

function ociFixture(f: ReturnType<typeof fixture>) {
  f.sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,lease_token)
    VALUES ('oci-a','oci','A','connected','2026-11-01',0,'lease'),('oci-b','oci','B','connected','2026-11-01',0,'lease')`);
  function select(id:string | null) {
    f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET oci_connection_id=? WHERE id=1').run(id);
  }
  async function mark(day:string,amount:string,options:{
    id?:string; account?:string; generation?:number; hour?:number; history?:boolean; currency?:string;
  } = {}) {
    const id = options.id ?? 'oci-a';
    const observedAt = stamp(dateAfter(day,2),options.hour);
    const records = await mapCostRecords('oci',id,[{
      metricId:'oci.daily_cost',resourceId:'account',kind:'cost',unit:'money',currency:options.currency ?? 'USD',value:amount,
      observedAt,periodStart:day+'T00:00:00.000Z',periodEnd:dateAfter(day,1)+'T00:00:00.000Z',source:'api',
      quality:'actual',coverage:'account',completeness:'complete',costEvidence:{billingAccountId:options.account ?? 'tenant-1'}
    }]);
    const job = {connectionId:id,generation:options.generation ?? 0,leaseToken:'lease',observedAt};
    await f.db.batch([...costRecordWrites(f.db,job,records),...ociCostAnomalyPendingWrite(f.db,
      {...job,historyDate:options.history ? day : undefined},records)]);
    return nextCostAnomalyPending(f.db,new Date(observedAt));
  }
  async function record(day:string,amount:string,options:Parameters<typeof mark>[2] = {}) {
    const pending = await mark(day,amount,options);
    assert.ok(pending);
    return applyCostAnomalyAssessment(f.db,pending,assessment(day,amount),{assessedAt:pending.observedThrough});
  }
  return {mark,record,select};
}

function ociDimensionReport(pending: NonNullable<Awaited<ReturnType<typeof nextCostAnomalyPending>>>,
  service: string | null,resource: string | null,hasDetail = true) {
  return {
    receipts:[[pending.sourceRecordKey!,pending.observedThrough,hasDetail]] as [string,string,boolean][],
    assessments:[
      {kind:'service' as const,id:'service/Block%20Storage',label:'Block Storage',assessment:assessment(pending.date,service)},
      {kind:'resource' as const,id:'resource/boot-volume',label:'boot-volume',assessment:assessment(pending.date,resource)}
    ].filter(item => item.assessment.kind !== 'unavailable')
  };
}

function saveOciDetailFixture(f: ReturnType<typeof fixture>,pending: NonNullable<Awaited<ReturnType<typeof nextCostAnomalyPending>>>) {
  f.sqlite.prepare('INSERT INTO oci_cost_detail_receipts (connection_id,source_record_key,observed_at,details) VALUES (?,?,?,?)')
    .run(pending.connectionId,pending.sourceRecordKey,pending.observedThrough,'[]');
}

test('OCI keeps separate dimension incidents with acknowledgment, replay rejection and consecutive recovery',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  async function assess(day:string,service:string|null,resource:string|null,id = 'oci-a') {
    const pending = await o.mark(day,'10',{id});
    assert.ok(pending);
    saveOciDetailFixture(f,pending);
    const options = {assessedAt:pending.observedThrough,dimensions:ociDimensionReport(pending,service,resource)};
    assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(day,'10'),options),'assessed');
    assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(day,'10'),options),'stale');
  }
  await assess(start,'20','24');
  const opened = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual(opened.map(i => [i.scopeKind,i.resourceId,i.expected,i.observed]).sort(),[
    ['resource','resource/boot-volume','10','24'],['service','service/Block%20Storage','10','20']
  ]);
  const service = opened.find(i => i.scopeKind === 'service')!;
  const firstPage = await loadCostAnomalyIncidentPage(f.db,1);
  assert.ok(firstPage.nextKey);
  const secondPage = await loadCostAnomalyIncidentPage(f.db,1,undefined,readIncidentCursor(firstPage.nextKey));
  assert.equal(secondPage.nextKey,null);
  assert.ok(secondPage.previousKey);
  assert.deepEqual([...firstPage.items,...secondPage.items].map(i=>i.id),opened.map(i=>i.id));
  const back = await loadCostAnomalyIncidentPage(f.db,1,undefined,readIncidentCursor(secondPage.previousKey));
  assert.equal(back.items[0]?.id,firstPage.items[0]?.id);
  assert.equal(back.previousKey,null);
  assert.equal(await acknowledgeCostAnomaly(f.db,service.id,stamp(dateAfter(start,2),13)),true);
  await assess(dateAfter(start,1),'10','10');
  o.select('oci-b');
  await assess(dateAfter(start,2),'10',null,'oci-b');
  await assess(dateAfter(start,3),'10','10','oci-b');
  const later = await loadCostAnomalyIncidents(f.db);
  assert.deepEqual(later.map(i => [i.scopeKind,i.healthyDays,i.resolvedDay]).sort(),[
    ['resource',1,null],['service',2,dateAfter(start,3)]
  ]);
  assert.ok(later.find(i => i.id === service.id)?.acknowledgedAt);
});

test('changing the exact OCI details between assessment and commit leaves incidents and marker consistent',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const pending = await o.mark(start,'20');
  assert.ok(pending);
  saveOciDetailFixture(f,pending);
  f.beforeNextBatch(() => f.sqlite.prepare('DELETE FROM oci_cost_detail_receipts WHERE connection_id=? AND source_record_key=?')
    .run(pending.connectionId,pending.sourceRecordKey));
  const options = {assessedAt:pending.observedThrough,dimensions:ociDimensionReport(pending,'20','25')};
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(start,'20'),options),'stale');
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  assert.equal((await nextCostAnomalyPending(f.db,new Date(pending.observedThrough)))?.token,pending.token);
});

test('deselecting and reselecting the same OCI connection restarts dimension recovery',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  for (let offset = 0; offset <= 3; offset++) {
    if (offset === 2) {
      o.select(null);
      o.select('oci-a');
    }
    const day = dateAfter(start,offset);
    const pending = await o.mark(day,'10');
    assert.ok(pending);
    saveOciDetailFixture(f,pending);
    await applyCostAnomalyAssessment(f.db,pending,assessment(day,'10'),{
      assessedAt:pending.observedThrough,dimensions:ociDimensionReport(pending,offset ? '10' : '20',null)
    });
    const [service] = await loadCostAnomalyIncidents(f.db);
    assert.equal(service?.healthyDays,offset === 3 ? 2 : offset === 0 ? 0 : 1);
    assert.equal(service?.resolvedDay,offset === 3 ? day : null);
  }
});

test('OCI lifecycle requires a selected live receipt, transfers active tenancy across credentials and prevents resolved-day replay',async () => {
  using f = fixture();
  const o = ociFixture(f);
  assert.equal(await o.mark(start,'20'),null);
  o.select('oci-a');
  assert.equal(await o.mark(start,'20',{history:true}),null);
  assert.equal(await o.record(start,'20'),'opened');
  assert.equal(await o.record(dateAfter(start,1),'10'),'assessed');
  o.select('oci-b');
  assert.equal(await o.record(dateAfter(start,2),'10',{id:'oci-b'}),'assessed');
  assert.equal(await o.record(dateAfter(start,3),'10',{id:'oci-b'}),'resolved');
  o.select('oci-a');
  assert.equal(await o.mark(dateAfter(start,3),'25'),null);
  assert.equal((await loadCostAnomalyIncidents(f.db)).length,1);
});

test('OCI superseded receipts, stale consumer discards and scope changes cannot apply stale assessments',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const first = await o.mark(start,'20');
  assert.equal(first?.provider,'oci');
  assert.ok(first?.billingAccountKey && first.sourceRecordKey);
  assert.equal(await o.mark(start,'30',{hour:13,history:true}),null);
  assert.equal(await applyCostAnomalyAssessment(f.db,first,assessment(start,'20'),{assessedAt:first.observedThrough}),'stale');
  const second = await o.mark(start,'21',{hour:14});
  assert.ok(second);
  await discardOciCostAnomalyPending(f.db,first);
  assert.equal((await nextCostAnomalyPending(f.db,new Date(second.observedThrough)))?.token,second.token);
  f.beforeNextBatch(() => o.select('oci-b'));
  assert.equal(await applyCostAnomalyAssessment(f.db,second,assessment(start,'21'),{assessedAt:second.observedThrough}),'stale');
  o.select('oci-a');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(second.observedThrough)),null);
});

test('OCI incident reports retain baseline, provider, delta and one opening delivery across credential changes',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  f.sqlite.exec(`INSERT INTO admin VALUES (1,'hash','https://example.com','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','one','cipher',1);
    UPDATE cost_anomaly_notification_settings SET enabled=1`);
  assert.equal(await o.record(start,'20'),'opened');
  const [incident] = await loadCostAnomalyIncidents(f.db);
  assert.equal(incident?.provider,'oci');
  assert.equal(incident?.baselineStart,assessment(start,'20').baseline.start);
  assert.equal(incident?.delta,'10');
  const count = () => f.sqlite.prepare("SELECT count(*) AS n FROM notification_outbox WHERE state='pending' AND anomaly_incident_id IS NOT NULL").get()?.n;
  assert.equal(count(),1);
  assert.equal(await o.mark(start,'32'),null);
  assert.equal(count(),1);
  o.select('oci-b');
  assert.equal(count(),0);
  assert.equal(await o.record(dateAfter(start,1),'22',{id:'oci-b'}),'assessed');
  assert.equal(count(),0);
});

test('OCI dequeue rejects mixed tenancies and atomic apply rechecks late history across the baseline',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const marker = await o.mark(start,'20');
  assert.ok(marker);
  const inject = () => f.sqlite.exec(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,metric_id,grain,scope,completeness,observed_at)
    SELECT connection_id,'other','oci/1',source_type,source_ref,'other-tenant','EUR','2026-11-25T00:00:00.000Z',
      '2026-11-26T00:00:00.000Z',metric_id,grain,scope,completeness,observed_at FROM cost_records WHERE metric_id='oci.daily_cost' LIMIT 1`);
  f.beforeNextBatch(inject);
  assert.equal(await applyCostAnomalyAssessment(f.db,marker,assessment(start,'20'),{assessedAt:marker.observedThrough}),'stale');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(marker.observedThrough)),null);
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
});

test('cron alternates providers when both have eligible work that remains pending',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  await o.mark(start,'20');
  await f.mark(dateAfter(start,2));
  const minute = new Date(stamp(dateAfter(start,2))).getTime();
  const choices = [];
  for (const delta of [0,5]) choices.push((await nextCostAnomalyPending(f.db,new Date(minute+delta*60_000)))?.provider);
  assert.deepEqual(new Set(choices),new Set(['anthropic','oci']));
});

test('a same-time live cost conflicting with a winning archive amount cannot arm the archive assessment',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  assert.equal(await o.mark(start,'5',{history:true}),null);
  assert.equal(await o.mark(start,'30'),null);
  const pending = await o.mark(start,'30',{hour:13});
  assert.ok(pending);
  f.beforeNextBatch(() => f.sqlite.exec("UPDATE cost_records SET reported_cost='35' WHERE metric_id='oci.daily_cost'"));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(start,'30'),{assessedAt:pending.observedThrough}),'stale');
});

test('OCI queues each live native currency separately and rejects excessive or future receipt batches',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const observedAt = stamp(dateAfter(start,2));
  const job = {connectionId:'oci-a',generation:0,leaseToken:'lease',observedAt};
  const currencies = ['USD','EUR','JPY','AUD','CAD','CHF','CNY','DKK','GBP','HKD','INR','KRW','MXN','NOK','NZD','SEK','SGD'];
  const records = await mapCostRecords('oci','oci-a',currencies.map(currency => ({
    metricId:'oci.daily_cost',resourceId:'account',kind:'cost',unit:'money',currency,value:'15',
    observedAt,periodStart:start+'T00:00:00.000Z',periodEnd:dateAfter(start,1)+'T00:00:00.000Z',source:'api',
    quality:'actual',coverage:'account',completeness:'complete',costEvidence:{billingAccountId:'tenant-1'}
  })));
  assert.equal(records.length,17);
  assert.equal(ociCostAnomalyPendingWrite(f.db,job,records).length,0);
  assert.equal(ociCostAnomalyPendingWrite(f.db,{...job,observedAt:stamp(dateAfter(start,2),11)},records.slice(0,1)).length,0);
  const two = records.slice(0,2);
  const writes = ociCostAnomalyPendingWrite(f.db,job,two);
  assert.equal(writes.length,1);
  await f.db.batch([...costRecordWrites(f.db,job,two),...writes]);
  for (let i=0;i<2;i++) {
    const p = await nextCostAnomalyPending(f.db,new Date(observedAt));
    assert.ok(p);
    assert.equal(await applyCostAnomalyAssessment(f.db,p,{...assessment(start,'15'),currency:p.currency},{assessedAt:observedAt}),'opened');
  }
  assert.deepEqual((await loadCostAnomalyIncidents(f.db)).map(i=>i.currency).sort(),['EUR','USD']);
});

test('confirmed empty OCI receipts cancel only pending currencies through that receipt and charge day',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const prior = dateAfter(start,-1);
  assert.equal(await o.record(prior,'20'),'opened');
  const pending = await o.mark(start,'15');
  assert.ok(pending);
  await o.mark(start,'16',{currency:'EUR'});
  const count = () => f.sqlite.prepare("SELECT count(*) AS n FROM cost_anomaly_progress WHERE pending_token IS NOT NULL").get()?.n;
  const job = {connectionId:'oci-a',generation:0,leaseToken:'lease',observedAt:pending.observedThrough};
  assert.equal(count(),2);
  for (const stale of [{leaseToken:'old'},{generation:1},{observedAt:stamp(dateAfter(start,2),11)},
    {observedAt:stamp(dateAfter(start,3))},{historyDate:start}]) {
    await f.db.batch([ociEmptyCostAnomalyWrite(f.db,{...job,...stale})]);
    assert.equal(count(),2);
  }
  await f.db.batch([ociEmptyCostAnomalyWrite(f.db,job)]);
  assert.equal(count(),0);
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(start,'15'),{assessedAt:job.observedAt}),'stale');
  const live = await o.mark(start,'18',{hour:14});
  assert.ok(live);
  f.sqlite.prepare("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('oci-a',?,?,'pending')").run(start,start);
  await f.db.batch([ociEmptyCostAnomalyWrite(f.db,{...job,historyDate:start})]);
  assert.equal(count(),1);
  await f.db.batch([ociEmptyCostAnomalyWrite(f.db,{...job,historyDate:start,observedAt:stamp(dateAfter(start,4))})]);
  assert.equal(count(),0);
  assert.deepEqual((await loadCostAnomalyIncidents(f.db)).map(i=>[i.openedDay,i.healthyDays]),[[prior,0]]);
  assert.equal(f.sqlite.prepare('SELECT last_assessed_day FROM oci_cost_anomaly_assessed_days').get()?.last_assessed_day,prior);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM cost_records').get()?.n,3);
});

test('a recollected OCI baseline amount invalidates a pending assessment until a later live receipt',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const previous = dateAfter(start,-1);
  await o.mark(previous,'100',{history:true});
  const pending = await o.mark(start,'60');
  assert.ok(pending);
  const later = stamp(dateAfter(start,2),13);
  // The unchanged 100 on the old receipt disappears from an as-of median when its ledger row is updated.
  f.beforeNextBatch(() => f.sqlite.prepare(`UPDATE cost_records SET observed_at=?
    WHERE charge_period_start=? AND reported_cost='100'`).run(later,previous+'T00:00:00.000Z'));
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(start,'60'),{assessedAt:later}),'stale');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(later)),null);
  assert.deepEqual(await loadCostAnomalyIncidents(f.db),[]);
  const refreshed = await o.mark(start,'60',{hour:14});
  assert.ok(refreshed);
  assert.notEqual(refreshed.token,pending.token);
});

test('empty OCI receipts are retained off selection and an equal-time live replay cannot revive the old amount',async () => {
  using f = fixture();
  const o = ociFixture(f);
  const job = {connectionId:'oci-a',generation:0,leaseToken:'lease',observedAt:stamp(dateAfter(start,2))};
  await f.db.batch([ociEmptyCostAnomalyWrite(f.db,job)]);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM oci_cost_empty_receipts').get()?.n,0);
  await o.mark(start,'20',{history:true});
  await f.db.batch([ociEmptyCostAnomalyWrite(f.db,job)]);
  o.select('oci-a');
  assert.equal(await o.mark(start,'20'),null);
  assert.deepEqual({...f.sqlite.prepare('SELECT * FROM oci_cost_empty_receipts').get()},
    {connection_id:'oci-a',charge_day:start,observed_at:job.observedAt});
  assert.ok(await o.mark(start,'25',{hour:14}));
});

test('a later empty baseline receipt blocks an in-flight OCI assessment and the next live day can be reassessed',async () => {
  using f = fixture();
  const o = ociFixture(f);
  o.select('oci-a');
  const prior = dateAfter(start,-1);
  await o.mark(prior,'100',{history:true});
  const pending = await o.mark(start,'60');
  assert.ok(pending);
  const observedAt = stamp(dateAfter(start,2),13);
  f.sqlite.prepare("INSERT INTO connection_backfills(connection_id,next_date,end_date,status) VALUES ('oci-a',?,?,'pending')").run(prior,prior);
  const empty = ociEmptyCostAnomalyWrite(f.db,{connectionId:'oci-a',generation:0,leaseToken:'lease',observedAt,historyDate:prior});
  f.beforeNextBatch(() => { void empty.run(); });
  assert.equal(await applyCostAnomalyAssessment(f.db,pending,assessment(start,'60'),{assessedAt:observedAt}),'stale');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(observedAt)),null);
  assert.ok(await o.mark(start,'60',{hour:14}));
});

test('GitHub product monitoring defaults to off and an older account writer clears its previous consent',()=>{
  using f = githubIncidentFixture();
  const hasSelection = f.sqlite.prepare("PRAGMA table_info(cost_anomaly_notification_settings)")
    .all().some(row=>row.name==='github_product_connection_id');
  assert.equal(hasSelection,true);
  const selection = () => f.sqlite.prepare('SELECT github_product_connection_id AS selected FROM cost_anomaly_notification_settings').get()?.selected;
  assert.equal(selection(),null);
  f.select('gh-first');
  f.sqlite.exec("UPDATE cost_anomaly_notification_settings SET github_product_connection_id=github_connection_id");
  f.select('gh-second');
  f.select('gh-first');
  assert.equal(selection(),null);
});

async function githubProductIncidentFixture(organization:boolean) {
  const f = githubIncidentFixture(organization);
  const {loadGitHubPersonalCostIncidentAssessment} = await import('../src/lib/server/github-personal-cost-anomalies.ts');
  const {loadGitHubOrganizationCostIncidentAssessment} = await import('../src/lib/server/github-organization-cost-anomaly-tracking.ts');
  const load = organization ? loadGitHubOrganizationCostIncidentAssessment : loadGitHubPersonalCostIncidentAssessment;
  function select(id:string) {
    f.select(id);
    f.sqlite.exec('UPDATE cost_anomaly_notification_settings SET github_product_connection_id=github_connection_id');
  }
  select('gh-first');
  f.sqlite.exec(`INSERT INTO admin VALUES (1,'hash','https://admin.example','en','UTC','USD','2026-01-01');
    INSERT INTO notification_channels(kind,revision,encrypted,enabled) VALUES ('slack','rev','stub',1),('discord','rev','stub',1);
    UPDATE cost_anomaly_notification_settings SET enabled=1`);
  function split(id:string,date:string,actions:string,packages:string,total='100',at=githubAt(date)) {
    const key = f.receipt(id,date,total,at);
    const details = JSON.stringify([['product/actions','Actions',actions],['product/packages','Packages',packages],
      ['product/storage','Storage',subtractDecimal(subtractDecimal(total,actions),packages)]]);
    f.sqlite.prepare(`INSERT INTO github_cost_product_receipts(connection_id,source_record_key,observed_at,details)
      VALUES (?,?,?,?) ON CONFLICT(connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at,details=excluded.details`)
      .run(id,key,at,details);
  }
  for (let n=-9;n<0;n++) for (const id of ['gh-first','gh-second']) split(id,dateAfter(start,n),'0','0');
  async function score(id:string,n:number,actions:string,packages:string,total='100',beforeCommit?:()=>void) {
    const date = dateAfter(start,n);
    f.marker(id,date,total);
    f.sqlite.prepare(`UPDATE cost_anomaly_progress SET pending_generation=(SELECT generation FROM connections WHERE id=?1)
      WHERE connection_id=?1`).run(id);
    split(id,date,actions,packages,total);
    const at = githubAt(date);
    const pending = await nextCostAnomalyPending(f.db,new Date(at));
    assert.ok(pending);
    const evidence = await load(f.db,pending,new Date(at));
    assert.ok(evidence);
    if (beforeCommit) f.beforeNextBatch(beforeCommit);
    return applyCostAnomalyAssessment(f.db,pending,evidence.account,{assessedAt:at,githubEvidence:evidence});
  }
  const items = async () => (await loadCostAnomalyIncidents(f.db)).toSorted((a,b)=>(a.resourceId??'').localeCompare(b.resourceId??''));
  const notices = () => f.sqlite.prepare('SELECT channel,anomaly_incident_id AS id FROM notification_outbox ORDER BY channel,id')
    .all().map(row=>[row.channel,row.id]);
  return {...f,select,split,score,items,notices};
}

for (const organization of [false,true]) {
  const scope = organization ? 'organization' : 'personal';
  test('GitHub '+scope+' updates an ongoing product anomaly with a separately verified baseline',async()=>{
    using f = await githubProductIncidentFixture(organization);
    await f.score('gh-first',0,'25','0');
    assert.equal(await f.score('gh-first',1,'20','0'),'assessed');
    const [row] = await f.items();
    assert.equal(row?.lastAnomalyDay,dateAfter(start,1));
    assert.equal(row?.healthyDays,0);
  });

  test('GitHub '+scope+' recovery uses the recent proof when older product detail is invalidated during commit',async()=>{
    using f = await githubProductIncidentFixture(organization);
    await f.score('gh-first',0,'25','0');
    await f.score('gh-first',1,'0','0');
    const invalidateOldSplit = () => f.sqlite.prepare(`UPDATE github_cost_product_receipts SET details='[]'
      WHERE connection_id='gh-first' AND (source_record_key ->> 3)=?`).run(dateAfter(start,-7)+'T00:00:00.000Z');
    assert.equal(await f.score('gh-first',2,'0','0','100',invalidateOldSplit),'assessed');
    const [resolved] = await f.items();
    assert.deepEqual([resolved?.healthyDays,resolved?.resolvedDay],[2,dateAfter(start,2)]);
  });

  test('GitHub '+scope+' product episodes retain the opening credential, deduplicate payer days and recover after replacement',async()=>{
    using f = await githubProductIncidentFixture(organization);
    const actions='20.000000000000000001', packages='20.000000000000000002';
    assert.equal(await f.score('gh-first',0,actions,packages),'assessed');
    const openings = await f.items();
    assert.deepEqual(openings.map(i=>[i.scopeKind,i.metricId,i.resourceId,i.resourceLabel]),[
      ['service',githubMetric,'product/actions','Actions'],['service',githubMetric,'product/packages','Packages']]);
    const representative = openings[1]!.id;
    assert.deepEqual(f.notices(),[['discord',representative],['slack',representative]]);
    assert.equal(await acknowledgeCostAnomaly(f.db,representative,githubAt(start)),true);
    await f.score('gh-first',1,'0','0');
    f.select('gh-second');
    f.split('gh-second',start,actions,packages);
    const prev = dateAfter(start,1);
    f.split('gh-second',prev,'0','0');
    f.marker('gh-second',prev,'100');
    assert.equal(await nextCostAnomalyPending(f.db,new Date(githubAt(prev))),null);
    await f.score('gh-second',2,'0','0');
    assert.deepEqual((await f.items()).map(i=>[i.connectionId,i.healthyDays]),[['gh-first',1],['gh-first',1]]);
    f.sqlite.exec("UPDATE connections SET generation=generation+1 WHERE id='gh-second'");
    await f.score('gh-second',3,'0','0');
    assert.deepEqual((await f.items()).map(i=>i.healthyDays),[1,1]);
    // A later receipt for yesterday verifies one zero and revises the other upward.
    const yesterday = dateAfter(start,3);
    f.split('gh-second',yesterday,'0','4','100',stamp(yesterday,1));
    await f.score('gh-second',4,'0','0');
    assert.deepEqual((await f.items()).map(i=>[i.resolvedDay,i.healthyDays,i.acknowledgedAt]),[
      [dateAfter(start,4),2,null],[null,1,githubAt(start)]]);
    assert.deepEqual(f.notices(),[]);
  });

  test('GitHub '+scope+' rechecks selected and peer product splits at commit while preserving account notifications',async()=>{
    for (const race of ['none','split','peer','opt-out']) {
      using f = await githubProductIncidentFixture(organization);
      const result = await f.score('gh-first',0,'90','95','200',()=>{
        if (race==='split') f.split('gh-first',dateAfter(start,-7),'1','1');
        if (race==='peer') f.split('gh-second',start,'70','80','200');
        if (race==='opt-out') f.sqlite.exec('UPDATE cost_anomaly_notification_settings SET github_product_connection_id=NULL');
      });
      const items = await f.items();
      assert.equal(result,'opened',race);
      assert.deepEqual(items.map(i=>i.scopeKind),race==='none' ? ['account','service','service'] : ['account'],race);
      assert.deepEqual(f.notices(),[['discord',items[0]!.id],['slack',items[0]!.id]],race);
    }
  });
}

test('GitHub product opt-out cancels pending product deliveries and preserves pending account deliveries',async()=>{
  using f = await githubProductIncidentFixture(false);
  await f.score('gh-first',0,'10','20');
  f.sqlite.exec("UPDATE notification_outbox SET lease_token='worker'");
  await f.score('gh-first',1,'90','100','200');
  const [account] = await f.items();
  assert.equal(account?.scopeKind,'account');
  assert.equal(f.notices().length,4);
  f.sqlite.exec('UPDATE cost_anomaly_notification_settings SET github_product_connection_id=NULL');
  assert.deepEqual(f.notices(),[['discord',account.id],['slack',account.id]]);
});

test('GitHub chooses the largest actual product opening when a larger ongoing spike shares its batch',async()=>{
  using f = await githubProductIncidentFixture(false);
  await f.score('gh-first',0,'25','0');
  await f.score('gh-first',1,'50','5');
  const [actions,packages] = await f.items();
  assert.ok(actions && packages);
  assert.deepEqual([actions.openedDay,packages.openedDay],[start,dateAfter(start,1)]);
  assert.deepEqual(f.notices().map(([channel,id])=>[channel,id===actions.id ? 'actions' : id===packages.id ? 'packages' : 'unknown'])
    .sort(),[['discord','actions'],['discord','packages'],['slack','actions'],['slack','packages']]);
});

test('GitHub preserves a verified product opening when its predecessor credential disappears before the batch',async()=>{
  using f = await githubProductIncidentFixture(false);
  await f.score('gh-first',0,'25','0');
  f.select('gh-second');
  f.split('gh-second',start,'25','0');
  assert.equal(await f.score('gh-second',1,'50','0','100',()=>f.sqlite.exec("DELETE FROM connections WHERE id='gh-first'")),'assessed');
  const items = await f.items();
  assert.deepEqual(items.map(i=>[i.connectionId,i.openedDay,i.resourceId]),[['gh-second',dateAfter(start,1),'product/actions']]);
  assert.deepEqual(f.notices(),[['discord',items[0]!.id],['slack',items[0]!.id]]);
});

test('GitHub enforces one unresolved product per payer across credentials and separates another payer on a reused credential',async()=>{
  using f = await githubProductIncidentFixture(false);
  await f.score('gh-first',0,'25','0');
  const insert = f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key,github_product_id,github_product_label,
      github_product_last_day,github_product_last_receipt_at,github_product_last_connection_id,github_product_generation)
    SELECT 'duplicate',?1,metric_id,currency,date(opened_day,'+1 day'),opened_at,opening_assessment,recovery_threshold,
      date(last_anomaly_day,'+1 day'),?2,github_product_id,github_product_label,date(github_product_last_day,'+1 day'),
      github_product_last_receipt_at,?1,0 FROM cost_anomaly_incidents WHERE connection_id='gh-first'`);
  assert.throws(()=>insert.run('gh-second',githubPayer),/UNIQUE constraint failed: cost_anomaly_incidents.billing_account_key/);
  assert.equal(insert.run('gh-first',githubOrgPayer).changes,1);
});

test('GitHub suppresses product notices when another credential already owns an account opening for the same payer and date',async()=>{
  using f=await githubProductIncidentFixture(false);
  f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES ('account','gh-second',?,'USD',?,?,?,'10',?,?)`)
    .run(githubMetric,start,githubAt(start),JSON.stringify(assessment(start,'100')),start,githubPayer);
  await f.score('gh-first',0,'20','30');
  assert.equal((await f.items()).length,3);
  assert.deepEqual(f.notices(),[['discord','account'],['slack','account']]);
});

test('a newer downward product correction can establish yesterday as the first healthy day after opening',async()=>{
  using f = await githubProductIncidentFixture(false);
  await f.score('gh-first',0,'25','0');
  await f.score('gh-first',1,'20','0');
  const yesterday = dateAfter(start,1);
  f.split('gh-first',yesterday,'0','0','100',stamp(yesterday,1));
  await f.score('gh-first',2,'0','0');
  const [resolved] = await f.items();
  assert.deepEqual([resolved?.healthyDays,resolved?.resolvedDay,resolved?.lastAnomalyDay],[2,dateAfter(start,2),yesterday]);
});

test('a durable Vercel account opening is visible in active, linked and acknowledged incident history',async()=>{
  using f=fixture();
  f.sqlite.prepare("UPDATE connections SET provider_id='vercel' WHERE id=?").run(connectionId);
  const id=crypto.randomUUID();
  const at=stamp(start);
  f.sqlite.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
    opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
    VALUES (?,?,'vercel.daily_billed_cost','USD',?,?,?,'10',?,?)`)
    .run(id,connectionId,start,at,JSON.stringify(assessment(start,'40')),start,await accountKey('vercel','team/team_fixture'));
  const active=await activeCostAnomaly(f.db,connectionId);
  assert.equal(active?.id,id);
  assert.equal(active.provider,'vercel');
  assert.equal(active.scopeKind,'account');
  assert.equal(active.observed,'40');
  assert.equal(await acknowledgeCostAnomaly(f.db,id,at),true);
  const history=await loadCostAnomalyIncidentPage(f.db,1,id);
  assert.deepEqual(history.items,[{...active,acknowledgedAt:at}]);
});

test('Vercel consumes a Pacific payer day once across credentials and rechecks the first healthy receipt',async()=>{
  using f=fixture();
  const resource='team/team_fixture';
  const payer=await accountKey('vercel',resource);
  const openedDay='2026-11-01'; // The Pacific fall-back day closes at 08:00 UTC.
  for (const id of ['vc-one','vc-two']) {
    f.connect(id);
    f.sqlite.prepare("UPDATE connections SET provider_id='vercel' WHERE id=?").run(id);
  }
  const select=(id:string)=>f.sqlite.prepare('UPDATE cost_anomaly_notification_settings SET vercel_connection_id=?').run(id);
  function charge(id:string,date:string,amount:string,at=pacificDay(date).periodEnd) {
    const {periodStart,periodEnd}=pacificDay(date);
    const key=JSON.stringify([vercelBilledMetric,resource,'USD',periodStart,periodEnd]);
    f.sqlite.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,
      billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET billed_cost=excluded.billed_cost,observed_at=excluded.observed_at`)
      .run(id,key,vercelChargeDocs,payer,periodStart,periodEnd,date,amount,vercelBilledMetric,at);
    f.sqlite.prepare(`INSERT OR REPLACE INTO vercel_daily_charge_provenance
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,charge_kind) VALUES (?,?,?,?,?,'usage')`)
      .run(id,key,at,payer,amount);
    return key;
  }
  function marker(id:string,date:string,amount:string) {
    const key=charge(id,date,amount);
    f.sqlite.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
      pending_token,pending_at,pending_source_record_key,pending_billing_account_key,pending_reported_cost)
      VALUES (?,?,'USD',?,0,?,?,?,?,?) ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET
      pending_day=excluded.pending_day,pending_generation=0,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_source_record_key=excluded.pending_source_record_key,pending_billing_account_key=excluded.pending_billing_account_key,
      pending_reported_cost=excluded.pending_reported_cost`)
      .run(id,vercelBilledMetric,date,crypto.randomUUID(),pacificDay(date).periodEnd,key,payer,amount);
  }
  for (const id of ['vc-one','vc-two']) {
    for (let days=-7;days<0;days++) charge(id,dateAfter(openedDay,days),'10');
  }
  select('vc-one');
  marker('vc-one',openedDay,'30.000000000000001');
  assert.equal(await nextCostAnomalyPending(f.db,new Date('2026-11-02T07:59:59.999Z')),null);
  assert.equal((await nextCostAnomalyPending(f.db,new Date('2026-11-03T07:59:59.999Z')))?.date,openedDay);
  assert.equal(await nextCostAnomalyPending(f.db,new Date('2026-11-03T08:00:00.000Z')),null);
  await f.db.batch([f.markerWrite(openedDay,{hour:8})]);
  const slots=await Promise.all(['08:00','08:05'].map(time=>nextCostAnomalyPending(f.db,new Date('2026-11-02T'+time+':00.000Z'))));
  assert.deepEqual(slots.map(p=>p?.provider).toSorted(),['anthropic','vercel']);
  await discardCostAnomalyPending(f.db,slots.find(p=>p?.provider==='anthropic')!);
  async function apply(date:string) {
    const clock=new Date(pacificDay(date).periodEnd);
    const pending=await nextCostAnomalyPending(f.db,clock);
    assert.equal(pending?.provider,'vercel');
    const {loadVercelCostIncidentAssessment}=await import('../src/lib/server/vercel-cost-anomaly-tracking.ts');
    const evidence=await loadVercelCostIncidentAssessment(f.db,pending,clock);
    assert.ok(evidence);
    return applyCostAnomalyAssessment(f.db,pending,evidence.account,{vercelEvidence:evidence,assessedAt:clock.toISOString()});
  }
  assert.equal(await apply(openedDay),'opened');
  const opened=await activeCostAnomaly(f.db,'vc-one');
  assert.equal(opened?.delta,'20.000000000000001');
  select('vc-two');
  marker('vc-two',openedDay,'30.000000000000001');
  assert.equal(await nextCostAnomalyPending(f.db,new Date(pacificDay(openedDay).periodEnd)),null);
  const firstHealthy=dateAfter(openedDay,1),secondHealthy=dateAfter(openedDay,2),resolvedDay=dateAfter(openedDay,3);
  marker('vc-two',firstHealthy,'0');
  assert.equal(await apply(firstHealthy),'assessed');
  charge('vc-two',firstHealthy,'28',pacificDay(secondHealthy).periodEnd);
  marker('vc-two',secondHealthy,'0');
  assert.equal(await apply(secondHealthy),'assessed');
  assert.equal((await activeCostAnomaly(f.db,'vc-one'))?.healthyDays,1);
  marker('vc-two',resolvedDay,'0');
  assert.equal(await apply(resolvedDay),'resolved');
  const {items}=await loadCostAnomalyIncidentPage(f.db);
  assert.deepEqual(items.map(i=>[i.id,i.connectionId,i.openedDay,i.resolvedDay]),[[opened.id,'vc-one',openedDay,resolvedDay]]);
});
