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
  ['2026-03-10','50','Purchase'],['2026-03-11','1','Usage'],['2026-03-12','1','Usage']
].map(([date,amount,category])=>{
  const {periodStart,periodEnd} = pacificDay(date);
  return [periodEnd,{date,amount,category,periodStart}];
}));

function fixtureWorker(entrypoint) {
  return `
    import worker from ${JSON.stringify('./'+basename(entrypoint))};
    import {AsyncLocalStorage} from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now ?? ActualDate.now(); }
    };
    const withClock = name => async (event,env,ctx) => {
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
      const row = JSON.stringify({BillingAccountId:team,SubAccountId:team,BillingCurrency:'USD',
        ChargePeriodStart:bill.periodStart,ChargePeriodEnd:end,ChargeCategory:bill.category,ChargeClass:null});
      return new Response(row.slice(0,-1) + ',"BilledCost":' + bill.amount + '}',{headers:{'content-type':'application/jsonl'}});
    };
  `;
}

test('Vercel monitors classified Pacific usage once per payer and recovers on consecutive verified days', {timeout:45_000}, async () => {
  const config = JSON.parse(await readFile(new URL('../.svelte-kit/cloudflare/worker/wrangler.json',import.meta.url),'utf8'));
  const built = new URL('../.svelte-kit/cloudflare/worker/',import.meta.url);
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-vercel-incident-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  await cp(built,bundle,{recursive:true,filter:path=>!basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle,'upstream-fixture.mjs');
  await writeFile(fixture,fixtureWorker(config.main));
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
      assert.equal(response.status,200,path);
      const payload = await response.json();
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
      VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,'1',?,'daily','account','complete',?)`);
    const provenance = DB.prepare(`INSERT INTO vercel_daily_charge_provenance VALUES (?,?,?,?,'1','usage')`);
    await DB.batch([primary,peer].flatMap(connection=>Array.from({length:connection === primary ? 6 : 7},(_,index)=>{
      const date = '2026-03-0'+(index+1);
      const {periodStart,periodEnd} = pacificDay(date);
      const key = JSON.stringify([metric,'team/'+team,'USD',periodStart,periodEnd]);
      return [seed.bind(connection.id,key,source,payer,periodStart,periodEnd,date,metric,periodEnd),
        provenance.bind(connection.id,key,periodEnd,payer)];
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

    await collect(startAt);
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
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
