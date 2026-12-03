import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { runCollection } from '../src/lib/server/collector.ts';
import { loadConnectionCostRecords, monthlyCostQuery } from '../src/lib/server/cost-records.ts';
import { queryMetrics } from '../src/lib/server/data.ts';
import { queueBackfill } from '../src/lib/server/history.ts';
import { activeGitHubPersonalDay, activeGitHubPersonalLedgerDay } from '../src/lib/server/github-cost-coverage.ts';
import { preserveBillingDayMarkers } from '../src/lib/server/billing-day-markers.ts';

const day = '2026-11-23';
const jobTime = '2026-11-24T00:01:00.000Z';
const receive = (hour: number) => `2026-11-24T${String(hour).padStart(2,'0')}:00:00.000Z`;
const metricId = 'github.daily_metered_cost';

function d1(sql: DatabaseSync) {
  sql.limits.exprDepth = 100;
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    const statement = sql.prepare(query);
    const all = () => ({results:statement.all(...args)});
    const run = () => ({meta:statement.run(...args)});
    return {
      bind: (...values: SQLInputValue[]) => prepare(query,values),
      all,run,execute: () => statement.columns().length ? all() : run(),
      first: (column?: string) => {const row = statement.get(...args);return (column ? row?.[column] : row) ?? null;},
    };
  }
  return {prepare,batch(statements: ReturnType<typeof prepare>[]) {
    sql.exec('BEGIN');
    try {const result = statements.map(stmt => stmt.execute());sql.exec('COMMIT');return result;}
    catch (error) {sql.exec('ROLLBACK');throw error;}
  }} as unknown as D1Database;
}

