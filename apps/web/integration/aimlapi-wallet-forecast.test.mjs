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
const label = 'Synthetic model wallet';
const apiKey = 'AIMLTEST-synthetic-wallet-key';
const days = ['2026-02-23', '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01'];
const now = '2026-03-02T12:00:00.000Z';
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
      return context.run({...state, db:env.DB}, () => worker[name](event,env,ctx));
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
        if (url.pathname === '/v2/billing/detail') return mode === 'fallback' ? Response.json({current_balance:3.5,currency:'USD'}) :
          Response.json({user_id:485371962,email:'fixture-private@example.invalid',current_balance:3.5,currency:'USD',
            autotopup_settings:{is_enabled:true,threshold:4,amount:20,currency:'USD'}});
        if (url.pathname === '/v2/billing' && mode === 'fallback') return Response.json({current_balance:27,currency:'USD'});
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
      const debit = {created_at:date+'T12:00:00Z',direction:'CHARGE',type:'MODEL_USAGE',amount:{usd:1,credits:100},
        model:'fixture/chat',reference_id:'private-inference-'+date};
      if (q.size === 5 && q.get('direction') === 'CHARGE' && q.get('type') === 'MODEL_USAGE') return page([debit]);
      if (q.size !== 3) throw Error('Unexpected ledger filters');
      return page([{...debit,created_at:date+'T16:00:00Z',direction:'TOPUP',type:'PAYMENT',amount:{usd:44,credits:4400},model:null,reference_id:'private-payment'},
        {...debit,created_at:date+'T14:00:00Z',direction:'TOPUP',type:'REFUND',amount:{usd:9,credits:900},model:null,reference_id:'private-refund'},debit]);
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

test('AI/ML API Queue collection projects posted USD wallet debits consistently in Costs, Overview, REST and MCP', {timeout:70_000}, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-aimlapi-wallet-'));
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
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'UTC',displayCurrency:'USD'})});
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
    const values = await action('/settings?/createToken',{label:'Wallet integration',days:'1'});
    const bearer = {authorization:'Bearer '+values[values[0].token]};
    await DB.batch([
      DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'aimlapi',?,'connected',?,?)`)
        .bind(connectionId,label,now,future),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
        .bind(connectionId,await encryptCredentials(encryptionKey,connectionId,{apiKey}))
    ]);
    const countReads = () => DB.prepare('SELECT COUNT(*) AS count FROM fixture_reads').first('count');
    const receipts = DB.prepare('SELECT * FROM aimlapi_wallet_forecast_receipts WHERE connection_id=?').bind(connectionId);
    for (const date of days.slice(0,-1)) {
      await action('/connections/'+connectionId+'?/history',{from:date,to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(connectionId);
      assert.deepEqual(await until(progress,row=>row.status!=='pending'),{status:'completed',last_error:null},date);
    }
    assert.equal(await receipts.first(),null);
    assert.equal(await countReads(),6*4);
    const collect = async (at,mode) => {
      await DB.batch([
        DB.prepare('UPDATE fixture_state SET at_ms=?,mode=?').bind(Date.parse(at),mode),
        DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(Date.parse(at),connectionId)
      ]);
      assert.equal((await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)})).outcome,'ok');
      return until(DB.prepare('SELECT last_collected_at,status,last_error,lease_token FROM connections WHERE id=?').bind(connectionId),
        row=>row.last_collected_at===at && row.lease_token===null);
    };
    const normal = await collect(now,'normal');
    assert.deepEqual([normal.status,normal.last_error],['connected',null]);
    assert.equal(await countReads(),6*4+5);
    const {results:charges} = await DB.prepare('SELECT reported_date,reported_cost,billed_cost FROM cost_records WHERE connection_id=? ORDER BY reported_date')
      .bind(connectionId).all();
    assert.deepEqual(charges,days.map(date=>({reported_date:date,reported_cost:'1',billed_cost:null})));
    const receipt = await receipts.first();
    assert.match(receipt?.billing_account_key ?? '',/^[a-f0-9]{64}$/);
    assert.deepEqual([receipt.posting_date,receipt.observed_at,receipt.debit_observed_at,receipt.auto_top_up_enabled], [days.at(-1),now,now,1]);
    assert.doesNotMatch(JSON.stringify(receipt),sensitive);

    const forecasts = async () => {
      const response = await request('/api/v1/balance-forecasts?'+new URLSearchParams({connectionId}),{headers:bearer});
      assert.equal(response.status,200);
      const {data} = await response.json();
      const rpc = await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_balance_forecasts',arguments:{connectionId}}})});
      assert.equal(rpc.status,200);
      const message = await rpc.json();
      assert.deepEqual(message.result?.structuredContent?.data,data);
      assert.doesNotMatch(JSON.stringify([message,data]),sensitive);
      return data;
    };
    const {rows,truncated} = await forecasts();
    assert.equal(truncated,false);
    assert.equal(rows.length,1);
    const [row] = rows, projectedAt = '2026-03-06T00:00:00.000Z';
    assert.deepEqual([row.connectionId,row.providerId,row.metricId,row.resourceId,row.method,row.reason,row.observedDays,row.autoTopUpEnabled],
      [connectionId,'aimlapi','aimlapi.wallet_balance','account','posted_usage_no_funding','projected',7,true]);
    assert.equal(row.sourceRef,'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions');
    assert.deepEqual([row.balance,row.averageDailyDebit],[{amount:'3.5',currency:'USD'},{amount:'1',currency:'USD'}]);
    assert.deepEqual([row.observedAt,row.exhaustionAt,row.sampleStart,row.sampleEnd,row.sampleTimeZone], [now,projectedAt,days[0],'2026-03-02','UTC']);
    assert.deepEqual(row.scenarioRange,{earliestAt:projectedAt,latestAt:projectedAt});
    for (const [path,title] of [['/costs','balance-forecast-title'],['/','dashboard-wallet-title']]) {
      const page = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(page.status,200,path);
      const html = await page.text();
      const panel = html.match(new RegExp('<section\\b[^>]*aria-labelledby="'+title+'"[^>]*>[\\s\\S]*?</section>'))?.[0] ?? '';
      assert.ok(panel.includes(label),path);
      assert.ok(panel.includes('datetime="'+projectedAt+'"'),path);
      assert.match(panel,/automatic top-ups are enabled/);
      assert.match(panel,/no funds are added/);
      assert.doesNotMatch(html,sensitive);
    }
    assert.equal(await countReads(),6*4+5);

    await collect('2026-03-02T13:00:00.000Z','fallback');
    assert.equal(await DB.prepare("SELECT value FROM metric_current WHERE connection_id=? AND metric_id='aimlapi.wallet_balance'").bind(connectionId).first('value'),'27');
    assert.equal(await receipts.first(),null);
    const fallback = await forecasts();
    assert.ok(fallback.rows.every(row=>row.exhaustionAt===null && row.reason!=='projected'));
    assert.equal(await countReads(),6*4+5+5);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
