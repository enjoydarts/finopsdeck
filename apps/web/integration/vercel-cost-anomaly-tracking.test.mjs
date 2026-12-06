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
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const token = () => randomBytes(32).toString('base64url');
const metric = 'vercel.daily_billed_cost';
const source = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
const slack = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/local-vercel-anomaly';
const team = 'team_notice_fixture';
const primary = {id:'af020000-0000-4000-8000-000000000001',label:'Vercel monitoring fixture',key:'fixture-vercel-primary'};
const peer = {id:'af020000-0000-4000-8000-000000000002',label:'Vercel duplicate payer fixture',key:'fixture-vercel-peer'};
const epoch = day => `2026-03-${String(day).padStart(2,'0')}T08:10:00.000Z`;
const openingDay = '2026-03-08';
const spike = '12.125000000000000001';
const windows = Object.fromEntries([
  ['2026-03-07','1','Usage'],[openingDay,spike,'Usage'],['2026-03-09','1','Usage'],
  ['2026-03-10','50','Purchase'],['2026-03-11','1','Usage'],['2026-03-12','1','Usage'],
  ['2026-03-13','-10','Credit']
].map(([date,amount,category])=>{
  const {periodStart,periodEnd} = pacificDay(date);
  return [periodEnd,{date,amount,category,periodStart}];
}));

function fixtureWorker(entrypoint,productOnly) {
  return `
    import worker from ${JSON.stringify('./'+basename(entrypoint))};
    import {AsyncLocalStorage} from 'node:async_hooks';
    import {env as workerEnv} from 'cloudflare:workers';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now ?? ActualDate.now(); }
    };
    const fixtureDatabases = new WeakSet();
    const injectDatabaseClock = database => {
      if (fixtureDatabases.has(database)) return;
      const prepare = database.prepare.bind(database);
      database.prepare = sql => prepare(sql.replaceAll(
        "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        "(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',at_ms/1000.0,'unixepoch') FROM fixture_clock)"
      ));
      fixtureDatabases.add(database);
    };
    const withClock = name => async (event,env,ctx) => {
      injectDatabaseClock(env.DB);
      injectDatabaseClock(workerEnv.DB);
      const now = await env.DB.prepare('SELECT at_ms FROM fixture_clock').first('at_ms');
      return context.run({db:env.DB,now},async () => {
        const result = await worker[name](event,env,ctx);
        if (name === 'queue') for (const {body} of event.messages) {
          await env.DB.prepare('INSERT INTO fixture_jobs VALUES (?,?,?)')
            .bind(body.connectionId,body.observedAt,body.historyDate ?? null).run();
        }
        return result;
      });
    };
    export default {...worker,fetch:withClock('fetch'),queue:withClock('queue'),scheduled:withClock('scheduled')};

    const accounts = new Map(${JSON.stringify([primary,peer].map(({id,key})=>['Bearer '+key,id]))});
    const bills = ${JSON.stringify(windows)};
    globalThis.fetch = async (input,init) => {
      const request = new Request(input,init);
      const url = new URL(request.url);
      const {db} = context.getStore();
      if (request.method === 'POST' && url.href === ${JSON.stringify(slack)}) {
        const {text} = await request.json();
        await db.prepare('INSERT INTO fixture_deliveries VALUES (?)').bind(text).run();
        return new Response('ok');
      }
      const account = accounts.get(request.headers.get('authorization'));
      const end = url.searchParams.get('to');
      const bill = bills[end];
      const team = ${JSON.stringify(team)};
      if (!account || !bill || request.method !== 'GET' || request.redirect !== 'manual' ||
        url.origin !== 'https://api.vercel.com' || url.pathname !== '/v1/billing/charges' ||
        url.searchParams.get('teamId') !== team || url.searchParams.size !== 3 || url.searchParams.get('from') !== bill.periodStart) {
        throw new Error('Unexpected outbound request in Vercel incident fixture');
      }
      await db.prepare('INSERT INTO fixture_requests VALUES (?,?,?)').bind(account,bill.periodStart,end).run();
      const common={BillingAccountId:team,SubAccountId:team,BillingCurrency:'USD',
        ChargePeriodStart:bill.periodStart,ChargePeriodEnd:end,ChargeCategory:bill.category,ChargeClass:null};
      const products=${productOnly} && bill.category==='Usage'
        ? bill.date===${JSON.stringify(openingDay)} ? [['existing','Other usage','4'],['sku/edge','Edge compute','6']]
          : [['existing','Other usage','10']]
        : [[undefined,undefined,bill.amount]];
      const lines=products.map(([SkuId,ServiceName,amount])=>JSON.stringify({...common,SkuId,ServiceName}).slice(0,-1)
        + ',"BilledCost":'+amount+'}');
      return new Response(lines.join('\\n'),{headers:{'content-type':'application/jsonl'}});
    };
  `;
}