async function billingFixture(t: TestContext, sql: DatabaseSync) {
  const DB = d1(sql);
  const key = createToken();
  const payers: Record<string,number> = {first:101,peer:101,other:202};
  for (const [id,payer] of Object.entries(payers)) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'github',?,'connected',?,0)`).run(id,id,jobTime);
    sql.prepare('INSERT INTO credentials VALUES (?,?)').run(id,await encryptCredentials(key,id,
      {apiKey:id,username:'example',githubUserId:String(payer)}));
  }
  const env = {DB,DATA_ENCRYPTION_KEY_V1:key} as Env;
  const report: {amount:string | null | undefined; failure?:boolean; onSummary?:() => void} = {amount:'5'};
  let tries = 0;
  t.mock.method(globalThis,'fetch',async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin,'https://api.github.com');
    const id = new Headers(init?.headers).get('authorization')!.slice(7);
    if (url.pathname === '/user') return Response.json({id:payers[id],login:'example',type:'User'});
    const timePeriod = Object.fromEntries([...url.searchParams].map(([part,value])=>[part,Number(value)]));
    const summary = url.pathname.endsWith('/usage/summary');
    assert.ok(summary || url.pathname.endsWith('/ai_credit/usage'));
    if (summary) {
      tries++;
      report.onSummary?.();
      if (report.failure) return new Response(null,{status:503});
    }
    return Response.json({user:'example',timePeriod,usageItems:summary ?
      report.amount === undefined ? [] : [{product:'Actions',sku:'linux',unitType:'minutes',netAmount:report.amount}]
      : [{unitType:'ai-credits',netAmount:'2'}]});
  });
  async function collect(id: string, hour: number | string, historyDate?: string) {
    const lease = crypto.randomUUID();
    sql.prepare(`UPDATE connections SET status='connected',lease_token=?,lease_until=?,processing_until=NULL,retry_count=0 WHERE id=?`)
      .run(lease,Date.now()+60_000,id);
    if (historyDate) assert.ok(await queueBackfill(DB,id,{first:historyDate,last:historyDate}));
    await runCollection(env,{connectionId:id,generation:0,leaseToken:lease,observedAt:jobTime,historyDate},() => typeof hour === 'number' ? receive(hour) : hour);
  }
  const scoped = async (ids: string[], time = receive(23)) => {
    const data = await monthlyCostQuery(DB,'2026-11-01T00:00:00.000Z',time,'reportedCost',{providerId:'github',connectionIds:ids});
    return data.results.map(r=>[r.connectionId,r.reportedCost]).sort();
  };
  const sourceRows = () => sql.prepare("SELECT connection_id,reported_cost FROM cost_records WHERE mapping_version='github/1' ORDER BY connection_id").all().map(Object.values);
  const markers = () => sql.prepare("SELECT connection_id,charge_period_start,completeness,observed_at,reported_cost FROM cost_records WHERE mapping_version='github/personal-absence' ORDER BY connection_id,charge_period_start").all().map(Object.values);

  return {DB,collect,scoped,sourceRows,markers,report,tries:() => tries};
}

test('GitHub billing revision is scoped to a payer day and preserves prior evidence through outages and missing responses', async t => {
  using sql = new DatabaseSync(':memory:');
  const {DB,collect,scoped,sourceRows,markers,report,tries} = await billingFixture(t,sql);
  await collect('first',1);
  report.amount = '8';
  await collect('other',2);
  assert.deepEqual(await scoped(['first','other']),[['first','5'],['other','8']]);
  assert.deepEqual(markers(),[]);
  report.failure = true;
  await collect('first',3);
  assert.deepEqual(await scoped(['first']),[['first','5']]);
  assert.deepEqual(markers(),[]);

  report.failure = false;
  report.amount = undefined;
  await collect('peer',4,day);
  assert.deepEqual(await scoped(['first','other']),[['other','8']]);
  assert.deepEqual(await scoped(['first'],receive(3)),[['first','5']]);
  assert.deepEqual(sourceRows(),[['first','5'],['other','8']]);
  assert.deepEqual(markers(),[['peer',day+'T00:00:00.000Z','unknown',receive(4),null]]);
  assert.deepEqual(await loadConnectionCostRecords(DB,'first'),[]);
  const raw = await queryMetrics(DB,{connectionId:'first',history:true,limit:50,includeSupersededEvidence:true});
  assert.ok(raw.some(r=>r.metricId===metricId && r.value==='5' && r.observedAt===receive(1)));
  const active = await queryMetrics(DB,{connectionId:'first',history:true,limit:50});
  assert.ok(!active.some(r=>r.metricId===metricId));
  assert.ok(active.some(r=>r.metricId==='github.daily_ai_credit_cost' && r.value==='2'));

  report.amount = '0';
  await collect('peer',4);
  assert.deepEqual(await scoped(['peer']),[],'an omitted amount takes precedence at the same receipt instant');
  await collect('peer',5);
  assert.deepEqual(await scoped(['first','peer']),[['peer','0']]);
  assert.deepEqual(await scoped(['first']),[],'a later valid reading does not turn an older peer value back on');

  report.amount = '5';
  await collect('first',6);
  const restored = await queryMetrics(DB,{connectionId:'first',history:true,limit:50});
  assert.ok(restored.some(r=>r.metricId===metricId && r.value==='5' && r.observedAt===receive(6)),
    'restoring the same amount archives new history even when current still holds the older value');

  report.amount = null;
  await collect('first',7);
  assert.equal(markers()[0]?.[2],'partial');
  assert.deepEqual(await scoped(['first','peer','other']),[['other','8']]);
  const beforeCanceled = markers();
  report.onSummary = () => sql.exec("UPDATE connection_backfills SET status='canceled' WHERE connection_id='peer'");
  await collect('peer',8,day);
  assert.deepEqual(markers(),beforeCanceled);
  report.onSummary = () => sql.exec("UPDATE connections SET generation=generation+1 WHERE id='first'");
  await collect('first',9);
  assert.deepEqual(markers(),beforeCanceled);
  assert.equal(tries(),10);

  await DB.batch([preserveBillingDayMarkers(DB,'first'),DB.prepare('DELETE FROM connections WHERE id=?').bind('first')]);
  assert.deepEqual(await scoped(['peer']),[],'removing the reporting credential must not restore an older peer amount');
  assert.deepEqual(markers(),[['peer',day+'T00:00:00.000Z','partial',receive(7),null]]);
  report.onSummary = undefined;
  report.amount = '0';
  await collect('peer',10,day);
  assert.deepEqual(await scoped(['peer']),[['peer','0']]);
  const fromBackfill = await queryMetrics(DB,{connectionId:'peer',history:true,limit:50});
  assert.ok(fromBackfill.some(r=>r.metricId===metricId && r.value==='0' && r.observedAt===receive(10)),
    'an unchanged amount from history must archive a fresh receipt after an omission');
});

test('conflicting exact totals for one credential and receipt withhold the payer day until a newer complete receipt', async t => {
  using sql = new DatabaseSync(':memory:');
  const {DB,collect,scoped,report,markers} = await billingFixture(t,sql);
  const first = '5.00000000000000001';
  const second = '5.00000000000000002';
  report.amount = first;
  await collect('peer',1);
  await collect('first',2);
  report.amount = first + '0';
  await collect('first',2,day);
  report.amount = second;
  await collect('other',2);
  assert.deepEqual(markers(),[]);

  report.onSummary = () => sql.exec("UPDATE connections SET status='paused' WHERE id='first'");
  await collect('first',2);
  report.onSummary = () => sql.exec("UPDATE connection_backfills SET status='canceled' WHERE connection_id='first'");
  await collect('first',2,day);
  assert.deepEqual(markers(),[]);

  report.onSummary = undefined;
  await collect('first',2,day);
  assert.deepEqual(await scoped(['first','peer','other']),[['other',second]]);
  const visible = async (id: string, raw = false) => (await queryMetrics(DB,{connectionId:id,history:true,limit:50,
    includeSupersededEvidence:raw})).filter(r => r.metricId === metricId);
  assert.deepEqual(await visible('first'),[]);
  assert.deepEqual(await visible('peer'),[]);
  assert.ok((await visible('first',true)).some(r => r.value === first && r.observedAt === receive(2)));
  assert.deepEqual(await loadConnectionCostRecords(DB,'first'),[]);
  assert.deepEqual(markers(),[['first',day+'T00:00:00.000Z','unknown',receive(2),null]]);

  report.amount = first;
  await collect('first',2);
  assert.deepEqual(await scoped(['first']),[]);
  await DB.batch([preserveBillingDayMarkers(DB,'first'),DB.prepare('DELETE FROM connections WHERE id=?').bind('first')]);
  assert.deepEqual(await scoped(['peer']),[]);
  assert.deepEqual(markers(),[['peer',day+'T00:00:00.000Z','unknown',receive(2),null]]);
  report.amount = '0';
  await collect('peer',3);
  assert.deepEqual(await scoped(['peer']),[['peer','0']]);
  assert.deepEqual((await visible('peer')).map(r => r.value),['0']);

  report.amount = '1';
  await collect('peer',3);
  assert.deepEqual(await scoped(['peer']),[]);
  await collect('peer',4,day);
  assert.deepEqual(await scoped(['peer']),[['peer','1']]);
});

test('personal absence lookups use sparse payer and resource indexes', () => {
  using sql = new DatabaseSync(':memory:');
  d1(sql);
  const plan = (query: string) => sql.prepare('EXPLAIN QUERY PLAN ' + query).all().map(row => row.detail).join('\n');
  assert.match(plan(`SELECT * FROM cost_records m WHERE ${activeGitHubPersonalLedgerDay()}`),/SEARCH absent USING INDEX cost_records_github_personal_absence_payer/);
  assert.match(plan(`SELECT * FROM cost_records WHERE connection_id='first' AND mapping_version='github/personal-absence'
    AND charge_period_start BETWEEN '2026-11-01' AND '2026-11-30'`),/SEARCH cost_records USING INDEX cost_records_github_personal_absence_days/);
  assert.match(plan(`SELECT * FROM observations m WHERE ${activeGitHubPersonalDay()}`),/SEARCH absent USING INDEX cost_records_github_personal_absence_resource/);
});

test('same-time GitHub partial evidence takes precedence over empty evidence in collection and transfer',async t => {
  using sql = new DatabaseSync(':memory:');
  const {DB,collect,report,markers} = await billingFixture(t,sql);
  report.amount = undefined;
  await collect('first',1);
  await collect('peer',1);
  report.amount = null;
  await collect('first',1,day);
  assert.equal(markers()[0]?.[2],'partial');
  report.amount = undefined;
  await collect('first',1);
  assert.equal(markers()[0]?.[2],'partial');
  await DB.batch([preserveBillingDayMarkers(DB,'first'),DB.prepare('DELETE FROM connections WHERE id=?').bind('first')]);
  assert.deepEqual(markers(),[['peer',day+'T00:00:00.000Z','partial',receive(1),null]]);
});

test('GitHub moves a newer conflict to a sibling with absence-only evidence for the payer day',async t => {
  using sql = new DatabaseSync(':memory:');
  const {DB,collect,report,markers} = await billingFixture(t,sql);
  report.amount = undefined;
  await collect('peer',1);
  report.amount = '5';
  await collect('first',2);
  report.amount = '6';
  await collect('first',2);
  await DB.batch([preserveBillingDayMarkers(DB,'first'),DB.prepare('DELETE FROM connections WHERE id=?').bind('first')]);
  assert.deepEqual(markers().map(row=>[row[0],row[3]]).sort(),[['peer',receive(1)],['peer',receive(2)]]);
});

test('selected normal GitHub collections reserve the exact previous-day receipt, including observed zero', async t => {
  using sql = new DatabaseSync(':memory:');
  const f = await billingFixture(t,sql);
  sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='first'");
  const pending = () => sql.prepare('SELECT pending_day,pending_at,pending_reported_cost FROM cost_anomaly_progress WHERE pending_token IS NOT NULL').all().map(Object.values);
  f.report.amount = '0';
  await f.collect('first',1,day);
  assert.deepEqual(pending(),[]);
  await f.collect('peer',2);
  assert.deepEqual(pending(),[]);
  await f.collect('first',3);
  assert.deepEqual(pending(),[[day,receive(3),'0']]);
  sql.exec('DELETE FROM cost_anomaly_progress');
  f.report.amount = '3';
  await f.collect('first',3);
  assert.deepEqual(pending(),[]);
  await f.collect('first',4);
  assert.deepEqual(pending(),[[day,receive(4),'3']]);
  sql.exec('DELETE FROM cost_anomaly_progress');
  f.report.amount = '-1';
  await f.collect('first',5);
  assert.deepEqual(pending(),[]);
  f.report.amount = undefined;
  await f.collect('first',6);
  assert.deepEqual(pending(),[]);
});

test('GitHub keeps a delayed normal receipt as evidence and rejects generation or lease changes before recording work',async t => {
  using sql = new DatabaseSync(':memory:');
  const f = await billingFixture(t,sql);
  sql.exec("UPDATE cost_anomaly_notification_settings SET github_connection_id='first'");
  await f.collect('first','2026-11-25T00:00:00.000Z');
  assert.deepEqual(f.sourceRows(),[['first','5']]);
  const markers = () => sql.prepare("SELECT pending_day FROM cost_anomaly_progress WHERE connection_id='first'").all();
  assert.deepEqual(markers(),[]);
  for (const update of ["status='paused'","lease_token='replacement'","generation=generation+1"]) {
    sql.exec('DELETE FROM cost_records');
    f.report.onSummary = () => sql.exec("UPDATE connections SET "+update+" WHERE id='first'");
    await f.collect('first',6);
    assert.deepEqual(markers(),[],update);
  }
});
