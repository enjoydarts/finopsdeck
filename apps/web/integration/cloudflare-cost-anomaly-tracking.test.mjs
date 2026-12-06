import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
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
const scopeText = html => html.replaceAll(/<!--[\s\S]*?-->/g,'');
const chargeDay = '2026-11-21';
const automaticChargeDay = '2026-11-24';
const failedAutomaticDay = '2026-11-25';
const fixtureNow = '2026-11-22T14:00:00.000Z';
const fixtureEnd = Date.parse('2027-01-01T00:00:00.000Z');
const cycleStart = '2026-11-01T00:00:00.000Z';
const workers = 'cloudflare.daily_workers_billed_usage_cost';
const r2 = 'cloudflare.daily_r2_billed_usage_cost';
const d1 = 'cloudflare.daily_d1_billed_usage_cost';
const accountMetric = 'cloudflare.daily_billed_usage_cost';
const baseline = '2';
const accountOpeningWorkers = '27.125000000000000001';
const automaticWorkersSpike = '23.125000000000000001';
const automaticR2Spike = '17';
const slackEndpoint = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/local-test-endpoint';
const baselineCharges = [['Workers',baseline],['R2','1'],['D1','40']];
const adjustmentDay = '2026-11-30';
const disjointDay = '2026-12-01';
const laterCycle = '2026-11-15T00:00:00.000Z';
const renamedZone = '1'.repeat(32);
const unnamedZone = '2'.repeat(32);
const anomalyZone = 'c'.repeat(32);
const shortHistoryZone = 'd'.repeat(32);
const zoneAnomalyDay = '2026-11-19';
const zoneAnomalyAmount = '24.125000000000000001';
const anomalyBaselineZoneTag = {ZoneId:anomalyZone,ZoneName:'old-zone.example'};
const shortHistoryZoneTag = {ZoneId:shortHistoryZone,ZoneName:'short-history.example'};
const invalidZoneTag = {ZoneId:'invalid-zone',ZoneName:'invalid-zone.example'};
const zoneHistoryCharges = Object.fromEntries([
  ...['2026-11-11','2026-11-12','2026-11-13','2026-11-14','2026-11-15','2026-11-16'].map(date=>[date,[
    ['Workers','4',cycleStart,false,anomalyBaselineZoneTag],['R2','4',cycleStart,false,shortHistoryZoneTag],
    ['D1','2',cycleStart,false,invalidZoneTag]
  ]]),
  // The explicit zero makes seven samples for one zone. The next day has no attributed charges.
  ['2026-11-17',[['Workers','0',cycleStart,false,anomalyBaselineZoneTag],['D1','2',cycleStart,false,invalidZoneTag]]],
  ['2026-11-18',[['D1','2',cycleStart,false,invalidZoneTag]]],
  [zoneAnomalyDay,[['Workers',zoneAnomalyAmount,cycleStart,false,{ZoneId:anomalyZone.toUpperCase(),ZoneName:'updated-zone.example'}],
    ['R2','24',cycleStart,false,shortHistoryZoneTag],['D1','30',cycleStart,false,invalidZoneTag]]]
]);
const zoneMetric = 'cloudflare.daily_zone_billed_usage_cost';
const trackedZone = {ZoneId:'e'.repeat(32),ZoneName:'tracked.example'};
const peerZone = {ZoneId:'f'.repeat(32),ZoneName:'peer.example'};
const thirdZone = {ZoneId:'a1'.repeat(16),ZoneName:'d1.example'};
const trackedZoneCycle = '2026-12-01T00:00:00.000Z';
const trackedZoneSpikeDay = '2026-12-09';
const trackedZoneOnlyDay = '2026-12-14';
const zoneAndProductDay = '2026-12-15';
const trackedZoneSpike = '36.125000000000000001';
const peerZoneSpike = '29.875000000000000001';
const trackedCharges = (zoneAmount,workersResidual,peerAmount='16',r2Residual='14') => [
  ...(zoneAmount === null ? [] : [['Workers',zoneAmount,trackedZoneCycle,false,trackedZone]]),
  ['Workers',workersResidual,trackedZoneCycle],['R2',peerAmount,trackedZoneCycle,false,peerZone],
  ['R2',r2Residual,trackedZoneCycle],['D1','2',trackedZoneCycle,false,thirdZone],['D1','38',trackedZoneCycle]
];
const trackedZoneCharges = {
  [trackedZoneSpikeDay]:trackedCharges(trackedZoneSpike,'36'),
  '2026-12-10':trackedCharges('3','7'),
  '2026-12-11':trackedCharges(null,'10'),
  '2026-12-12':trackedCharges('0','10'),
  '2026-12-13':trackedCharges('4','6'),
  // Both zones spike with no change in their product totals or the account total.
  [trackedZoneOnlyDay]:trackedCharges('9','1',peerZoneSpike,'0.124999999999999999'),
  // Workers and the D1-attributed zone spike while the account total stays at CAD 80.
  [zoneAndProductDay]:[
    ['Workers','4',trackedZoneCycle,false,trackedZone],['Workers','26',trackedZoneCycle],
    ['R2','16',trackedZoneCycle,false,peerZone],['R2','4',trackedZoneCycle],
    ['D1','8',trackedZoneCycle,false,thirdZone],['D1','22',trackedZoneCycle]
  ]
};
const datedZoneTags = {
  '2026-11-20':[{ZoneId:renamedZone,ZoneName:'old.example'},{ZoneId:unnamedZone}],
  [chargeDay]:[{ZoneId:renamedZone,ZoneName:'billing.example'},
    {ZoneId:'invalid-zone',ZoneName:'unverified.example'},{ZoneId:unnamedZone}]
};
const datedCharges = {
  '2026-11-20':baselineCharges,
  [chargeDay]:[['Workers',accountOpeningWorkers],['R2','1'],['D1','40']],
  '2026-11-22':baselineCharges,
  '2026-11-23':baselineCharges,
  // Both products spike while the account stays at $43. Workers rises by
  // $21.125… and R2 by $16, even though R2 has the larger percentage increase.
  [automaticChargeDay]:[['Workers',automaticWorkersSpike],['R2',automaticR2Spike],['D1','2.874999999999999999']],
  '2026-11-26':baselineCharges,
  '2026-11-27':[['Workers',baseline],['D1','40']],
  '2026-11-28':baselineCharges,
  '2026-11-29':[['Workers',baseline],['R2','0'],['D1','40']],
  [adjustmentDay]:[['Workers',accountOpeningWorkers],['R2','1'],['D1','39',cycleStart,true]],
  [disjointDay]:[['Workers',baseline],['R2','23'],['D1','40',laterCycle]]
};
const productMetrics = {Workers:workers,R2:r2,D1:d1};
const receiptCharges = (charges,productOnly=false) => charges.map(([label,amount,anchor=cycleStart,adjustment=false]) =>
  productOnly
    ? ['USD',productMetrics[label],null,anchor,adjustment,amount]
    : ['USD',productMetrics[label],amount,anchor,adjustment]);
const selected = {id:'cf100000-0000-4000-8000-000000000001',label:'Tracked Cloudflare fixture',
  accountId:'a'.repeat(32),apiKey:'fixture-cloudflare-primary'};
const other = {id:'cf100000-0000-4000-8000-000000000002',label:'Untracked Cloudflare fixture',
  accountId:'b'.repeat(32),apiKey:'fixture-cloudflare-secondary'};
const budgetOnly = {id:'cf100000-0000-4000-8000-000000000003',label:'Cloudflare budget fixture',
  accountId:'9'.repeat(32),apiKey:'fixture-cloudflare-budget'};
const budgetDay = '2026-12-16';
const subscriptionIds = Object.fromEntries([selected,other,budgetOnly].map(({accountId}) =>
  [accountId,'fixture-paygo-'+accountId.slice(0,8)]));
