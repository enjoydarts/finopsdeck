import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { encryptCredentials } from '../../../packages/core/src/security.ts';

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const connectionId = 'a1000000-0000-4000-8000-000000000001';
const label = 'Synthetic monthly model cost';
const apiKey = 'AIMLTEST-synthetic-wallet-key';
const days = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'];
const now = '2026-03-04T12:00:00.000Z';
const sensitive = /AIMLTEST|485371962|fixture-private@|private-inference|private-payment|private-refund/;
const token = () => randomBytes(32).toString('base64url');

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.at_ms ?? RealDate.now(); }
    };
    const clocked = name => async (event, env, ctx) => {
      const state = await env.DB.prepare('SELECT at_ms, mode FROM fixture_state').first();
      // Use the same controlled instant for D1's write-time day boundary as for the Worker.
      const DB = new Proxy(env.DB, {get(binding,key) {
        if (key === 'prepare') return sql => binding.prepare(sql.includes('INSERT INTO aimlapi_month_end_forecasts')
          ? sql.replaceAll("strftime('%Y-%m-%dT%H:%M:%fZ','now')",
            "strftime('%Y-%m-%dT%H:%M:%fZ',(SELECT at_ms/1000.0 FROM fixture_state),'unixepoch')") : sql);
        const value = Reflect.get(binding,key,binding);
        return typeof value === 'function' ? value.bind(binding) : value;
      }});
      return context.run({...state, db:env.DB}, () => worker[name](event,{...env,DB},ctx));
    };
    export default {...worker, fetch:clocked('fetch'), queue:clocked('queue'), scheduled:clocked('scheduled')};

    const days = ${JSON.stringify(days)};
    const page = data => Response.json({data, pagination:{has_more:false, next_cursor:null}});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init), url = new URL(request.url), q = url.searchParams;
      const {db,mode} = context.getStore();
      await db.prepare('INSERT INTO fixture_reads VALUES (?)').bind(url.href).run();
      if (request.method !== 'GET' || request.redirect !== 'manual' || url.origin !== 'https://api.aimlapi.com' ||
          request.headers.get('authorization') !== ${JSON.stringify('Bearer ' + apiKey)}) throw Error('Unexpected wallet request');
      if (!url.search) {
        if (url.pathname === '/v2/billing/detail') return Response.json({user_id:485371962,email:'fixture-private@example.invalid',current_balance:3.5,currency:'USD',
            autotopup_settings:{is_enabled:true,threshold:4,amount:20,currency:'USD'}});
        if (url.pathname === '/v1/billing/balance') return Response.json({balance:'904323',lowBalance:false,lowBalanceThreshold:100,lastUpdated:new Date().toISOString()});
      }
      const usage = url.pathname === '/v2/usage/detail', start = q.get(usage ? 'start' : 'from'), end = q.get(usage ? 'end' : 'to');
      const date = start?.slice(0,10);
      if (!days.includes(date) || start !== date+'T00:00:00.000Z' || end !== new Date(Date.parse(start)+86400000).toISOString()) {
        throw Error('Unexpected wallet reporting window');
      }
      if (usage && q.size === 4 && q.get('tz') === 'UTC' && q.get('group_by') === 'day,model') {
        return Response.json({api_key_prefix:null,start,end,spend:16,currency:'USD',requests:1,
          models:[{model:'fixture/chat',spend:16,requests:1}],groups:[{day:date,model:'fixture/chat',spend:16,
            tokens:{input:4,output:2,total:6},requests:{total:1,charged:1,succeeded:1,failed:0}}]});
      }
      if (url.pathname !== '/v2/billing/transactions' || q.get('limit') !== '100') throw Error('Unexpected wallet route');
      const amount = date===days[1] && mode!=='normal' ? 2 : [1.25,0,1.75,4][days.indexOf(date)];
      const debit = {created_at:date+'T12:00:00Z',direction:'CHARGE',type:'MODEL_USAGE',amount:{usd:amount,credits:amount*100},
        model:'fixture/chat',reference_id:'private-inference-'+date};
      if (q.size === 5 && q.get('direction') === 'CHARGE' && q.get('type') === 'MODEL_USAGE') return page(amount ? [debit] : []);
      if (q.size !== 3) throw Error('Unexpected ledger filters');
      const modelCharges = !amount ? [] : mode==='mismatch' && date===days[1]
        ? [{...debit,amount:{usd:1,credits:100}}] : [debit];
      return page([{...debit,created_at:date+'T16:00:00Z',direction:'TOPUP',type:'PAYMENT',amount:{usd:44,credits:4400},model:null,reference_id:'private-payment'},
        {...debit,created_at:date+'T14:00:00Z',direction:'TOPUP',type:'REFUND',amount:{usd:9,credits:900},model:null,reference_id:'private-refund'},...modelCharges]);
    };
  `;
}

async function until(statement, accepted) {
  let row;
  for (let attempt = 0; attempt < 80; attempt++) {
    row = await statement.first();
    if (row && accepted(row)) return row;
    await delay(100);
  }
  assert.fail('Collection did not finish: ' + JSON.stringify(row));
}

test('AI/ML API Queue evidence forecasts UTC month-end model charges and scores the saved issue in Costs, Overview, REST and MCP', {timeout:70_000}, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-aimlapi-month-'));
  const bundle = join(root, 'worker'), configPath = join(root, 'wrangler.json');
  await cp(dirname(built), bundle, {recursive:true, filter:path => !basename(path).startsWith('.dev.vars')});
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  await writeFile(configPath, JSON.stringify(config));
  const setupToken = token(), encryptionKey = token();
  const server = createTestHarness({root, workers:[{configPath, secrets:{SETUP_TOKEN:setupToken, DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});
  try {
    const base = (await server.listen()).url.origin, worker = server.getWorker();
    const {DB} = await worker.getEnv();
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const future = Date.parse('2026-03-15T00:00:00Z');
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL, mode TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_reads (url TEXT NOT NULL)'),
      DB.prepare("INSERT INTO fixture_state VALUES (?, 'normal')").bind(Date.parse(now)),
      DB.prepare('INSERT INTO fx_ecb_refresh (id,next_at) VALUES (1,?)').bind(future)
    ]);
    const request = (path, options) => server.fetch(new URL(path,base).href, {redirect:'manual', ...options});
    const setup = await request('/setup', {method:'POST', headers:{origin:base, accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';',1)[0]).join('; ');
    const action = async (path, fields) => {
      const response = await request(path, {method:'POST', headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
      const body = await response.text();
      assert.equal(response.status, 200, path+' '+body);
      const result = JSON.parse(body);
      assert.equal(result.type, 'success', body);
      return JSON.parse(result.data);
    };
    const values = await action('/settings?/createToken',{label:'Month-end integration',days:'7'});
    const bearer = {authorization:'Bearer '+values[values[0].token]};
    await DB.batch([
      DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'aimlapi',?,'connected',?,?)`)
        .bind(connectionId,label,now,future),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
        .bind(connectionId,await encryptCredentials(encryptionKey,connectionId,{apiKey}))
    ]);
    const countReads = () => DB.prepare('SELECT COUNT(*) AS count FROM fixture_reads').first('count');
    const setClock = (at, mode = 'normal') => DB.prepare('UPDATE fixture_state SET at_ms=?,mode=?')
      .bind(Date.parse(at),mode).run();
    const importDay = async (date,error=null) => {
      // The scheduler serves a due regular snapshot before history.
      await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(future,connectionId).run();
      await action('/connections/'+connectionId+'?/history',{from:date,to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(connectionId);
      assert.deepEqual(await until(progress,row=>row.status!=='pending'),{status:'completed',last_error:error},date);
    };
    const collect = async (at) => {
      await setClock(at);
      await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(Date.parse(at),connectionId).run();
      assert.equal((await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)})).outcome,'ok');
      const status = DB.prepare('SELECT last_collected_at,status,last_error,lease_token FROM connections WHERE id=?').bind(connectionId);
      const saved = await until(status,row=>row.last_collected_at===at && row.lease_token===null);
      assert.deepEqual([saved.status,saved.last_error],['connected',null]);
    };
    const forecast = async () => {
      const response = await request('/api/v1/forecast?'+new URLSearchParams({connectionId}),{headers:bearer});
      assert.equal(response.status,200);
      const {data,meta} = await response.json();
      assert.ok(meta.aimlapiCoverage,'AI/ML API coverage must be published by the forecast endpoint');
      const rpc = await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_forecast',arguments:{connectionId}}})});
      assert.equal(rpc.status,200);
      const message = await rpc.json();
      const {asOf,nextCursor,...summary} = meta;
      assert.equal(nextCursor,null);
      assert.deepEqual(message.result?.structuredContent,{data:{rows:data,...summary},asOf});
      assert.doesNotMatch(JSON.stringify([data,meta,message]),sensitive);
      return {rows:data.filter(row=>row.providerId==='aimlapi'),coverage:meta.aimlapiCoverage};
    };
    const money = amount => ({amount,currency:'USD'});
    const htmlFor = async path => {
      const page = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(page.status,200,path);
      const html = await page.text();
      assert.doesNotMatch(html,sensitive);
      return html;
    };

    for (const date of days.slice(0,2)) await importDay(date);
    await collect(now);
    assert.equal(await countReads(),2*4+5);
    const first = await forecast();
    assert.equal(first.coverage.state,'ready');
    assert.deepEqual(first.coverage.missingDates,[]);
    assert.equal(first.coverage.expectedThrough,'2026-03-04');
    assert.equal(first.rows.length,1);
    const [row] = first.rows;
    assert.equal(row.metricId,'aimlapi.daily_reported_model_cost');
    assert.equal(row.lastObservedAt,now);
    assert.equal(row.observedThrough,'2026-03-04');
    assert.equal(row.observedDays,3);
    assert.equal(row.reason,'projected');
    assert.deepEqual(row.forecast,money('31'));
    assert.deepEqual(row.scenarioRange,{low:money('3'),high:money('52')});
    assert.equal(row.backtest,null);
    assert.equal(row.fixedCosts,null);
    const sample = DB.prepare(`SELECT captured_at,observed_days,daily_amount,month_end_amount
      FROM aimlapi_month_end_forecasts WHERE connection_id=? AND forecast_date='2026-03-04'`).bind(connectionId);
    const issued = await until(sample,()=>true);
    assert.deepEqual(issued,{captured_at:now,observed_days:3,daily_amount:'1',month_end_amount:'31'});
    const posted = DB.prepare('SELECT amount FROM aimlapi_model_cost_days WHERE connection_id=? AND posting_date=?').bind(connectionId,days[1]);
    assert.deepEqual(await posted.first(),{amount:'0'});
    for (const path of ['/','/costs']) {
      const html = await htmlFor(path);
      assert.match(html,/data-aimlapi-forecast-state="ready"/);
      const tag = html.match(/<[^>]*data-forecast-provider="aimlapi"[^>]*>/g) ?? [];
      assert.equal(tag.length,1,path);
      assert.match(tag[0],/data-forecast-amount="31"/);
    }
    assert.equal(await countReads(),2*4+5);

    await collect('2026-03-05T12:00:00.000Z');
    const scored = await forecast();
    assert.deepEqual(scored.rows[0].backtest,{scoredDays:1,meanAbsoluteError:money('3')});
    assert.deepEqual(scored.rows[0].forecast,money('54.25'));
    await setClock('2026-03-05T13:00:00.000Z','corrected');
    await importDay(days[1]);
    assert.deepEqual(await posted.first(),{amount:'2'});
    const revised = await forecast();
    assert.deepEqual(revised.rows[0].forecast,money('69.75'));
    assert.deepEqual(revised.rows[0].backtest,scored.rows[0].backtest);
    assert.deepEqual(await sample.first(),issued);
    await setClock('2026-03-05T14:00:00.000Z','mismatch');
    await importDay(days[1],'invalid_response');
    assert.deepEqual(await posted.first(),{amount:null});
    const disputed = await forecast();
    assert.deepEqual(disputed.coverage.missingDates,[days[1]]);
    assert.equal(disputed.rows[0].forecast,null);
    const costs = await htmlFor('/costs?aimlapiForecastConnection='+connectionId);
    assert.match(costs,/data-aimlapi-forecast-missing-dates/);
    assert.equal(await countReads(),2*4+2*5+2*4);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