async function exerciseVercelIncidents(productOnly) {
  const config = JSON.parse(await readFile(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url),'utf8'));
  const built = new URL('../.svelte-kit/cloudflare/worker/',import.meta.url);
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-vercel-incident-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  await cp(built,bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle,'upstream-fixture.mjs');
  await writeFile(fixture,fixtureWorker(config.main,productOnly));
  config.main = fixture;
  config.assets.directory = resolve(dirname(fileURLToPath(new URL('wrangler.json',built))),config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});
  try {
    const origin = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const {DB} = await worker.getEnv();
    const directory = new URL('../../../packages/db/migrations/',import.meta.url);
    for (const file of (await readdir(directory)).filter(name=>name.endsWith('.sql')).sort()) {
      await DB.batch(unstable_splitSqlQuery(await readFile(new URL(file,directory),'utf8')).map(sql=>DB.prepare(sql)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_clock (at_ms INTEGER NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_jobs (connection_id TEXT, observed_at TEXT, history_date TEXT)'),
      DB.prepare('CREATE TABLE fixture_requests (connection_id TEXT, starts TEXT, ends TEXT)'),
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT)')
    ]);
    const startAt = '2026-03-08T18:00:00.000Z';
    const distant = Date.parse('2027-01-01');
    await DB.prepare('INSERT INTO fixture_clock VALUES (?)').bind(Date.parse(startAt)).run();
    const request = (path,options) => server.fetch(new URL(path,origin).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(part=>part.split(';',1)[0]).join('; ');
    await DB.prepare('UPDATE sessions SET expires_at=?').bind(distant).run();
    const act = async (path,fields) => {
      const response = await request(path,{method:'POST',headers:{origin,cookie,accept:'application/json','x-sveltekit-action':'true'},
        body:new URLSearchParams(fields)});
      const payload = await response.json();
      assert.equal(response.status,200,path+' '+JSON.stringify(payload));
      assert.equal(payload.type,'success',JSON.stringify(payload));
    };
    const page = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200,path);
      return response.text();
    };
    for (const {id,label,key} of [primary,peer]) await DB.batch([
      DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
        VALUES (?,'vercel',?,'connected','2026-02-01T00:00:00.000Z',?)`).bind(id,label,distant),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
        .bind(id,await encryptCredentials(encryptionKey,id,{apiKey:key,teamId:team}))
    ]);
    const payer = await accountKey('vercel','team/'+team);
    const seed = DB.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,
      source_ref,focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,
      billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`);
    const provenance = DB.prepare(`INSERT INTO vercel_daily_charge_provenance VALUES (?,?,?,?,?,'usage')`);
    const skuProof = DB.prepare(`INSERT INTO vercel_daily_cost_breakdowns
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products) VALUES (?,?,?,?,?,?)`);
    const baseline = productOnly ? '10' : '1';
    await DB.batch([primary,peer].flatMap(connection=>Array.from({length:connection === primary ? 6 : productOnly ? 0 : 7},(_,index)=>{
      const date = '2026-03-0'+(index+1);
      const {periodStart,periodEnd} = pacificDay(date);
      const key = JSON.stringify([metric,'team/'+team,'USD',periodStart,periodEnd]);
      return [seed.bind(connection.id,key,source,payer,periodStart,periodEnd,date,baseline,metric,periodEnd),
        provenance.bind(connection.id,key,periodEnd,payer,baseline),
        ...(productOnly ? [skuProof.bind(connection.id,key,periodEnd,payer,baseline,
          JSON.stringify([{id:'existing',label:'Other usage',amount:baseline}]))] : [])];
    }).flat()));
    const runCron = async at => {
      await DB.prepare('UPDATE fixture_clock SET at_ms=?').bind(Date.parse(at)).run();
      const result = await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)});
      assert.equal(result.outcome,'ok');
    };
    const collect = async (at,id=primary.id) => {
      const due = DB.prepare('UPDATE connections SET due_at=? WHERE id=?');
      await due.bind(Date.parse(at),id).run();
      await runCron(at);
      const finished = DB.prepare('SELECT 1 FROM fixture_jobs WHERE connection_id=? AND observed_at=? AND history_date IS NULL').bind(id,at);
      for (let attempt=0;attempt<80 && !await finished.first();attempt++) await delay(100);
      assert.ok(await finished.first(),'routine Vercel collection finished '+at);
      await due.bind(distant,id).run();
    };
    const progress = id => DB.prepare(`SELECT last_assessed_day AS assessed,pending_day AS pending FROM cost_anomaly_progress
      WHERE metric_id=? AND connection_id=?`).bind(metric,id).first();
    const event = () => DB.prepare(`SELECT id,opened_day AS day,healthy_days AS healthy,resolved_day AS resolved,
      acknowledged_at AS acknowledged,opening_assessment ->> '$.observed' AS observed FROM cost_anomaly_incidents
      WHERE metric_id=?`).bind(metric).first();
    const select = id => act('/alerts/rules?/saveVercelAnomaly',{vercelConnection:id});
    const deliveries = () => DB.prepare('SELECT message FROM fixture_deliveries ORDER BY rowid').all();
    const samples = () => DB.prepare(`SELECT forecast_date AS date,observed_days AS training,daily_amount AS daily,
      month_end_amount AS month,captured_at AS issuedAt FROM vercel_forecast_samples
      WHERE connection_id=? ORDER BY forecast_date`).bind(primary.id).all();

    await collect(startAt);
    if (productOnly) {
      const selectProducts = id => act('/alerts/rules?/saveVercelAnomaly',{
        vercelConnection:id,vercelProductField:'1',vercelProductConnection:id,vercelProductEnabled:'1'
      });
      assert.match(await page('/alerts/rules'),/data-vercel-product-monitoring="off"/);
      await act('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slack,enabled:'on'});
      await act('/alerts/rules?/saveAnomaly',{notify:'on'});
      await select(primary.id);
      await selectProducts(primary.id);
      assert.match(await page('/alerts/rules'),/data-vercel-product-monitoring="active"/);
      const productId='sku/sku%2Fedge';
      const readIncident=()=>DB.prepare(`SELECT id,opened_day AS day,vercel_product_id AS product,healthy_days AS healthy,
        resolved_day AS resolved,acknowledged_at AS acknowledged,opening_assessment ->> '$.observed' AS observed,
        opening_assessment ->> '$.expected' AS expected FROM cost_anomaly_incidents WHERE vercel_product_id=?`).bind(productId).first();
      await collect(epoch(9));
      await runCron('2026-03-09T08:15:00.000Z');
      const opening=await readIncident();
      assert.ok(opening,'a product incident opens while the account spend stays flat');
      assert.deepEqual([opening.day,opening.product,opening.healthy,opening.observed,opening.expected],[
        openingDay,productId,0,'6','0'
      ]);
      assert.equal(await event(),null);
      const evidence='/costs?'+new URLSearchParams({
        vercelAnomaly:'1',vercelConnection:primary.id,vercelDate:openingDay,vercelProduct:productId
      })+'#vercel-cost-anomaly-title';
      assert.ok((await page('/')).replaceAll('&amp;','&').includes(evidence));
      assert.match(await page(evidence),/data-vercel-product-anomaly="sku\/sku%2Fedge"/);
      await runCron('2026-03-09T08:20:00.000Z');
      const sent=(await deliveries()).results;
      assert.equal(sent.length,1);
      assert.ok(sent[0].message.includes('Edge compute'));
      assert.ok(sent[0].message.includes(evidence));
      assert.ok(!sent[0].message.includes(payer));
      await select(peer.id);
      assert.match(await page('/alerts/rules'),/data-vercel-product-monitoring="off"/);
      await selectProducts(peer.id);
      await collect('2026-03-09T08:25:00.000Z',peer.id);
      assert.equal(await progress(peer.id),null);
      await collect(epoch(10),peer.id);
      await runCron('2026-03-10T08:15:00.000Z');
      assert.equal((await readIncident()).healthy,1);
      assert.deepEqual(await progress(peer.id),{assessed:null,pending:null},'the replacement lacks an account baseline');
      assert.ok((await page('/')).replaceAll('&amp;','&').includes(evidence),'the replacement payer retains the opening evidence link');
      await act('/costs?/acknowledgeAnomaly&incident='+opening.id,{id:opening.id});
      assert.ok((await readIncident()).acknowledged);
      assert.ok(!(await page('/')).includes('data-attention-id="anomaly:'+opening.id+'"'));

      await collect(epoch(11),peer.id);
      assert.equal((await progress(peer.id)).pending,null,'purchase is not a recovery sample');
      await collect(epoch(12),peer.id);
      await runCron('2026-03-12T08:15:00.000Z');
      assert.deepEqual([(await readIncident()).healthy,(await readIncident()).resolved],[1,null]);
      await collect(epoch(13),peer.id);
      await runCron('2026-03-13T08:15:00.000Z');
      assert.deepEqual([(await readIncident()).healthy,(await readIncident()).resolved],[2,'2026-03-12']);
      assert.equal((await deliveries()).results.length,1);
      assert.equal(await DB.prepare('SELECT count(*) AS n FROM cost_anomaly_incidents').first('n'),1);
      return;
    }
    const firstForecast={date:'2026-03-08',training:7,daily:'1',month:'31',issuedAt:startAt};
    assert.deepEqual((await samples()).results,[firstForecast]);
    assert.equal(await progress(primary.id),null,'initial collection leaves monitoring disabled');
    assert.match(await page('/alerts/rules'),/name="vercelConnection"/);
    await act('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:slack,enabled:'on'});
    await act('/alerts/rules?/saveAnomaly',{notify:'on'});
    await select(primary.id);
    await collect(epoch(9));
    assert.equal((await progress(primary.id)).pending,openingDay);
    assert.deepEqual(await DB.prepare('SELECT starts,ends FROM fixture_requests WHERE ends=?')
      .bind('2026-03-09T07:00:00.000Z').first(),{starts:'2026-03-08T08:00:00.000Z',ends:'2026-03-09T07:00:00.000Z'});

    await runCron('2026-03-09T08:15:00.000Z');
    const opened = await event();
    assert.deepEqual([opened.day,opened.healthy,opened.observed],[openingDay,0,spike]);
    assert.deepEqual(await progress(primary.id),{assessed:openingDay,pending:null});
    assert.equal(await DB.prepare('SELECT last_assessed_day FROM vercel_cost_anomaly_assessed_days WHERE billing_account_key=?')
      .bind(payer).first('last_assessed_day'),openingDay);
    const evidencePath = '/costs?vercelAnomaly=1&vercelConnection='+primary.id+'&vercelDate='+openingDay+'#vercel-cost-anomaly-title';
    assert.ok((await page('/')).replaceAll('&amp;','&').includes(evidencePath));
    await runCron('2026-03-09T08:20:00.000Z');
    const sent = (await deliveries()).results;
    assert.equal(sent.length,1);
    assert.ok(sent[0].message.includes('America/Los_Angeles'));
    assert.ok(sent[0].message.includes(evidencePath));
    assert.ok(!sent[0].message.includes(payer));

    await select(peer.id);
    await collect('2026-03-09T08:25:00.000Z',peer.id);
    assert.equal(await progress(peer.id),null,'another credential cannot process an already assessed payer day');
    await collect(epoch(10),peer.id);
    await runCron('2026-03-10T08:15:00.000Z');
    assert.equal((await event()).healthy,1);
    const switchedPage = (await page('/')).replaceAll('&amp;','&');
    const activeRows = switchedPage.match(new RegExp('data-attention-id="anomaly:'+opened.id+'"','g'));
    assert.equal(activeRows?.length,1);
    assert.ok(switchedPage.includes(evidencePath),'the original evidence is still reachable with a replacement credential');
    await select(primary.id);
    await act('/costs?/acknowledgeAnomaly&incident='+opened.id,{id:opened.id});
    assert.ok((await event()).acknowledged);
    await collect(epoch(11));
    assert.equal((await progress(primary.id)).pending,null,'a fixed-fee day is not scheduled for spend analysis');
    await collect(epoch(12));
    await runCron('2026-03-12T08:15:00.000Z');
    assert.deepEqual([(await event()).healthy,(await event()).resolved],[1,null]);
    await collect(epoch(13));
    await runCron('2026-03-13T08:15:00.000Z');
    assert.deepEqual([(await event()).healthy,(await event()).resolved],[2,'2026-03-12']);
    assert.equal(await DB.prepare('SELECT count(*) AS n FROM cost_anomaly_incidents WHERE metric_id=?').bind(metric).first('n'),1);
    assert.equal(await DB.prepare('SELECT count(*) AS n FROM fixture_requests').first('n'),7);
    assert.equal((await deliveries()).results.length,1);

    const budgetTarget=JSON.stringify([primary.id,'account',metric,'USD']);
    await act('/alerts/rules?/saveBudget',{target:budgetTarget,revision:'',threshold:'70',notify:'on'});
    const budget=()=>DB.prepare(`SELECT id,amount,period_start AS start,period_end AS end,resolved_at AS resolved
      FROM threshold_alerts WHERE connection_id=? AND kind='budget_threshold' AND metric_id=?`).bind(primary.id,metric).first();
    const waiting=await page('/');
    assert.ok(waiting.includes('data-budget-state="waiting" data-budget-connection="'+primary.id+'"'));
    assert.ok(waiting.includes('data-budget-time-zone="America/Los_Angeles"'));
    assert.equal(await budget(),null,'the peer receipt alone cannot fill the selected connection’s missing day');

    await act('/connections/'+primary.id+'?/history',{from:'2026-03-09',to:'2026-03-09'});
    const historyJob=DB.prepare("SELECT 1 FROM fixture_jobs WHERE connection_id=? AND history_date='2026-03-09'")
      .bind(primary.id);
    for (let attempt=0;attempt<80 && !await historyJob.first();attempt++) await delay(100);
    assert.ok(await historyJob.first(),'backfill collected the missing native day');
    const archived=(await samples()).results;
    assert.deepEqual(archived.map(({date})=>date),['2026-03-08','2026-03-09'],
      'incomplete training and history replays do not invent historical forecasts');
    assert.deepEqual(archived[0],firstForecast);
    const budgetEvent=await budget();
    assert.deepEqual([budgetEvent?.amount,budgetEvent?.start,budgetEvent?.end,budgetEvent?.resolved],[
      '72.125000000000000001','2026-03-01T08:00:00.000Z','2026-04-01T07:00:00.000Z',null
    ]);
    const over=await page('/');
    assert.ok(over.includes('data-budget-amount="72.125000000000000001"'));
    assert.ok(over.includes('data-budget-difference="-2.125000000000000001"'));
    assert.ok(over.includes('data-attention-id="budget:'+budgetEvent.id+'"'));
    const budgetScope = { connection:primary.id, section:'billing', currency:'USD', from:'2026-03-01', to:'2026-03-12' };
    const scopedOver = await page('/?'+new URLSearchParams(budgetScope));
    assert.match(scopedOver,/data-overview-budget-state="ready"/);
    assert.match(scopedOver,/data-overview-budget-period-start="2026-03-01T08:00:00\.000Z"/);
    assert.match(scopedOver,/data-budget-time-zone="America\/Los_Angeles"/);
    assert.match(scopedOver,/data-budget-actual-through="2026-03-12"/);
    assert.match(scopedOver,/data-budget-amount="72\.125000000000000001"/);
    assert.match(scopedOver,/data-budget-difference="-2\.125000000000000001"/);
    const cropped = await page('/?'+new URLSearchParams({...budgetScope,to:'2026-03-11'}));
    assert.match(cropped,/data-overview-budget-state="unsupported_period"/);
    assert.doesNotMatch(cropped,/data-budget-(?:amount|difference)=/);
    await runCron('2026-03-13T08:20:00.000Z');
    const thresholdMessages=(await deliveries()).results;
    assert.equal(thresholdMessages.length,2);
    assert.match(thresholdMessages[1].message,/March 2026 \(America\/Los_Angeles\)/);
    assert.ok(thresholdMessages[1].message.includes('/dashboards/vercel?connection='+primary.id+'&section=billing&from=2026-03-01'));

    await collect(epoch(14));
    assert.ok((await budget()).resolved,'a signed FOCUS credit can bring actual spend below the recovery threshold');
    const recovered=await page('/');
    assert.ok(recovered.includes('data-budget-amount="62.125000000000000001"'));
    assert.ok(recovered.includes('data-budget-difference="7.874999999999999999"'));
    assert.ok(!recovered.includes('data-attention-id="budget:'+budgetEvent.id+'"'));
    assert.equal((await deliveries()).results.length,2);
    assert.deepEqual((await samples()).results,archived,'negative training does not create a prediction');
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
}

test('Vercel monitors Pacific usage anomalies and budgets using saved charges', {timeout:45_000},
  () => exerciseVercelIncidents(false));
test('Vercel product incidents open independently, notify once per payer and recover across verified Pacific days', {timeout:45_000},
  () => exerciseVercelIncidents(true));
