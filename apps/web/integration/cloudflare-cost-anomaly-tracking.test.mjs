import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { encryptCredentials } from '../../../packages/core/src/security.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const workspace = fileURLToPath(new URL('..',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const chargeDay = '2026-11-21';
const automaticChargeDay = '2026-11-24';
const failedAutomaticDay = '2026-11-25';
const fixtureNow = '2026-11-22T14:00:00.000Z';
const cycleStart = '2026-11-01T00:00:00.000Z';
const workers = 'cloudflare.daily_workers_billed_usage_cost';
const baseline = '2';
const spike = '17.125000000000000001';
const selected = {id:'cf100000-0000-4000-8000-000000000001',label:'Tracked Cloudflare fixture',
  accountId:'a'.repeat(32),apiKey:'fixture-cloudflare-primary'};
const other = {id:'cf100000-0000-4000-8000-000000000002',label:'Untracked Cloudflare fixture',
  accountId:'b'.repeat(32),apiKey:'fixture-cloudflare-secondary'};

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./'+basename(entrypoint))};
    import {AsyncLocalStorage} from 'node:async_hooks';
    const fixtureBindings = new AsyncLocalStorage();
    const RealDate = Date;
    let now = RealDate.parse(${JSON.stringify(fixtureNow)});
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    // Refresh the test clock for each dispatch so queue and HTTP events agree
    // even if the harness puts them in different isolates.
    const clocked = handler => async (event,env,ctx) => {
      now = await env.DB.prepare('SELECT at_ms FROM fixture_clock').first('at_ms');
      const outcome = await fixtureBindings.run(env.DB,()=>worker[handler](event,env,ctx));
      if (handler === 'queue') {
        for (const {body} of event.messages) {
          await env.DB.prepare('INSERT INTO fixture_finished_jobs VALUES (?,?)').bind(body.connectionId,body.observedAt).run();
        }
      }
      return outcome;
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue'),scheduled:clocked('scheduled')};

    const accounts = new Map(${JSON.stringify([selected,other].map(({apiKey,accountId}) => ['Bearer '+apiKey,accountId]))});
    const recordRequest = (accountId,kind) => fixtureBindings.getStore().prepare('INSERT INTO fixture_requests VALUES (?,?)')
      .bind(accountId,kind).run();
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const accountId = accounts.get(request.headers.get('authorization'));
      const dayMs = 86_400_000;
      if (url.origin !== 'https://api.cloudflare.com' || !accountId) throw new Error('Unexpected upstream request in Cloudflare fixture');
      if (request.method === 'POST' && url.pathname === '/client/v4/graphql') {
        const {variables} = await request.json();
        if (variables.accountId !== accountId) throw new Error('Unexpected GraphQL account');
        await recordRequest(accountId,'analytics');
        return Response.json({data:{viewer:{accounts:[{accountTag:accountId,workers:[],d1:[],r2:[],kv:[]}]}}});
      }
      if (request.method === 'GET' && url.pathname === '/client/v4/accounts/'+accountId+'/d1/database') {
        await recordRequest(accountId,'inventory');
        return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}});
      }
      if (request.method !== 'GET' || url.pathname !== '/client/v4/accounts/'+accountId+'/billable-usage') {
        throw new Error('Unexpected Cloudflare billing path');
      }
      const to = url.searchParams.get('to');
      if (!url.search) {
        await recordRequest(accountId,'snapshot-billing');
        return Response.json({success:true,errors:[],result:[{
          BillingAccountId:accountId,BillingCurrency:'USD',BillingPeriodStart:${JSON.stringify(cycleStart)},
          ChargeCategory:'Usage',ServiceName:'Workers',BilledCost:'3.25'
        }]});
      }
      const end = RealDate.parse(to + 'T00:00:00.000Z');
      const start = end - dayMs;
      const date = new RealDate(start).toISOString().slice(0,10);
      if (!['2026-11-20','2026-11-21','2026-11-22','2026-11-23',${JSON.stringify(automaticChargeDay)},${JSON.stringify(failedAutomaticDay)}].includes(date) ||
          url.searchParams.get('from') !== new RealDate(start - 31*dayMs).toISOString().slice(0,10)) {
        throw new Error('Unexpected Cloudflare history window');
      }
      await recordRequest(accountId,'dated-billing');
      if (date === ${JSON.stringify(failedAutomaticDay)}) return new Response(null,{status:503});
      const row = {
        BillingAccountId:accountId, BillingCurrency:'USD', BillingPeriodStart:${JSON.stringify(cycleStart)},
        ChargeCategory:'Usage', ServiceName:'Workers',
        ChargePeriodStart:new RealDate(start).toISOString(), ChargePeriodEnd:new RealDate(end).toISOString()
      };
      const amount = [${JSON.stringify(chargeDay)},${JSON.stringify(automaticChargeDay)}].includes(date)
        ? ${JSON.stringify(spike)} : ${JSON.stringify(baseline)};
      return new Response('{"success":true,"errors":[],"result":[' + JSON.stringify(row).slice(0,-1) +
        ',"BilledCost":' + amount + '}]}',{headers:{'content-type':'application/json'}});
    };
  `;
}

test('Cloudflare history, automatic billing and Cron track only the selected account', {timeout:60_000}, async () => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-cloudflare-anomaly-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const fixture = join(bundle,'upstream-fixture.mjs');
  await cp(dirname(built),bundle,{recursive:true});
  await writeFile(fixture,workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({
    root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}}]
  });
  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const {DB} = await worker.getEnv();
    for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_clock (at_ms INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_requests (account_id TEXT NOT NULL,kind TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_finished_jobs (connection_id TEXT NOT NULL,observed_at TEXT NOT NULL)')
    ]);
    await DB.prepare('INSERT INTO fixture_clock VALUES (?)').bind(Date.parse(fixtureNow)).run();
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const browser = path => request(path,{headers:{cookie,accept:'text/html'}});
    const action = async (path,fields) => {
      const response = await request(path,{method:'POST',headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},
        body:new URLSearchParams(fields)});
      assert.equal(response.status,200);
      const outcome = await response.json();
      assert.equal(outcome.type,'success',JSON.stringify(outcome));
    };

    const seedConnection = DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'cloudflare',?,'connected',?,?)`);
    const saveCredentials = DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)');
    for (const {id,label,accountId,apiKey} of [selected,other]) {
      await DB.batch([seedConnection.bind(id,label,cycleStart,Date.parse('2027-01-01T00:00:00.000Z')),
        saveCredentials.bind(id,await encryptCredentials(encryptionKey,id,{accountId,apiKey}))]);
    }
    const payer = await accountKey('cloudflare',selected.accountId);
    const seedReceipt = DB.prepare(`INSERT INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)`);
    await DB.batch(Array.from({length:14},(_,index)=>seedReceipt.bind(selected.id,
      '2026-11-' + String(index+7).padStart(2,'0'),'2026-11-21T12:00:00.000Z',payer,
      JSON.stringify([['USD',workers,baseline,cycleStart,false]]))));

    const rules = await browser('/alerts/rules');
    assert.equal(rules.status,200);
    assert.match(await rules.text(),/name="cloudflareConnection"/);
    await action('/alerts/rules?/saveCloudflareAnomaly',{cloudflareConnection:selected.id});
    assert.equal(await DB.prepare('SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1').first('enabled'),0);

    const readReceipt = (id,date) => DB.prepare(`SELECT billing_account_key AS payer,charges,observed_at AS observedAt
      FROM cloudflare_daily_billing_receipts WHERE connection_id=? AND charge_date=?`).bind(id,date).first();
    const importDay = async (id,date,amount) => {
      await action('/connections/'+id+'?/history',{from:date,to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(id);
      let latest;
      for (let attempt=0;attempt<60;attempt++) {
        latest = await progress.first();
        if (latest?.status !== 'pending') break;
        await delay(100);
      }
      assert.deepEqual(latest,{status:'completed',last_error:null});
      const receipt = await readReceipt(id,date);
      assert.deepEqual(JSON.parse(receipt.charges),[['USD',workers,amount,cycleStart,false]]);
      return receipt;
    };
    const pending = () => DB.prepare(`SELECT connection_id,pending_day FROM cost_anomaly_progress
      WHERE pending_day IS NOT NULL ORDER BY connection_id`).all().then(result=>result.results);
    const incidentRows = () => DB.prepare(`SELECT id,connection_id,currency,opened_day,opening_assessment,healthy_days,acknowledged_at,
      resolved_day,resolved_at FROM cost_anomaly_incidents ORDER BY opened_day,id`).all().then(result=>result.results);
    const runCron = async scheduledTime => {
      const result = await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(scheduledTime)});
      assert.equal(result.outcome,'ok');
    };

    await importDay(selected.id,'2026-11-20',baseline);
    await importDay(other.id,chargeDay,spike);
    assert.deepEqual(await pending(),[]);
    const candidate = await importDay(selected.id,chargeDay,spike);
    assert.equal(candidate.payer,payer);
    assert.equal(candidate.observedAt,fixtureNow);
    assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:chargeDay}]);
    assert.deepEqual(await incidentRows(),[]);

    await runCron(fixtureNow);
    const [incident,...duplicates] = await incidentRows();
    assert.ok(incident,'Cron opens the incident from the pending billing receipt');
    assert.equal(duplicates.length,0);
    assert.equal(incident.connection_id,selected.id);
    assert.equal(incident.currency,'USD');
    assert.equal(incident.opened_day,chargeDay);
    const assessment = JSON.parse(incident.opening_assessment);
    assert.deepEqual([assessment.kind,assessment.expected,assessment.observed],['spike',baseline,spike]);
    assert.deepEqual(await pending(),[]);
    await runCron(fixtureNow);
    assert.deepEqual((await incidentRows()).map(row=>row.id),[incident.id]);

    const incidentRow = async () => {
      const page = await browser('/costs');
      assert.equal(page.status,200);
      const row = (await page.text()).match(new RegExp('<tr\\b[^>]*id="cost-anomaly-'+incident.id+'"[^>]*>[\\s\\S]*?<\\/tr>'))?.[0];
      assert.ok(row,'the incident renders on Costs');
      return row;
    };
    const review = '/costs?cloudflareAnomaly=1&cloudflareConnection='+selected.id+'&cloudflareDate='+chargeDay+'#cloudflare-cost-anomaly-title';
    assert.ok((await incidentRow()).includes(review.replaceAll('&','&amp;')),'the incident links to its dated evidence');
    const reviewPage = await browser(review);
    assert.equal(reviewPage.status,200);
    assert.match(await reviewPage.text(),/data-cloudflare-anomaly-state="assessed"/);
    await action('/costs?/acknowledgeAnomaly&incident='+incident.id,{id:incident.id});
    assert.equal((await incidentRows())[0].acknowledged_at,fixtureNow);
    assert.match(await incidentRow(),/>Acknowledged<\/span>/);

    for (const [index,date] of ['2026-11-22','2026-11-23'].entries()) {
      const nextClock = '2026-11-'+(23+index)+'T14:00:00.000Z';
      await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(nextClock)).run();
      await importDay(selected.id,date,baseline);
      assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:date}]);
      await runCron(nextClock);
      const rows = await incidentRows();
      assert.equal(rows.length,1);
      assert.equal(rows[0].id,incident.id);
      assert.equal(rows[0].healthy_days,index+1);
      assert.equal(rows[0].resolved_day,index ? date : null);
      assert.equal(rows[0].resolved_at,index ? nextClock : null);
    }

    const normalSnapshot = async (at) => {
      await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at)).run();
      await action('/connections?/collect',{connectionId:selected.id});
      const finished = DB.prepare('SELECT 1 FROM fixture_finished_jobs WHERE connection_id=? AND observed_at=?').bind(selected.id,at);
      let completed;
      for (let attempt=0;attempt<80;attempt++) {
        completed = await finished.first();
        if (completed) break;
        await delay(100);
      }
      assert.ok(completed,'normal Cloudflare queue job completed');
      const normal = await DB.prepare(`SELECT status,last_error,last_collected_at,collection_sources,retry_not_before
        FROM connections WHERE id=?`).bind(selected.id).first();
      assert.deepEqual([normal.status,normal.last_error,normal.last_collected_at,normal.retry_not_before],['connected',null,at,0]);
      assert.deepEqual(JSON.parse(normal.collection_sources),[
        {id:'inventory',status:'no_data'},{id:'analytics',status:'no_data'},{id:'billing',status:'available'}
      ]);
      assert.equal(await DB.prepare('SELECT value FROM metric_current WHERE connection_id=? AND metric_id=?')
        .bind(selected.id,'cloudflare.workers_billed_usage_cost').first('value'),'3.25');
    };
    const requests = async () => Object.fromEntries((await DB.prepare(`SELECT kind,count(*) AS count FROM fixture_requests
      WHERE account_id=? GROUP BY kind`).bind(selected.accountId).all()).results.map(({kind,count})=>[kind,count]));
    const normalRequests = ({inventory,analytics,...counts}) =>
      [inventory ?? 0,analytics ?? 0,counts['snapshot-billing'] ?? 0,counts['dated-billing'] ?? 0];
    const startCounts = normalRequests(await requests());

    await normalSnapshot('2026-11-25T06:00:00.000Z');
    assert.deepEqual(normalRequests(await requests()),startCounts.map((count,index)=>count+Number(index!==3)));
    assert.equal(await readReceipt(selected.id,automaticChargeDay),null);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM cloudflare_daily_billing_run').first('count'),0);

    await action('/alerts/rules?/saveCloudflareAnomaly',{
      cloudflareConnection:selected.id,cloudflareDailyBillingField:'1',cloudflareDailyBilling:'on'
    });
    const automaticAt = '2026-11-25T06:10:00.000Z';
    await normalSnapshot(automaticAt);
    assert.deepEqual(normalRequests(await requests()),startCounts.map((count,index)=>count+(index===3?1:2)));
    const autoReceipt = await readReceipt(selected.id,automaticChargeDay);
    assert.equal(autoReceipt.payer,payer);
    assert.equal(autoReceipt.observedAt,automaticAt);
    assert.deepEqual(JSON.parse(autoReceipt.charges),[['USD',workers,spike,cycleStart,false]]);
    assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:automaticChargeDay}]);
    const run = () => DB.prepare(`SELECT connection_id,charge_date,finished_at,state
      FROM cloudflare_daily_billing_run WHERE id=1`).first();
    const firstAttempt = await run();
    assert.equal(firstAttempt.connection_id,selected.id);
    assert.equal(firstAttempt.charge_date,automaticChargeDay);
    assert.ok(firstAttempt.finished_at);
    assert.equal(firstAttempt.state,'recorded');

    await normalSnapshot('2026-11-25T06:20:00.000Z');
    assert.deepEqual(normalRequests(await requests()),startCounts.map((count,index)=>count+(index===3?1:3)));
    assert.deepEqual(await run(),firstAttempt);
    await runCron('2026-11-25T06:20:00.000Z');
    const autoIncidents = (await incidentRows()).filter(row=>row.opened_day===automaticChargeDay);
    assert.equal(autoIncidents.length,1);
    assert.equal(JSON.parse(autoIncidents[0].opening_assessment).observed,spike);

    await normalSnapshot('2026-11-26T05:50:00.000Z');
    assert.deepEqual(normalRequests(await requests()),startCounts.map((count,index)=>count+(index===3?1:4)));
    assert.deepEqual(await run(),firstAttempt);
    await normalSnapshot('2026-11-26T06:00:00.000Z');
    assert.deepEqual(normalRequests(await requests()),startCounts.map((count,index)=>count+(index===3?2:5)));
    assert.equal(await readReceipt(selected.id,failedAutomaticDay),null);
    const failedAttempt = await run();
    assert.equal(failedAttempt.charge_date,failedAutomaticDay);
    assert.ok(failedAttempt.finished_at);
    assert.equal(failedAttempt.state,'failed');
    assert.deepEqual(await pending(),[]);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM notification_outbox').first('count'),0);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