const selectedScope = createHash('sha256').update(JSON.stringify(['cloudflare',subscriptionIds[selected.accountId]])).digest('hex');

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
    const databasesWithClock = new WeakSet();
    // Refresh the test clock for each dispatch so queue and HTTP events agree
    // even if the harness puts them in different isolates.
    const clocked = handler => async (event,env,ctx) => {
      const db = env.DB;
      if (!databasesWithClock.has(db)) {
        const prepare = db.prepare.bind(db);
        db.prepare = sql => prepare(sql.includes('INSERT INTO utc_forecast_samples') ? sql.replaceAll(
          "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
          "(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',at_ms/1000.0,'unixepoch') FROM fixture_clock)"
        ) : sql);
        databasesWithClock.add(db);
      }
      now = await env.DB.prepare('SELECT at_ms FROM fixture_clock').first('at_ms');
      const outcome = await fixtureBindings.run(env.DB,()=>worker[handler](event,env,ctx));
      if (handler === 'queue') {
        for (const {body} of event.messages) {
          await env.DB.prepare('INSERT INTO fixture_finished_jobs VALUES (?,?,?)')
            .bind(body.connectionId,body.observedAt,body.historyDate ?? null).run();
        }
      }
      return outcome;
    };
    export default {...worker,fetch:clocked('fetch'),queue:clocked('queue'),scheduled:clocked('scheduled')};

    const accounts = new Map(${JSON.stringify([selected,other,budgetOnly].map(({apiKey,accountId}) => ['Bearer '+apiKey,accountId]))});
    const subscriptionIds = ${JSON.stringify(subscriptionIds)};
    const dailyCharges = ${JSON.stringify(datedCharges)};
    const dailyZoneTags = ${JSON.stringify(datedZoneTags)};
    const zoneHistoryCharges = ${JSON.stringify(zoneHistoryCharges)};
    const trackedZoneCharges = ${JSON.stringify(trackedZoneCharges)};
    const recordRequest = (accountId,kind) => fixtureBindings.getStore().prepare('INSERT INTO fixture_requests VALUES (?,?)')
      .bind(accountId,kind).run();
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      if (request.method === 'POST' && url.href === ${JSON.stringify(slackEndpoint)}) {
        const {text} = await request.json();
        await fixtureBindings.getStore().prepare('INSERT INTO fixture_deliveries VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      const accountId = accounts.get(request.headers.get('authorization'));
      const dayMs = 86_400_000;
      if (url.origin !== 'https://api.cloudflare.com' || !accountId) throw new Error('Unexpected upstream request in Cloudflare fixture');
      if (request.method === 'POST' && url.pathname === '/client/v4/graphql') {
        const {operationName,variables} = await request.json();
        if (variables.accountId !== accountId) throw new Error('Unexpected GraphQL account');
        if (operationName === 'R2Bandwidth') {
          await recordRequest(accountId,'r2-bandwidth');
          return Response.json({data:{viewer:{accounts:[{accountTag:accountId,bandwidth:[]}]}}});
        }
        if (operationName !== 'AccountUsage') throw new Error('Unexpected GraphQL operation');
        await recordRequest(accountId,'analytics');
        return Response.json({data:{viewer:{accounts:[{accountTag:accountId,workers:[],d1:[],r2:[],kv:[]}]}}});
      }
      if (request.method === 'GET' && url.pathname === '/client/v4/accounts/'+accountId+'/d1/database') {
        await recordRequest(accountId,'inventory');
        return Response.json({success:true,errors:[],result:[],result_info:{page:1,per_page:100,total_count:0}});
      }
      if (request.method === 'GET' && url.pathname === '/client/v4/accounts/'+accountId+'/r2/metrics') {
        await recordRequest(accountId,'r2-storage');
        return Response.json({success:true,errors:[],result:{}});
      }
      if (request.method === 'GET' && url.pathname === '/client/v4/accounts/'+accountId+'/billable-usage/info' && !url.search) {
        await recordRequest(accountId,'billing-info');
        return Response.json({success:true,errors:[],result:{covered:true,subscriptions:[{
          id:subscriptionIds[accountId],billing_cycle_anchor_timestamp:'2026-01-01T00:00:00Z',start_timestamp:'2026-01-01T00:00:00Z'
        }]}});
      }
      if (request.method !== 'GET' || url.pathname !== '/client/v4/accounts/'+accountId+'/billable-usage') {
        throw new Error('Unexpected Cloudflare billing path');
      }
      const to = url.searchParams.get('to');
      if (!url.search) {
        await recordRequest(accountId,'snapshot-billing');
        const rows = [{
          BillingAccountId:accountId,BillingCurrency:'USD',BillingPeriodStart:${JSON.stringify(cycleStart)},
          ChargeCategory:'Usage',ServiceName:'Workers',BilledCost:'3.25'
        }];
        const r2Mode = await fixtureBindings.getStore().prepare('SELECT mode FROM fixture_r2_billing').first('mode');
        if (r2Mode && accountId === ${JSON.stringify(selected.accountId)}) {
          const meter = {...rows[0],ServiceFamilyName:'R2',ServiceName:'R2 Standard Class A Operations',
            SubscriptionId:subscriptionIds[accountId],ConsumedUnit:'requests',ConsumedQuantity:38,BilledCost:0,
            ChargePeriodStart:${JSON.stringify(cycleStart)},ChargePeriodEnd:'2026-11-19T00:00:00.000Z'};
          rows.push(meter,{...meter,ServiceName:'R2 Standard Class B Operations',ConsumedQuantity:0});
          if (r2Mode === 'ambiguous') rows.push({...meter,ConsumedUnit:'GB-month'});
          if (r2Mode === 'cost-duplicate') {
            rows[1].BilledCost = 1.125;
            rows.push({...rows[1]});
          }
        }
        return Response.json({success:true,errors:[],result:rows});
      }
      const end = RealDate.parse(to + 'T00:00:00.000Z');
      const start = end - dayMs;
      const date = new RealDate(start).toISOString().slice(0,10);
      const zoneHistory = accountId === ${JSON.stringify(other.accountId)} ? zoneHistoryCharges[date] : trackedZoneCharges[date];
      let charges = zoneHistory ?? dailyCharges[date];
      if (accountId === ${JSON.stringify(selected.accountId)} && date === '2026-12-19') {
        const mode = await fixtureBindings.getStore().prepare('SELECT mode FROM fixture_r2_billing').first('mode');
        charges = [['R2','1.125','2026-12-01T00:00:00.000Z'],['Workers','0','2026-12-01T00:00:00.000Z']];
        if (mode === 'cost-duplicate') charges.push(charges[0]);
      }
      if (accountId === ${JSON.stringify(budgetOnly.accountId)} && date === ${JSON.stringify(budgetDay)}) {
        const fixtureAmount = await fixtureBindings.getStore().prepare('SELECT amount FROM fixture_budget_billed_cost').first('amount');
        charges = fixtureAmount === null ? [] : [
          ['Workers',fixtureAmount,${JSON.stringify(trackedZoneCycle)},fixtureAmount.startsWith('-')]
        ];
      }
      if ((!charges && date !== ${JSON.stringify(failedAutomaticDay)}) ||
          url.searchParams.get('from') !== new RealDate(start - 31*dayMs).toISOString().slice(0,10)) {
        throw new Error('Unexpected Cloudflare history window');
      }
      await recordRequest(accountId,'dated-billing');
      if (date === ${JSON.stringify(failedAutomaticDay)}) return new Response(null,{status:503});
      const rows = charges.map(([service,amount,anchor=${JSON.stringify(cycleStart)},adjustment,zoneTag],index) => {
        const row = {
          BillingAccountId:accountId, BillingCurrency:zoneHistory ? 'CAD' : 'USD', BillingPeriodStart:anchor,
          SubscriptionId:subscriptionIds[accountId], ChargeCategory:'Usage', ServiceName:service,
          ChargePeriodStart:new RealDate(start).toISOString(), ChargePeriodEnd:new RealDate(end).toISOString(),
          ...(zoneTag ?? dailyZoneTags[date]?.[index])
        };
        if (adjustment) row.ChargeClass = 'Correction';
        // Emit JSON numbers without rounding the decimal fixture amounts.
        return JSON.stringify(row).slice(0,-1) + ',"BilledCost":' + amount + '}';
      });
      return new Response('{"success":true,"errors":[],"result":[' + rows.join(',') + ']}',
        {headers:{'content-type':'application/json'}});
    };
  `;
}

test('Cloudflare history, automatic billing and Cron track incidents for the selected connection', {timeout:60_000}, async t => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-cloudflare-anomaly-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  const fixture = join(bundle,'upstream-fixture.mjs');
  await cp(dirname(built),bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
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
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_finished_jobs (connection_id TEXT NOT NULL,observed_at TEXT NOT NULL,history_date TEXT)'),
      DB.prepare('CREATE TABLE fixture_budget_billed_cost (amount TEXT)'),
      DB.prepare('CREATE TABLE fixture_r2_billing (mode TEXT NOT NULL)')
    ]);
    await DB.prepare('INSERT INTO fixture_clock VALUES (?)').bind(Date.parse(fixtureNow)).run();
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    // Keep the setup session valid while the fixture clock advances over billing days.
    await DB.prepare('UPDATE sessions SET expires_at=?').bind(fixtureEnd).run();
    const browser = path => request(path,{headers:{cookie,accept:'text/html'}});
    const action = async (path,fields) => {
      const response = await request(path,{method:'POST',headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},
        body:new URLSearchParams(fields)});
      assert.equal(response.status,200);
      const outcome = await response.json();
      assert.equal(outcome.type,'success',JSON.stringify(outcome));
      return outcome.data;
    };

    const seedConnection = DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'cloudflare',?,'connected',?,?)`);
    const saveCredentials = DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)');
    for (const {id,label,accountId,apiKey} of [selected,other]) {
      await DB.batch([seedConnection.bind(id,label,cycleStart,fixtureEnd),
        saveCredentials.bind(id,await encryptCredentials(encryptionKey,id,{accountId,apiKey}))]);
    }
    const payer = await accountKey('cloudflare',selected.accountId);
    const seedReceipt = DB.prepare(`INSERT INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)`);
    const seedForecastReceipt = DB.prepare(`INSERT INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope) VALUES (?,?,?,?,?,?)`);
    await DB.batch(Array.from({length:14},(_,index)=>seedForecastReceipt.bind(selected.id,
      '2026-11-' + String(index+7).padStart(2,'0'),'2026-11-21T12:00:00.000Z',payer,
      JSON.stringify(receiptCharges(baselineCharges)),selectedScope)));

    const rules = await browser('/alerts/rules');
    assert.equal(rules.status,200);
    assert.match(await rules.text(),/name="cloudflareConnection"/);
    await action('/alerts/rules?/saveCloudflareAnomaly',{cloudflareConnection:selected.id});
    assert.equal(await DB.prepare('SELECT enabled FROM cost_anomaly_notification_settings WHERE id=1').first('enabled'),0);
    await action('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slackEndpoint,enabled:'on'});
    await action('/alerts/rules?/saveAnomaly',{notify:'on'});

    const readReceipt = (id,date) => DB.prepare(`SELECT billing_account_key AS payer,charges,observed_at AS observedAt,subscription_scope AS scope
      FROM cloudflare_daily_billing_receipts WHERE connection_id=? AND charge_date=?`).bind(id,date).first();
    const importHistoryDay = async (id,date) => {
      await action('/connections/'+id+'?/history',{from:date,to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(id);
      const finished = DB.prepare('SELECT 1 FROM fixture_finished_jobs WHERE connection_id=? AND history_date=?').bind(id,date);
      let latest;
      for (let attempt=0;attempt<60;attempt++) {
        latest = await progress.first();
        if (latest?.status !== 'pending' && await finished.first()) break;
        await delay(100);
      }
      assert.deepEqual(latest,{status:'completed',last_error:null});
      assert.ok(await finished.first(),'history queue job finished');
    };
    const importDay = async (id,date) => {
      await importHistoryDay(id,date);
      const receipt = await readReceipt(id,date);
      assert.deepEqual(JSON.parse(receipt.charges),receiptCharges(datedCharges[date],date===disjointDay));
      return receipt;
    };
    const pending = () => DB.prepare(`SELECT connection_id,pending_day FROM cost_anomaly_progress
      WHERE pending_day IS NOT NULL ORDER BY connection_id`).all().then(result=>result.results);
    const incidentRows = () => DB.prepare(`SELECT id,connection_id,metric_id,currency,opened_day,opening_assessment,healthy_days,
      acknowledged_at,resolved_day,resolved_at FROM cost_anomaly_incident_items ORDER BY opened_day,metric_id`)
      .all().then(result=>result.results);
    const openings = async day => (await incidentRows()).filter(row=>row.opened_day===day);
    const notices = () => DB.prepare('SELECT anomaly_incident_id AS incident,state FROM notification_outbox ORDER BY id')
      .all().then(result=>result.results);
    const runCron = async scheduledTime => {
      const result = await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(scheduledTime)});
      assert.equal(result.outcome,'ok');
    };

    await importDay(selected.id,'2026-11-20');
    await importDay(other.id,chargeDay);
    assert.deepEqual(await pending(),[]);
    const candidate = await importDay(selected.id,chargeDay);
    assert.equal(candidate.payer,payer);
    assert.equal(candidate.observedAt,fixtureNow);
    assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:chargeDay}]);
    assert.deepEqual(await incidentRows(),[]);

    await t.test('dated billing reconciles zone costs across Costs, REST and MCP',async () => {
      const comparisonArgs = {provider:'cloudflare',period:'day',connectionId:selected.id};
      const query = '?' + new URLSearchParams(comparisonArgs);
      const api = '/api/v1/cost-changes' + query;
      assert.equal((await request(api)).status,401);
      const values = JSON.parse(await action('/settings?/createToken',{label:'Cloudflare costs test',days:'1'}));
      const bearer = {authorization:'Bearer '+values[values[0].token]};
      const upstreamRequests = () => DB.prepare('SELECT count(*) AS count FROM fixture_requests').first('count');
      const readsBefore = await upstreamRequests();
      const readComparison = async () => {
        const rest = await request(api,{headers:bearer});
        const mcp = await request('/mcp',{method:'POST',
          headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_changes',arguments:comparisonArgs}})});
        assert.equal(rest.status,200);
        assert.equal(mcp.status,200);
        const {data} = await rest.json();
        assert.equal(data.state,'ready');
        assert.deepEqual((await mcp.json()).result.structuredContent.data,data);
        assert.equal(data.comparisons.length,1);
        const page = await browser('/costs/changes'+query);
        assert.equal(page.status,200);
        return {comparison:data.comparisons[0],html:await page.text()};
      };
      const {comparison,html} = await readComparison();
      const {currency,current,previous,delta,cloudflareZoneCoverage,resources,...allocations} = comparison;
      assert.deepEqual({currency,current,previous,delta},
        {currency:'USD',current:'68.125000000000000001',previous:'43',delta:'25.125000000000000001'});
      assert.deepEqual(resources,{
        items:[{id:'zone/'+renamedZone,label:'billing.example',current:accountOpeningWorkers,previous:'2',delta:'25.125000000000000001'},
          {id:'zone/'+unnamedZone,label:unnamedZone,current:'40',previous:'1',delta:'39'}],
        residual:{current:'1',previous:'40',delta:'-39'}
      });
      assert.equal(cloudflareZoneCoverage,'complete');
      assert.match(html,/<h3[^>]*id="cost-change-USD-resources"[^>]*>Billing zones<\/h3>/);
      assert.match(html,/billing\.example/);
      assert.match(html,/Without a zone/);
      assert.doesNotMatch(html,/unverified\.example/);

      const previousDetail = DB.prepare(`SELECT zone_charges FROM cloudflare_daily_billing_receipts
        WHERE connection_id=? AND charge_date='2026-11-20'`).bind(selected.id);
      const savedDetail = await previousDetail.first('zone_charges');
      const replaceDetail = DB.prepare(`UPDATE cloudflare_daily_billing_receipts SET zone_charges=?
        WHERE connection_id=? AND charge_date='2026-11-20'`);
      await replaceDetail.bind(null,selected.id).run();
      try {
        const legacy = await readComparison();
        assert.deepEqual(legacy.comparison,{...allocations,currency,current,previous,delta,cloudflareZoneCoverage:'unavailable',
          resources:{items:[],residual:{current,previous,delta}}});
        assert.match(legacy.html,/Zone detail requires daily zone charges/);
        assert.ok(legacy.html.includes('/connections/'+selected.id+'#history-import-title'));
      } finally {
        await replaceDetail.bind(savedDetail,selected.id).run();
      }
      assert.equal(await upstreamRequests(),readsBefore);
    });

    await runCron(fixtureNow);
    const firstOpenings = await openings(chargeDay);
    const [incident,workersIncident] = firstOpenings;
    assert.ok(incident,'Cron opens the account incident from the pending billing receipt');
    assert.deepEqual(firstOpenings.map(row=>row.metric_id),[accountMetric,workers],'the same receipt also opens a Workers incident');
    assert.deepEqual(await notices(),[{incident:incident.id,state:'pending'}]);
    assert.equal(incident.connection_id,selected.id);
    assert.equal(incident.currency,'USD');
    assert.equal(incident.opened_day,chargeDay);
    const assessment = JSON.parse(incident.opening_assessment);
    assert.deepEqual([assessment.kind,assessment.expected,assessment.observed],['spike','43','68.125000000000000001']);
    assert.deepEqual(await pending(),[]);
    await runCron(fixtureNow);
    assert.deepEqual((await incidentRows()).map(row=>row.id),[incident.id,workersIncident.id]);
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'}]);

    const incidentRow = async id => {
      const page = await browser('/costs');
      assert.equal(page.status,200);
      const row = (await page.text()).match(new RegExp('<tr\\b[^>]*id="cost-anomaly-'+id+'"[^>]*>[\\s\\S]*?<\\/tr>'))?.[0];
      assert.ok(row,'the incident renders on Costs');
      return row;
    };
    const review = '/costs?cloudflareAnomaly=1&cloudflareConnection='+selected.id+'&cloudflareDate='+chargeDay+'#cloudflare-cost-anomaly-title';
    assert.ok((await incidentRow(incident.id)).includes(review.replaceAll('&','&amp;')),'the account links to its dated evidence');
    const reviewPage = await browser(review);
    assert.equal(reviewPage.status,200);
    assert.match(await reviewPage.text(),/data-cloudflare-anomaly-state="assessed"/);
    await action('/costs?/acknowledgeAnomaly&incident='+incident.id,{id:incident.id});
    assert.equal((await incidentRows())[0].acknowledged_at,fixtureNow);
    assert.match(await incidentRow(incident.id),/>Acknowledged<\/span>/);

    for (const [index,date] of ['2026-11-22','2026-11-23'].entries()) {
      const nextClock = '2026-11-'+(23+index)+'T14:00:00.000Z';
      await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(nextClock)).run();
      await importDay(selected.id,date);
      assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:date}]);
      await runCron(nextClock);
      const rows = await incidentRows();
      assert.deepEqual(rows.map(row=>row.id),[incident.id,workersIncident.id]);
      for (const row of rows) {
        assert.equal(row.healthy_days,index+1);
        assert.equal(row.resolved_day,index ? date : null);
        assert.equal(row.resolved_at,index ? nextClock : null);
      }
    }

    await t.test('complete history without zone tags renders the unattributed amount',async () => {
      const page = await browser('/costs/changes?provider=cloudflare&period=day&connectionId='+selected.id);
      assert.equal(page.status,200);
      const html = await page.text();
      assert.match(html,/Cloudflare reported no charges tagged with a zone for these dates/);
      assert.match(html,/Without a zone/);
      assert.doesNotMatch(html,/Zone detail requires daily zone charges/);
    });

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
        {id:'inventory',status:'no_data'},{id:'analytics',status:'no_data'},{id:'billing',status:'available'},
        {id:'r2-storage',status:'no_data'},{id:'r2-bandwidth',status:'no_data'}
      ]);
      assert.equal(await DB.prepare('SELECT value FROM metric_current WHERE connection_id=? AND metric_id=?')
        .bind(selected.id,'cloudflare.workers_billed_usage_cost').first('value'),'3.25');
    };
    const requests = async () => Object.fromEntries((await DB.prepare(`SELECT kind,count(*) AS count FROM fixture_requests
      WHERE account_id=? GROUP BY kind`).bind(selected.accountId).all()).results.map(({kind,count})=>[kind,count]));
    const requestKinds = ['inventory','analytics','snapshot-billing','dated-billing','billing-info'];
    const startCounts = await requests();
    const assertRequestCounts = async (snapshots,dated) => {
      const counts = await requests();
      for (const kind of requestKinds) {
        const expected = (kind === 'dated-billing' || kind === 'billing-info') ? dated : snapshots;
        assert.equal((counts[kind] ?? 0)-(startCounts[kind] ?? 0),expected,kind);
      }
    };
    await DB.batch(Array.from({length:6},(_,index)=>seedForecastReceipt.bind(selected.id,
      '2026-11-'+String(index+1).padStart(2,'0'),'2026-11-08T07:00:00.000Z',payer,
      JSON.stringify(receiptCharges(baselineCharges)),selectedScope)));
    const savedForecasts=()=>DB.prepare(`SELECT forecast_date AS date,observed_days AS days,captured_at AS capturedAt,
        cloudflare_subscription_scope AS scope
      FROM utc_forecast_samples WHERE connection_id=? AND source='cloudflare_metered' ORDER BY forecast_date`).bind(selected.id).all();

    await normalSnapshot('2026-11-25T06:00:00.000Z');
    await assertRequestCounts(1,0);
    assert.equal(await readReceipt(selected.id,automaticChargeDay),null);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM cloudflare_daily_billing_run').first('count'),0);
    assert.deepEqual((await savedForecasts()).results,[],'history imports do not issue forecasts');

    await action('/alerts/rules?/saveCloudflareAnomaly',{
      cloudflareConnection:selected.id,cloudflareDailyBillingField:'1',cloudflareDailyBilling:'on'
    });
    const automaticAt = '2026-11-25T06:10:00.000Z';
    await normalSnapshot(automaticAt);
    await assertRequestCounts(2,1);
    const autoReceipt = await readReceipt(selected.id,automaticChargeDay);
    assert.equal(autoReceipt.payer,payer);
    assert.equal(autoReceipt.scope,selectedScope);
    assert.equal(autoReceipt.observedAt,automaticAt);
    assert.deepEqual(JSON.parse(autoReceipt.charges),receiptCharges(datedCharges[automaticChargeDay]));
    assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:automaticChargeDay}]);
    const run = () => DB.prepare(`SELECT connection_id,charge_date,finished_at,state
      FROM cloudflare_daily_billing_run WHERE id=1`).first();
    const firstAttempt = await run();
    assert.equal(firstAttempt.connection_id,selected.id);
    assert.equal(firstAttempt.charge_date,automaticChargeDay);
    assert.ok(firstAttempt.finished_at);
    assert.equal(firstAttempt.state,'recorded');
    assert.deepEqual((await savedForecasts()).results,[{date:'2026-11-25',days:24,capturedAt:automaticAt,scope:selectedScope}],
      'the regular dated receipt issues the first UTC forecast before the day closes');

    await normalSnapshot('2026-11-25T06:20:00.000Z');
    await assertRequestCounts(3,1);
    assert.deepEqual(await run(),firstAttempt);
    assert.deepEqual((await savedForecasts()).results,[{date:'2026-11-25',days:24,capturedAt:automaticAt,scope:selectedScope}]);
    await runCron('2026-11-25T06:20:00.000Z');
    const automaticIncidents = await openings(automaticChargeDay);
    assert.deepEqual(automaticIncidents.map(row=>row.metric_id),[r2,workers]);
    const [r2Incident,automaticWorkersIncident] = automaticIncidents;
    assert.deepEqual(automaticIncidents.map(row=>JSON.parse(row.opening_assessment).observed),[automaticR2Spike,automaticWorkersSpike]);
    const productEvidence = await DB.prepare(`SELECT cloudflare_product_label AS label,
      cloudflare_product_receipt_at AS observedAt FROM cost_anomaly_incidents WHERE id=?`).bind(r2Incident.id).first();
    assert.deepEqual(productEvidence,{label:'R2',observedAt:automaticAt});
    assert.deepEqual(await notices(),[{incident:incident.id,state:'sent'},{incident:automaticWorkersIncident.id,state:'pending'}]);
    const productReview = '/costs?cloudflareAnomaly=1&cloudflareConnection='+selected.id+
      '&cloudflareDate='+automaticChargeDay+'#cloudflare-cost-anomaly-title';
    const productRow = await incidentRow(r2Incident.id);
    assert.match(scopeText(productRow),/Service\s*· R2/);
    assert.ok(productRow.includes(productReview.replaceAll('&','&amp;')),'the product links to its dated evidence');
    await action('/costs?/acknowledgeAnomaly&incident='+r2Incident.id,{id:r2Incident.id});
    assert.match(await incidentRow(r2Incident.id),/>Acknowledged<\/span>/);

    await normalSnapshot('2026-11-26T05:50:00.000Z');
    await assertRequestCounts(4,1);
    assert.deepEqual(await run(),firstAttempt);
    await normalSnapshot('2026-11-26T06:00:00.000Z');
    await assertRequestCounts(5,2);
    assert.equal(await readReceipt(selected.id,failedAutomaticDay),null);
    const failedAttempt = await run();
    assert.equal(failedAttempt.charge_date,failedAutomaticDay);
    assert.ok(failedAttempt.finished_at);
    assert.equal(failedAttempt.state,'failed');
    assert.deepEqual(await pending(),[]);

    await runCron('2026-11-26T06:00:00.000Z');
    assert.deepEqual(await notices(),[{incident:automaticWorkersIncident.id,state:'sent'}]);
    const deliveries = (await DB.prepare('SELECT message FROM fixture_deliveries ORDER BY rowid').all()).results;
    assert.equal(deliveries.length,2);
    assert.match(deliveries[1].message,/Workers/);
    assert.ok(deliveries[1].message.includes('/costs?incident='+automaticWorkersIncident.id));

    // Later history requests need to use the backfill queue path. The normal
    // snapshot above advances due_at, and overdue snapshots take priority.
    await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(fixtureEnd,selected.id).run();
    const assessHistoryDay = async date => {
      const next = new Date(Date.parse(date)+86_400_000).toISOString().slice(0,10)+'T14:00:00.000Z';
      await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(next)).run();
      await importDay(selected.id,date);
      assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:date}]);
      await runCron(next);
    };
    await assessHistoryDay('2026-11-26');
    assert.equal((await openings(automaticChargeDay))[0].healthy_days,1);
    await assessHistoryDay('2026-11-27');
    assert.equal((await openings(automaticChargeDay))[0].resolved_day,null,'missing R2 leaves recovery incomplete');
    await assessHistoryDay('2026-11-28');
    const recovered = await openings(automaticChargeDay);
    assert.deepEqual(recovered.map(row=>[row.id,row.healthy_days,row.resolved_day]),[
      [r2Incident.id,1,null],[automaticWorkersIncident.id,2,'2026-11-27']
    ]);
    await assessHistoryDay('2026-11-29');
    const recoveredR2 = (await openings(automaticChargeDay))[0];
    assert.equal(recoveredR2.resolved_day,'2026-11-29');
    assert.equal(recoveredR2.acknowledged_at,'2026-11-25T06:20:00.000Z');
    assert.match(await incidentRow(r2Incident.id),/>Resolved<\/span>/);

    await action('/alerts/rules?/saveAnomaly',{});
    await assessHistoryDay(adjustmentDay);
    assert.deepEqual((await openings(adjustmentDay)).map(row=>row.metric_id),[workers]);
    await assessHistoryDay(disjointDay);
    assert.deepEqual((await openings(disjointDay)).map(row=>row.metric_id),[r2]);
    assert.deepEqual(await notices(),[{incident:automaticWorkersIncident.id,state:'sent'}]);

    await t.test('saved zone anomaly evidence matches across Costs, REST and MCP',async () => {
      for (const date of Object.keys(zoneHistoryCharges)) await importHistoryDay(other.id,date);
      const zoneReceipt = date => DB.prepare(`SELECT zone_charges FROM cloudflare_daily_billing_receipts
        WHERE connection_id=? AND charge_date=?`).bind(other.id,date).first('zone_charges');
      assert.deepEqual(JSON.parse(await zoneReceipt('2026-11-17')),[['CAD','2',[[anomalyZone,'old-zone.example','0']]]]);
      assert.deepEqual(JSON.parse(await zoneReceipt('2026-11-18')),[['CAD','2',[]]]);
      const savedDetail = await zoneReceipt(zoneAnomalyDay);
      assert.deepEqual(JSON.parse(savedDetail),[['CAD','30',[
        [anomalyZone,'updated-zone.example',zoneAnomalyAmount],[shortHistoryZone,'short-history.example','24']
      ]]]);
      assert.deepEqual(await pending(),[]);

      const args = {provider:'cloudflare',connectionId:other.id,date:zoneAnomalyDay};
      const api = '/api/v1/cost-anomalies?' + new URLSearchParams(args);
      const review = '/costs?' + new URLSearchParams({
        cloudflareAnomaly:'1',cloudflareConnection:other.id,cloudflareDate:zoneAnomalyDay
      });
      const values = JSON.parse(await action('/settings?/createToken',{label:'Cloudflare zone anomaly test',days:'1'}));
      const bearer = {authorization:'Bearer '+values[values[0].token]};
      const readReport = async () => {
        const rest = await request(api,{headers:bearer});
        assert.equal(rest.status,200);
        const {data} = await rest.json();
        const mcp = await request('/mcp',{method:'POST',
          headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
          body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'get_cost_anomalies',arguments:args}})});
        assert.equal(mcp.status,200);
        assert.deepEqual((await mcp.json()).result.structuredContent.data,data);
        assert.equal(data.state,'assessed');
        assert.equal(data.connection.id,other.id);
        assert.equal(data.series.length,1);
        const page = await browser(review);
        assert.equal(page.status,200);
        return {series:data.series[0],html:await page.text()};
      };
      const activity = () => DB.prepare(`SELECT (SELECT count(*) FROM fixture_requests) AS requests,
        (SELECT count(*) FROM fixture_finished_jobs) AS jobs,
        (SELECT sum(reserved_operations) FROM queue_budget) AS reserved`).first();
      const baselineActivity = await activity();
      const existingIncidents = await incidentRows();
      const existingNotices = await notices();
      const automaticBilling = await run();

      const {series,html} = await readReport();
      assert.equal(series.assessment.currency,'CAD');
      assert.deepEqual(series.zones,{state:'ready',present:2,comparable:1,anomalous:1,findings:[{
        id:'zone/'+anomalyZone,label:'updated-zone.example',assessment:{
          date:zoneAnomalyDay,currency:'CAD',kind:'spike',reason:'thresholds_exceeded',
          thresholds:{minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000},
          observed:zoneAnomalyAmount,expected:'4',delta:'20.125000000000000001',mad:'0',
          baseline:{start:'2026-10-22',end:zoneAnomalyDay,usableDays:7},
          evidence:[{date:zoneAnomalyDay,amount:zoneAnomalyAmount}]
        }
      }]});
      assert.deepEqual(series.details.products.findings.map(({id})=>id),[d1,workers]);
      assert.match(html,/data-cloudflare-anomaly-currency="CAD"[\s\S]*data-cloudflare-anomaly-zones="ready"/);
      const zoneRow = html.match(new RegExp('<tr\\b[^>]*data-cloudflare-anomaly-zone="zone/'+anomalyZone+'"[^>]*>[\\s\\S]*?<\\/tr>'))?.[0];
      assert.ok(zoneRow,'the assessed billing zone renders in Costs');
      assert.match(zoneRow,/updated-zone\.example/);
      assert.match(zoneRow,/CAD.*24\.125000000000000001/);
      assert.doesNotMatch(html,/old-zone\.example|short-history\.example|invalid-zone\.example/);
      const source = '/dashboards/cloudflare?' + new URLSearchParams({
        connection:other.id,from:'2026-10-22',to:zoneAnomalyDay,currency:'CAD'
      });
      assert.ok(html.includes('href="'+source.replaceAll('&','&amp;')+'">View saved Cloudflare billing data</a>'));

      const replaceDetail = DB.prepare(`UPDATE cloudflare_daily_billing_receipts SET zone_charges=?
        WHERE connection_id=? AND charge_date=?`);
      await replaceDetail.bind(null,other.id,zoneAnomalyDay).run();
      try {
        const legacy = await readReport();
        assert.deepEqual(legacy.series,{...series,zones:{state:'unavailable',present:0,comparable:0,anomalous:0,findings:[]}});
        assert.match(legacy.html,/data-cloudflare-anomaly-zones="unavailable"/);
        assert.doesNotMatch(legacy.html,/data-cloudflare-anomaly-zone=/);
        assert.ok(legacy.html.includes('data-cloudflare-anomaly-product="'+workers+'"'));
      } finally {
        await replaceDetail.bind(savedDetail,other.id,zoneAnomalyDay).run();
      }
      assert.deepEqual(await activity(),baselineActivity);
      assert.deepEqual(await pending(),[]);
      assert.deepEqual(await run(),automaticBilling);
      assert.deepEqual(await incidentRows(),existingIncidents);
      assert.deepEqual(await notices(),existingNotices);
    });

    await t.test('Cron tracks zone incidents, requires consecutive comparable recovery days, and sends one opening notice',async () => {
      const seedZoneReceipt = DB.prepare(`INSERT INTO cloudflare_daily_billing_receipts
        (connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges) VALUES (?,?,?,?,?,?)`);
      const decemberBaseline = JSON.stringify([
        ['CAD',workers,'10',trackedZoneCycle,false],['CAD',r2,'30',trackedZoneCycle,false],['CAD',d1,'40',trackedZoneCycle,false]
      ]);
      const baselineZones = JSON.stringify([['CAD','58',[[thirdZone.ZoneId,thirdZone.ZoneName,'2'],
        [trackedZone.ZoneId,trackedZone.ZoneName,'4'],[peerZone.ZoneId,peerZone.ZoneName,'16']]]]);
      await DB.batch(Array.from({length:7},(_,index)=>seedZoneReceipt.bind(selected.id,'2026-12-0'+(index+2),
        '2026-12-09T13:00:00.000Z',payer,decemberBaseline,baselineZones)));
      await action('/alerts/rules?/saveAnomaly',{notify:'on'});

      const deliveries = async () => (await DB.prepare('SELECT message FROM fixture_deliveries ORDER BY rowid').all()).results;
      const deliveredBefore = (await deliveries()).length;
      const processDay = async date => {
        const at = new Date(Date.parse(date)+86_400_000).toISOString().slice(0,10)+'T14:00:00.000Z';
        const requestsBefore = (await requests())['dated-billing'];
        await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at)).run();
        await importHistoryDay(selected.id,date);
        const saved = await readReceipt(selected.id,date);
        assert.deepEqual([saved.payer,saved.observedAt],[payer,at]);
        assert.deepEqual(await pending(),[{connection_id:selected.id,pending_day:date}]);
        await runCron(at);
        assert.deepEqual(await pending(),[]);
        assert.equal((await requests())['dated-billing'],requestsBefore+1);
        return at;
      };
      const noticeIds = async ids => (await notices()).filter(row=>ids.includes(row.incident));
      const zoneEvidence = id => DB.prepare(`SELECT i.scope_kind AS scope,i.resource_id AS resourceId,i.resource_label AS label,
        a.cloudflare_zone_id AS zoneId,a.cloudflare_zone_receipt_at AS observedAt
        FROM cost_anomaly_incident_items i JOIN cost_anomaly_incidents a ON a.id=i.id WHERE i.id=?`).bind(id).first();
      const overviewZone = async id => {
        const page = await browser('/?attention=all');
        assert.equal(page.status,200);
        const html = await page.text();
        assert.match(html,/data-attention-state="ready"/);
        return html.match(new RegExp('<li\\b[^>]*data-attention-id="anomaly:'+id+'"[^>]*>[\\s\\S]*?<\\/li>'))?.[0] ?? null;
      };

      const openedAt = await processDay(trackedZoneSpikeDay);
      const simultaneous = await openings(trackedZoneSpikeDay);
      assert.deepEqual(simultaneous.map(row=>row.metric_id),[accountMetric,workers,zoneMetric],
        'the selected account receipt opens its account, Workers, and zone incidents');
      const [account,product,zone] = simultaneous;
      const openedIds = [account.id,product.id,zone.id];
      assert.deepEqual(await zoneEvidence(zone.id),{scope:'resource',resourceId:trackedZone.ZoneId,
        label:trackedZone.ZoneName,zoneId:trackedZone.ZoneId,observedAt:openedAt});
      assert.equal(zone.connection_id,selected.id);
      assert.equal(zone.currency,'CAD');
      const {expected,observed,delta} = JSON.parse(zone.opening_assessment);
      assert.deepEqual({expected,observed,delta},{expected:'4',observed:trackedZoneSpike,delta:'32.125000000000000001'});
      assert.deepEqual(await noticeIds(openedIds),[{incident:account.id,state:'pending'}]);

      const costs = await incidentRow(zone.id);
      assert.match(scopeText(costs),/Zone\s*· tracked\.example/);
      assert.match(costs,/CAD\s+36\.125000000000000001/);
      const review = '/costs?cloudflareAnomaly=1&amp;cloudflareConnection='+selected.id+
        '&amp;cloudflareDate='+trackedZoneSpikeDay+'#cloudflare-cost-anomaly-title';
      assert.ok(costs.includes(review),'the zone links to its dated evidence');

      const initialAttention = await overviewZone(zone.id);
      assert.ok(initialAttention,'Overview shows the unacknowledged zone incident');
      assert.match(scopeText(initialAttention),/Zone\s*·\s*tracked\.example/);
      assert.match(initialAttention,/CAD\s+36\.125000000000000001/);
      assert.ok(initialAttention.includes('/costs?incident='+zone.id+'#cost-anomaly-'+zone.id));

      await runCron(openedAt);
      assert.deepEqual((await openings(trackedZoneSpikeDay)).map(row=>row.id),openedIds);
      assert.deepEqual(await noticeIds(openedIds),[{incident:account.id,state:'sent'}]);
      const accountDelivery = (await deliveries()).slice(deliveredBefore);
      assert.equal(accountDelivery.length,1);
      assert.ok(accountDelivery[0].message.includes('/costs?incident='+account.id));

      await action('/costs?/acknowledgeAnomaly&incident='+zone.id,{id:zone.id});
      assert.match(await incidentRow(zone.id),/>Acknowledged<\/span>/);
      assert.equal(await overviewZone(zone.id),null);
      const activeZoneState = async () => {
        const row = (await openings(trackedZoneSpikeDay)).find(row=>row.id===zone.id);
        return [row.healthy_days,row.acknowledged_at,row.resolved_day,row.resolved_at];
      };
      assert.deepEqual(await activeZoneState(),[0,openedAt,null,null]);
      await processDay('2026-12-10');
      assert.deepEqual(await activeZoneState(),[1,openedAt,null,null]);
      await processDay('2026-12-11');
      assert.equal((await activeZoneState())[2],null,'a missing zone amount leaves the incident open');
      await processDay('2026-12-12');
      assert.deepEqual(await activeZoneState(),[1,openedAt,null,null],'explicit zero starts a fresh recovery streak');
      const resolvedAt = await processDay('2026-12-13');
      assert.deepEqual(await activeZoneState(),[2,openedAt,'2026-12-13',resolvedAt]);
      assert.match(await incidentRow(zone.id),/>Resolved<\/span>/);

      const nextOpenedAt = await processDay(trackedZoneOnlyDay);
      const zoneOnly = await openings(trackedZoneOnlyDay);
      assert.deepEqual(zoneOnly.map(row=>row.metric_id),[zoneMetric,zoneMetric]);
      const onlyIds = zoneOnly.map(row=>row.id).sort();
      const evidence = await Promise.all(zoneOnly.map(row=>zoneEvidence(row.id)));
      assert.deepEqual(evidence.map(row=>row.resourceId).sort(),[trackedZone.ZoneId,peerZone.ZoneId]);
      const representative = zoneOnly[evidence.findIndex(row=>row.zoneId===peerZone.ZoneId)];
      assert.deepEqual(await noticeIds(onlyIds),[{incident:representative.id,state:'pending'}]);

      const incidentLink = '/costs?incident='+representative.id+'#cost-anomaly-'+representative.id;

      await runCron(nextOpenedAt);
      assert.deepEqual((await openings(trackedZoneOnlyDay)).map(row=>row.id).sort(),onlyIds);
      assert.deepEqual(await noticeIds(onlyIds),[{incident:representative.id,state:'sent'}]);
      const zoneDeliveries = (await deliveries()).slice(deliveredBefore+1);
      assert.equal(zoneDeliveries.length,1);
      assert.match(zoneDeliveries[0].message,/Zone · peer\.example/);
      assert.match(zoneDeliveries[0].message,/CAD\s+29\.875000000000000001/);
      assert.ok(zoneDeliveries[0].message.includes(incidentLink));

      const productOpenedAt = await processDay(zoneAndProductDay);
      const productAndZone = await openings(zoneAndProductDay);
      assert.deepEqual(productAndZone.map(row=>row.metric_id),[workers,zoneMetric]);
      const [workersOpening,thirdZoneIncident] = productAndZone;
      assert.equal((await zoneEvidence(thirdZoneIncident.id)).zoneId,thirdZone.ZoneId);
      const productAndZoneIds = productAndZone.map(row=>row.id);
      assert.deepEqual(await noticeIds(productAndZoneIds),[{incident:workersOpening.id,state:'pending'}]);
      await runCron(productOpenedAt);
      assert.deepEqual((await openings(zoneAndProductDay)).map(row=>row.id),productAndZoneIds);
      assert.deepEqual(await noticeIds(productAndZoneIds),[{incident:workersOpening.id,state:'sent'}]);
      const productDeliveries = (await deliveries()).slice(deliveredBefore+2);
      assert.equal(productDeliveries.length,1);
      assert.ok(productDeliveries[0].message.includes('/costs?incident='+workersOpening.id));
    });

    await t.test('Cloudflare budget uses corrected dated billing across rule settings, Overview and queued alerts',async () => {
      const started = '2026-12-17T14:00:00.000Z';
      const billed = '12.000000000000000001';
      const budgetPayer = await accountKey('cloudflare',budgetOnly.accountId);
      const accountTarget = JSON.stringify([budgetOnly.id,'account',accountMetric,'USD']);
      const scoped = {connection:budgetOnly.id,currency:'USD'};
      const overview = async (filters = {}) => {
        const query = new URLSearchParams(filters);
        const response = await browser(query.size ? '/?'+query : '/');
        assert.equal(response.status,200);
        return response.text();
      };
      const overviewBudget = async filters => {
        const row = (await overview(filters)).match(new RegExp(
          '<li[^>]*data-budget-connection="' + budgetOnly.id + '"[^>]*>[\\s\\S]*?<\\/li>'))?.[0];
        assert.ok(row,'the saved billing rule renders in Overview');
        return row;
      };
      const alert = () => DB.prepare(`SELECT id,amount,resolved_at AS resolvedAt FROM threshold_alerts
        WHERE connection_id=? AND kind='budget_threshold' AND metric_id=?`).bind(budgetOnly.id,accountMetric).first();
      const pendingBudgetDelivery = () => DB.prepare(`SELECT count(*) AS count FROM notification_outbox o
        JOIN threshold_alerts a ON a.id=o.threshold_alert_id
        WHERE a.connection_id=? AND o.state='pending'`).bind(budgetOnly.id).first('count');
      await DB.batch([
        seedConnection.bind(budgetOnly.id,budgetOnly.label,trackedZoneCycle,fixtureEnd),
        saveCredentials.bind(budgetOnly.id,await encryptCredentials(encryptionKey,budgetOnly.id,{
          accountId:budgetOnly.accountId,apiKey:budgetOnly.apiKey
        })),
        DB.prepare('INSERT INTO fixture_budget_billed_cost VALUES (?)').bind(billed),
        DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(started)),
        ...Array.from({length:15},(_,index)=>seedReceipt.bind(budgetOnly.id,
          '2026-12-'+String(index+1).padStart(2,'0'),'2026-12-16T14:00:00.000Z',budgetPayer,
          JSON.stringify([['USD',workers,'0',trackedZoneCycle,false]])))
      ]);

      const rulePage = await browser('/alerts/rules');
      assert.equal(rulePage.status,200);
      assert.ok((await rulePage.text()).includes(budgetOnly.label));
      await action('/alerts/rules?/saveBudget',{target:accountTarget,revision:'',threshold:'10',notify:'on'});
      const waiting = await overviewBudget();
      assert.match(waiting,/data-budget-state="waiting"/);
      assert.doesNotMatch(waiting,/data-budget-amount=/);

      await importHistoryDay(budgetOnly.id,budgetDay);
      assert.ok((await overviewBudget()).includes('data-budget-amount="'+billed+'"'));
      await action('/alerts/rules?/saveBudget',{
        target:JSON.stringify([budgetOnly.id,'account',workers,'USD']),revision:'',threshold:'20'
      });
      const workersScope = {...scoped,section:'workers',from:'2026-12-01',to:budgetDay};
      const workersOnly = await overview(workersScope);
      assert.deepEqual([...workersOnly.matchAll(/data-budget-threshold="([^"]+)"/g)].map(match=>match[1]),['20']);
      assert.match(workersOnly,/data-budget-actual-through="2026-12-16"/);
      assert.match(workersOnly,/data-budget-difference="7\.999999999999999999"/);
      const opened = await alert();
      assert.equal(opened.amount,billed);
      assert.equal(opened.resolvedAt,null);
      assert.equal(await pendingBudgetDelivery(),1);
      const attentionAlert = 'data-attention-id="budget:'+opened.id+'"';
      assert.ok((await (await browser('/')).text()).includes(attentionAlert));

      const peerId = 'cf100000-0000-4000-8000-000000000004';
      await DB.batch([
        seedConnection.bind(peerId,'Synthetic Cloudflare peer',trackedZoneCycle,fixtureEnd),
        seedReceipt.bind(peerId,budgetDay,'2026-12-17T14:15:00.000Z',budgetPayer,
          JSON.stringify([['USD',accountMetric,'40',trackedZoneCycle,false]])),
        DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse('2026-12-17T14:30:00.000Z'))
      ]);
      const contradicted = await overviewBudget();
      assert.match(contradicted,/data-budget-state="waiting"/);
      assert.doesNotMatch(contradicted,/data-budget-amount=/);
      const scopedContradiction = await overviewBudget({...scoped,section:'workers'});
      assert.match(scopedContradiction,/data-budget-state="waiting"/);
      assert.doesNotMatch(scopedContradiction,/data-budget-(?:amount|difference|actual-through)=/);
      assert.ok(!(await (await browser('/')).text()).includes(attentionAlert));
      assert.equal((await alert()).id,opened.id);

      const revise = async (amount,at) => {
        await DB.batch([
          DB.prepare('UPDATE fixture_budget_billed_cost SET amount=?').bind(amount),
          DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at))
        ]);
        await importHistoryDay(budgetOnly.id,budgetDay);
      };
      const revisedAt = '2026-12-17T15:00:00.000Z';
      await revise('3.25',revisedAt);
      const revised = await overviewBudget();
      assert.match(revised,/data-budget-amount="3.25"/);
      assert.match(revised,/data-budget-difference="6.75"/);
      assert.equal((await alert()).resolvedAt,revisedAt);
      assert.equal(await pendingBudgetDelivery(),0);

      await revise(null,'2026-12-17T16:00:00.000Z');
      const withdrawn = await overviewBudget();
      assert.match(withdrawn,/data-budget-state="waiting"/);
      assert.doesNotMatch(withdrawn,/data-budget-amount=/);

      await revise('-1.25','2026-12-17T17:00:00.000Z');
      assert.match(await overviewBudget(),/data-budget-amount="-1.25"/);
      await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse('2026-12-18T05:00:00.000Z')).run();
      assert.match(await overviewBudget(workersScope),/data-budget-actual-through="2026-12-16"/);
      await seedReceipt.bind(budgetOnly.id,'2026-12-17','2026-12-18T04:45:00.000Z',budgetPayer,
        JSON.stringify([['USD',workers,'2',trackedZoneCycle,false]])).run();
      const early = await overviewBudget({...workersScope,to:'2026-12-17'});
      assert.match(early,/data-budget-actual-through="2026-12-17"/);
      assert.match(early,/data-budget-amount="0\.75"/);
      assert.equal(await pendingBudgetDelivery(),0);
      assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_requests WHERE account_id=? AND kind=?')
        .bind(budgetOnly.accountId,'dated-billing').first('count'),4);
    });

    await t.test('R2 snapshot keeps confirmed zero and raw history after an ambiguous meter revision',async () => {
      const classA = 'cloudflare.r2_standard_metered_class_a';
      const classB = 'cloudflare.r2_standard_metered_class_b';
      const current = metric => DB.prepare(`SELECT value,period_start AS start,period_end AS end
        FROM metric_current WHERE connection_id=? AND metric_id=?`).bind(selected.id,metric).first();
      await action('/alerts/rules?/saveCloudflareAnomaly',{cloudflareConnection:selected.id});
      await DB.prepare('INSERT INTO fixture_r2_billing VALUES (\'confirmed\')').run();
      await normalSnapshot('2026-12-17T18:00:00.000Z');
      const period = {start:cycleStart,end:'2026-11-19T00:00:00.000Z'};
      assert.deepEqual(await current(classA),{value:'38',...period});
      assert.deepEqual(await current(classB),{value:'0',...period});
      await DB.prepare("UPDATE fixture_r2_billing SET mode = 'ambiguous'").run();
      await normalSnapshot('2026-12-17T19:00:00.000Z');
      assert.equal(await current(classA),null);
      assert.deepEqual(await current(classB),{value:'0',...period});
      assert.equal(await DB.prepare('SELECT value FROM observations WHERE connection_id=? AND metric_id=?')
        .bind(selected.id,classA).first('value'),'38');
    });

    await t.test('Cloudflare duplicate billed lines withdraw cycle totals and dated charges until a clean revision',async () => {
      await DB.prepare("UPDATE fixture_r2_billing SET mode = 'cost-duplicate'").run();
      const at = '2026-12-17T20:00:00.000Z';
      await normalSnapshot(at);
      const marker = await DB.prepare(`SELECT billed_cost AS amount,observed_at AS observedAt FROM cost_records
        WHERE connection_id=? AND mapping_version='cloudflare/ambiguous_cycle' AND metric_id='cloudflare.current_period_billed_usage_cost'`)
        .bind(selected.id).first();
      assert.deepEqual(marker,{amount:null,observedAt:at});
      assert.equal(await DB.prepare("SELECT value FROM metric_current WHERE connection_id=? AND metric_id='cloudflare.r2_billed_usage_cost'")
        .bind(selected.id).first('value'),null);
      const summary = await browser('/dashboards');
      assert.equal(summary.status,200);
      const html = await summary.text();
      const missingAmount = html.match(/<li[^>]*data-unavailable-billing-currency="USD"[^>]*>[\s\S]*?<\/li>/)?.[0];
      assert.ok(missingAmount,JSON.stringify({shownCycles:[...html.matchAll(/data-billing-cycle-start="([^"]+)"/g)].map(match=>match[1]),
        containsUnknown:html.includes('Unknown')}));
      assert.match(missingAmount,/Unknown/);

      const day = '2026-12-19';
      const collect = async (mode,when) => {
        await DB.batch([DB.prepare('UPDATE fixture_r2_billing SET mode=?').bind(mode),
          DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(when)),
          DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(fixtureEnd,selected.id)]);
        await importHistoryDay(selected.id,day);
        const receipt = await readReceipt(selected.id,day);
        assert.equal(receipt.observedAt,when);
        return JSON.parse(receipt.charges);
      };
      const clean = await collect('confirmed','2026-12-20T10:00:00.000Z');
      assert.ok(clean.some(([code,id,value])=>code==='USD' && id==='cloudflare.daily_r2_billed_usage_cost' && value==='1.125'));
      const withheld = await collect('cost-duplicate','2026-12-20T11:00:00.000Z');
      assert.deepEqual(withheld,[
        ['USD','cloudflare.daily_workers_billed_usage_cost',null,'2026-12-01T00:00:00.000Z',false,'0'],
        ['USD','cloudflare.daily_r2_billed_usage_cost',null,'2026-12-01T00:00:00.000Z',null]
      ]);
      assert.deepEqual(await collect('confirmed','2026-12-20T12:00:00.000Z'),clean);
    });
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
