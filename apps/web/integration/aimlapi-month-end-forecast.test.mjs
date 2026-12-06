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
const apiKey = 'AIMLTEST-synthetic-wallet-key';
const webhook = 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/aimlapi-local-notice';
const sensitive = /AIMLTEST|485371962|fixture-private@|private-inference|private-payment|private-refund/;
const token = () => randomBytes(32).toString('base64url');

function workerFixture(entrypoint, amounts, revisedDate, chargesByDay, revisedCharges) {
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
      let anomalyEvidenceQueries = 0;
      // Use the same controlled instant for D1's write-time day boundary as for the Worker.
      const DB = new Proxy(env.DB, {get(binding,key) {
        if (key === 'prepare') return sql => {
          if (sql.includes('aimlapi_model_cost_days') && sql.includes('cost_anomaly_thresholds')) anomalyEvidenceQueries++;
          const instantSql = '(SELECT at_ms/1000.0 FROM fixture_state)';
          if (sql.includes('INSERT INTO aimlapi_month_end_forecasts')) {
            sql = sql.replaceAll("strftime('%Y-%m-%dT%H:%M:%fZ','now')",
              "strftime('%Y-%m-%dT%H:%M:%fZ'," + instantSql + ",'unixepoch')");
          }
          if (sql.includes('aimlapi_snapshot') && sql.includes("p.pending_day=date('now','-1 day')")) {
            const rollover = state.mode === 'rollover-commit' &&
              (sql.includes('INSERT INTO cost_anomaly_incidents') || sql.includes('UPDATE cost_anomaly_progress'));
            sql = sql.replace("date('now','-1 day')",
              'date(' + instantSql + ",'unixepoch','" + (rollover ? '0 days' : '-1 day') + "')");
          }
          return binding.prepare(sql);
        };
        const value = Reflect.get(binding,key,binding);
        return typeof value === 'function' ? value.bind(binding) : value;
      }});
      const result = await context.run({...state, db:env.DB}, () => worker[name](event,{...env,DB},ctx));
      if (name !== 'fetch' || new URL(event.url).pathname !== '/costs') return result;
      const response = new Response(result.body,result);
      response.headers.set('x-fixture-aimlapi-review-queries',String(anomalyEvidenceQueries));
      return response;
    };
    export default {...worker, fetch:clocked('fetch'), queue:clocked('queue'), scheduled:clocked('scheduled')};

    const amounts = ${JSON.stringify(amounts)};
    const revisedDate = ${JSON.stringify(revisedDate)};
    const chargesByDay = ${JSON.stringify(chargesByDay)};
    const revisedCharges = ${JSON.stringify(revisedCharges)};
    const page = data => Response.json({data, pagination:{has_more:false, next_cursor:null}});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init), url = new URL(request.url), q = url.searchParams;
      const {db,mode} = context.getStore();
      if (request.method === 'POST' && url.href === ${JSON.stringify(webhook)}) {
        const {text} = await request.json();
        const status = mode === 'retry-notice' ? 429 : 200;
        await db.prepare('INSERT INTO fixture_deliveries VALUES (?,?)').bind(text,status).run();
        return new Response(status === 200 ? 'ok' : 'rate limited',{status,headers:{'retry-after':'60'}});
      }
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
      if ((!Object.hasOwn(amounts,date) && !Object.hasOwn(chargesByDay,date)) || start !== date+'T00:00:00.000Z' ||
          end !== new Date(Date.parse(start)+86400000).toISOString()) {
        throw Error('Unexpected wallet reporting window');
      }
      if (usage && q.size === 4 && q.get('tz') === 'UTC' && q.get('group_by') === 'day,model') {
        return Response.json({api_key_prefix:null,start,end,spend:16,currency:'USD',requests:1,
          models:[{model:'fixture/chat',spend:16,requests:1}],groups:[{day:date,model:'fixture/chat',spend:16,
            tokens:{input:4,output:2,total:6},requests:{total:1,charged:1,succeeded:1,failed:0}}]});
      }
      if (url.pathname !== '/v2/billing/transactions' || q.get('limit') !== '100') throw Error('Unexpected wallet route');
      const amount = date===revisedDate && (mode==='corrected' || mode==='mismatch') ? 2 : amounts[date];
      const correction = date===revisedDate && mode==='corrected' ? revisedCharges : undefined;
      const entries = correction ?? chargesByDay[date] ?? (amount ? [['fixture/chat', amount]] : []);
      const debitStart = Date.parse(date+'T12:00:00Z');
      const debits = entries.map(([model,usd],index)=>({created_at:new Date(debitStart-index*1000).toISOString(),direction:'CHARGE',type:'MODEL_USAGE',
        amount:{usd,credits:usd*100},model,reference_id:'private-inference-'+date+'-'+index}));
      if (q.size === 5 && q.get('direction') === 'CHARGE' && q.get('type') === 'MODEL_USAGE') return page(debits);
      if (q.size !== 3) throw Error('Unexpected ledger filters');
      const modelCharges = mode==='mismatch' && date===revisedDate
        ? [{...debits[0],amount:{usd:1,credits:100}}] : debits;
      return page([{created_at:date+'T16:00:00Z',direction:'TOPUP',type:'PAYMENT',amount:{usd:44,credits:4400},model:null,reference_id:'private-payment'},
        {created_at:date+'T14:00:00Z',direction:'TOPUP',type:'REFUND',amount:{usd:9,credits:900},model:null,reference_id:'private-refund'},...modelCharges]);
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

async function withAimlapiWorker({label,now,amounts={},revisedDate,chargesByDay={},revisedCharges},check) {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-aimlapi-month-'));
  const bundle = join(root, 'worker'), configPath = join(root, 'wrangler.json');
  await cp(dirname(built), bundle, {recursive:true, filter:path => !basename(path).startsWith('.dev.vars')});
  // The installed adapter uses the process binding unless the request supplies platform.env.
  const adapterFile = join(bundle, 'index.js');
  const adapter = await readFile(adapterFile, 'utf8');
  const responseOptions = 'server.respond(req, {';
  assert.equal(adapter.split(responseOptions).length,2);
  await writeFile(adapterFile,adapter.replace(responseOptions,responseOptions + ' platform: { env },'));
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await writeFile(fixture, workerFixture(config.main,amounts,revisedDate,chargesByDay,revisedCharges));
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
      DB.prepare('CREATE TABLE fixture_deliveries (message TEXT NOT NULL, status INTEGER NOT NULL)'),
      DB.prepare("INSERT INTO fixture_state VALUES (?, 'normal')").bind(Date.parse(now)),
      DB.prepare('INSERT INTO fx_ecb_refresh (id,next_at) VALUES (1,?)').bind(future)
    ]);
    const request = (path, options) => server.fetch(new URL(path,base).href, {redirect:'manual', ...options});
    const setup = await request('/setup', {method:'POST', headers:{origin:base, accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'Asia/Tokyo',displayCurrency:'USD'})});
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';',1)[0]).join('; ');
    const postMember = (path,fields) => request(path,{method:'POST',headers:{origin:base,cookie,accept:'text/html'},
      body:new URLSearchParams(fields)});
    const action = async (path, fields) => {
      const response = await request(path, {method:'POST', headers:{origin:base,cookie,accept:'application/json','x-sveltekit-action':'true'},body:new URLSearchParams(fields)});
      const body = await response.text();
      assert.equal(response.status, 200, path+' '+body);
      const result = JSON.parse(body);
      assert.equal(result.type, 'success', body);
      return JSON.parse(result.data);
    };
    const values = await action('/settings?/createToken',{label:'Stored cost integration',days:'7'});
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
    const runCron = async (at,mode='normal') => {
      await setClock(at,mode);
      assert.equal((await worker.scheduled({cron:'*/5 * * * *',scheduledTime:new Date(at)})).outcome,'ok');
    };
    const collect = async (at,id=connectionId) => {
      await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(Date.parse(at),id).run();
      await runCron(at);
      const status = DB.prepare('SELECT last_collected_at,status,last_error,lease_token FROM connections WHERE id=?').bind(id);
      const saved = await until(status,row=>row.last_collected_at===at && row.lease_token===null);
      assert.deepEqual([saved.status,saved.last_error],['connected',null]);
    };
    const addPeer = async (id,peerLabel) => DB.batch([
      DB.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'aimlapi',?,'connected',?,?)")
        .bind(id,peerLabel,now,future),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)')
        .bind(id,await encryptCredentials(encryptionKey,id,{apiKey}))
    ]);
    const htmlFor = async (path,expectedReviewQueries) => {
      const page = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(page.status,200,path);
      if (expectedReviewQueries !== undefined) {
        assert.equal(page.headers.get('x-fixture-aimlapi-review-queries'),String(expectedReviewQueries),path);
      }
      const html = await page.text();
      assert.doesNotMatch(html,sensitive);
      return html;
    };

    await check({DB,request,action,postMember,bearer,countReads,setClock,importDay,collect,runCron,addPeer,htmlFor,future});
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
}

test('AI/ML API Queue evidence forecasts UTC month-end model charges and scores the saved issue in Costs, Overview, REST and MCP', {timeout:70_000}, async () => {
  const days = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'];
  const now = '2026-03-04T12:00:00.000Z';
  const label = 'Synthetic monthly model cost';
  const amounts = Object.fromEntries(days.map((date,index)=>[date,[1.25,0,1.75,4][index]]));
  await withAimlapiWorker({label,now,amounts,revisedDate:days[1]},async ({DB,request,postMember,bearer,countReads,setClock,importDay,collect,htmlFor}) => {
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
    const contractFields = {name:'Synthetic scheduled fee',amount:'10.125',currency:'USD',cadence:'monthly',
      startsOn:'2026-03-01',endsOn:'',firstRenewalOn:'2026-03-10',taxTreatment:'included',taxAmount:'',url:'',projectId:'',connectionId};
    for (const fields of [contractFields,{...contractFields,name:'Separate euro fee',currency:'EUR'},
      {...contractFields,name:'Standalone fee',connectionId:''}]) {
      const created = await postMember('/costs/contracts?/create',fields);
      assert.equal(created.status,303);
      assert.match(created.headers.get('location'),/^\/costs\/contracts\//);
    }
    const withContract = await forecast();
    assert.deepEqual(withContract.rows[0].forecast,money('31'));
    assert.deepEqual(withContract.rows[0].fixedCosts,{
      billed:money('0'),scheduled:money('10.125'),unresolved:0,monthEndTotal:money('41.125'),
      scenarioRange:{low:money('13.125'),high:money('62.125')}
    });
    const scopedForecastPath = '/?'+new URLSearchParams({connection:connectionId,section:'billing',currency:'USD'});
    const scopedForecast = markup => {
      const section = markup.match(/<section\b[^>]*id="overview-scoped-forecast"[^>]*>[\s\S]*?<\/section>/)?.[0];
      assert.ok(section,'filtered Overview should show its month-outlook forecast');
      return section;
    };
    const fullPrefix = scopedForecastPath+'&from=2026-03-01&to=2026-03-03';
    const scopedHtml = scopedForecast(await htmlFor(fullPrefix));
    assert.match(scopedHtml,/data-overview-forecast-state="ready"/);
    assert.match(scopedHtml,/data-overview-forecast-currency="USD"/);
    assert.match(scopedHtml,/data-overview-forecast-observed-days="3"/);
    assert.match(scopedHtml,/data-overview-forecast-actual="3"/);
    assert.match(scopedHtml,/data-overview-forecast-remaining="28"/);
    assert.match(scopedHtml,/data-overview-forecast-estimate="31"/);
    assert.match(scopedHtml,/data-overview-forecast-combined="41\.125"/);
    assert.match(scopedHtml,/data-overview-forecast-combined-low="13\.125"/);
    assert.match(scopedHtml,/data-overview-forecast-combined-high="62\.125"/);
    assert.doesNotMatch(scopedHtml,/data-overview-forecast-currency="EUR"/);
    const fullMonth = scopedForecast(await htmlFor(scopedForecastPath+'&from=2026-03-01&to=2026-03-31'));
    assert.match(fullMonth,/data-overview-forecast-estimate="31"/);
    const cropped = scopedForecast(await htmlFor(scopedForecastPath+'&from=2026-03-01&to=2026-03-02'));
    assert.match(cropped,/data-overview-forecast-state="unsupported_period"/);
    assert.doesNotMatch(cropped,/data-overview-forecast-estimate=/);
    const crossMonth = scopedForecast(await htmlFor(scopedForecastPath+'&from=2026-03-01&to=2026-04-01'));
    assert.match(crossMonth,/data-overview-forecast-state="unsupported_period"/);
    const wrongCurrency = scopedForecast(await htmlFor(scopedForecastPath.replace('currency=USD','currency=EUR')));
    assert.match(wrongCurrency,/data-overview-forecast-state="missing_currency"/);
    assert.doesNotMatch(wrongCurrency,/data-overview-forecast-estimate=/);
    const sample = DB.prepare(`SELECT captured_at,observed_days,daily_amount,month_end_amount
      FROM aimlapi_month_end_forecasts WHERE connection_id=? AND forecast_date='2026-03-04'`).bind(connectionId);
    const issued = await until(sample,()=>true);
    assert.deepEqual(issued,{captured_at:now,observed_days:3,daily_amount:'1',month_end_amount:'31'});
    const confirmedModels = await DB.prepare('SELECT posting_date,amount,model_charges FROM aimlapi_model_cost_days WHERE connection_id=? ORDER BY posting_date')
      .bind(connectionId).all();
    assert.deepEqual(confirmedModels.results,days.slice(0,3).map(date=>({posting_date:date,amount:String(amounts[date]),
      model_charges:JSON.stringify(amounts[date] ? [['model/fixture%2Fchat',String(amounts[date])]] : [])})));
    const posted = DB.prepare('SELECT amount,model_charges FROM aimlapi_model_cost_days WHERE connection_id=? AND posting_date=?')
      .bind(connectionId,days[1]);
    for (const path of ['/','/costs']) {
      const html = await htmlFor(path);
      assert.match(html,/data-aimlapi-forecast-state="ready"/);
      const tag = html.match(/<[^>]*data-forecast-provider="aimlapi"[^>]*>/g) ?? [];
      assert.equal(tag.length,1,path);
      assert.match(tag[0],/data-forecast-amount="31"/);
      assert.match(html,path === '/' ? /data-forecast-combined="41\.125"/ : /USD\s+41\.125/);
    }
    assert.equal(await countReads(),2*4+5);

    const annual = await postMember('/costs/contracts?/create',{
      ...contractFields,name:'Synthetic annual renewal',cadence:'yearly',amount:'2.875',firstRenewalOn:'2026-03-06'
    });
    assert.equal(annual.status,303);
    assert.deepEqual((await forecast()).rows[0].fixedCosts?.monthEndTotal,money('44'));

    await collect('2026-03-05T12:00:00.000Z');
    const scored = await forecast();
    assert.deepEqual(scored.rows[0].backtest,{scoredDays:1,meanAbsoluteError:money('3')});
    assert.deepEqual(scored.rows[0].forecast,money('54.25'));
    await setClock('2026-03-05T13:00:00.000Z','corrected');
    await importDay(days[1]);
    assert.deepEqual(await posted.first(),{amount:'2',model_charges:'[["model/fixture%2Fchat","2"]]'});
    const revised = await forecast();
    assert.deepEqual(revised.rows[0].forecast,money('69.75'));
    assert.deepEqual(revised.rows[0].backtest,scored.rows[0].backtest);
    assert.deepEqual(revised.rows[0].fixedCosts?.monthEndTotal,money('82.75'));
    assert.deepEqual(await sample.first(),issued);

    const unknownTax = await postMember('/costs/contracts?/create',{
      ...contractFields,name:'Renewal awaiting tax evidence',taxTreatment:'unknown'
    });
    assert.equal(unknownTax.status,303);
    const unresolved = (await forecast()).rows[0];
    assert.deepEqual(unresolved.forecast,money('69.75'));
    assert.equal(unresolved.fixedCosts?.unresolved,1);
    assert.equal(unresolved.fixedCosts?.monthEndTotal,null);
    const unresolvedScoped = scopedForecast(await htmlFor(scopedForecastPath));
    assert.match(unresolvedScoped,/data-overview-forecast-estimate="69\.75"/);
    assert.doesNotMatch(unresolvedScoped,/data-overview-forecast-combined=/);
    const archived = await postMember(unknownTax.headers.get('location')+'?/archive',{revision:'1'});
    assert.equal(archived.status,200);

    await setClock('2026-03-05T14:00:00.000Z','mismatch');
    await importDay(days[1],'invalid_response');
    assert.deepEqual(await posted.first(),{amount:null,model_charges:null});
    const disputed = await forecast();
    assert.deepEqual(disputed.coverage.missingDates,[days[1]]);
    assert.equal(disputed.rows[0].forecast,null);
    assert.deepEqual(disputed.rows[0].fixedCosts,{
      billed:money('0'),scheduled:money('13'),unresolved:0,monthEndTotal:null,scenarioRange:null
    });
    const costs = await htmlFor('/costs?aimlapiForecastConnection='+connectionId);
    assert.match(costs,/data-aimlapi-forecast-missing-dates/);
    const disputedScoped = scopedForecast(await htmlFor(scopedForecastPath));
    assert.doesNotMatch(disputedScoped,/data-overview-forecast-estimate=/);
    assert.equal(await countReads(),2*4+2*5+2*4);
  });
});

test('AI/ML API compares saved closed UTC model charges and retains account totals without model evidence', {timeout:70_000}, async () => {
  const now = '2026-03-02T20:30:00.000Z';
  const current = '2026-03-01', previous = '2026-02-28', priorMonthStart = '2026-02-01';
  const label = 'Synthetic cost comparison wallet';
  const chargesByDay = {
    [priorMonthStart]: [],
    [previous]: [['fixture/chat',1.25],[null,0.5]],
    [current]: [['fixture/embed',5.5],[null,0.75]]
  };
  await withAimlapiWorker({label,now,chargesByDay},async ({DB,request,bearer,countReads,importDay,collect,htmlFor,future}) => {
    const args = {provider:'aimlapi',period:'day',connectionId};
    const monthToDateArgs = {...args,period:'monthToDate'};
    const rest = (selection = args, headers = bearer) => request('/api/v1/cost-changes?' + new URLSearchParams(selection),{headers});
    const mcp = (selection = args, headers = bearer) => request('/mcp',{method:'POST',
      headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_changes',arguments:selection}})});
    const report = async (selection = args) => {
      const response = await rest(selection);
      if (response.status !== 200) assert.equal(response.status,200,await response.text());
      const {data,meta} = await response.json();
      assert.equal(meta.asOf,now);
      const rpc = await mcp(selection);
      assert.equal(rpc.status,200);
      const message = await rpc.json();
      assert.deepEqual(message.result?.structuredContent,{data,asOf:now});
      assert.doesNotMatch(JSON.stringify([data,message]),sensitive);
      return data;
    };
    const totals = ({currency,current,previous,delta}) => ({currency,current,previous,delta});
    const costsPath = '/costs/changes?' + new URLSearchParams(args);

    await importDay(priorMonthStart);
    await importDay(previous);
    await collect(now);
    assert.equal(await countReads(),2*4+5);
    const payerHash = await DB.prepare('SELECT billing_account_key FROM aimlapi_model_cost_days WHERE connection_id=? AND posting_date=?')
      .bind(connectionId,current).first('billing_account_key');
    assert.match(payerHash,/^[0-9a-f]{64}$/);
    assert.equal((await rest(args,{})).status,401);
    assert.equal((await mcp(args,{})).status,401);
    const complete = await report();
    assert.deepEqual([complete.provider,complete.state,complete.reportingTimeZone],['aimlapi','ready','UTC']);
    assert.deepEqual(complete.connection,{id:connectionId,label});
    assert.deepEqual(complete.windows,{current:{start:current,end:'2026-03-02'},previous:{start:previous,end:current}});
    assert.deepEqual(complete.gaps,[]);
    assert.equal(complete.comparisons.length,1);
    const [comparison] = complete.comparisons;
    const amountChange = {currency:'USD',current:'6.25',previous:'1.75',delta:'4.5'};
    assert.deepEqual(totals(comparison),amountChange);
    assert.equal(comparison.aimlapiModelCoverage,'complete');
    assert.equal(comparison.aimlapiProjectCoverage,'complete');
    assert.deepEqual(comparison.resources,{items:[
      {id:'model/fixture%2Fchat',label:'fixture/chat',current:'0',previous:'1.25',delta:'-1.25'},
      {id:'model/fixture%2Fembed',label:'fixture/embed',current:'5.5',previous:'0',delta:'5.5'}
    ],residual:{current:'0.75',previous:'0.5',delta:'0.25'}});
    const completePage = await htmlFor(costsPath);
    assert.match(completePage,/data-aimlapi-cost-comparison/);
    assert.match(completePage,/data-aimlapi-model-coverage="complete"/);
    assert.match(completePage,/fixture\/chat/);
    assert.match(completePage,/fixture\/embed/);
    assert.ok(!JSON.stringify(complete).includes(payerHash));
    assert.ok(!completePage.includes(payerHash));
    const monthToDate = await report(monthToDateArgs);
    assert.equal(monthToDate.state,'ready');
    assert.deepEqual(monthToDate.comparisons.map(totals),[{currency:'USD',current:'6.25',previous:'0',delta:'6.25'}]);
    const overview = await htmlFor('/');
    assert.match(overview,/data-comparison-provider="aimlapi" data-comparison-state="ready"/);
    assert.match(overview,/data-comparison-currency="USD" data-comparison-delta="6\.25"/);
    assert.match(overview,new RegExp('provider=aimlapi&amp;period=monthToDate&amp;connectionId='+connectionId));

    // A receipt written before model attribution was available still proves its account total.
    const removed = await DB.prepare('UPDATE aimlapi_model_cost_days SET model_charges=NULL WHERE connection_id=? AND posting_date=?')
      .bind(connectionId,previous).run();
    assert.equal(removed.meta.changes,1);
    const partial = await report();
    assert.equal(partial.state,'ready');
    assert.deepEqual(partial.gaps,[]);
    assert.equal(partial.comparisons.length,1);
    assert.deepEqual(totals(partial.comparisons[0]),amountChange);
    assert.equal(partial.comparisons[0].aimlapiModelCoverage,'unavailable');
    assert.deepEqual(partial.comparisons[0].resources.items,[]);
    const partialPage = await htmlFor(costsPath);
    assert.match(partialPage,/id="cost-change-USD"/);
    assert.match(partialPage,/data-aimlapi-model-coverage="unavailable"/);

    const deleted = await DB.prepare('DELETE FROM aimlapi_model_cost_days WHERE connection_id=? AND posting_date=?')
      .bind(connectionId,priorMonthStart).run();
    assert.equal(deleted.meta.changes,1);
    const unknown = await report(monthToDateArgs);
    assert.equal(unknown.state,'unavailable');
    assert.deepEqual(unknown.comparisons,[]);
    assert.deepEqual(unknown.gaps,[{currency:'USD',currentObservedDays:1,previousObservedDays:0}]);

    const malformed = {...args,connectionId:'invalid'};
    assert.equal((await rest(malformed)).status,400);
    const duplicate = new URLSearchParams(args);
    duplicate.append('connectionId',connectionId);
    assert.equal((await rest(duplicate)).status,400);
    const invalidTool = await (await mcp(malformed)).json();
    assert.ok(invalidTool.result?.isError || invalidTool.error,JSON.stringify(invalidTool));
    const otherProvider = 'a1000000-0000-4000-8000-000000000004';
    await DB.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'openai',?,'connected',?,?)")
      .bind(otherProvider,'Another provider wallet',now,future).run();
    const wrongProvider = await report({...args,connectionId:otherProvider});
    assert.deepEqual([wrongProvider.state,wrongProvider.connection,wrongProvider.comparisons],['no_connection',null,[]]);
    assert.equal(await countReads(),2*4+5,'reading saved comparisons never requests upstream wallet data');
  });
});

test('AI/ML API posted model cost divides by the saved manual quantity in Costs, REST and MCP', {timeout:70_000}, async () => {
  const now = '2026-03-02T20:30:00.000Z';
  const from = '2026-02-28', to = '2026-03-01';
  const amounts = {[from]:1.75,[to]:0};
  const route = '/costs/business-unit-costs';
  await withAimlapiWorker({label:'Synthetic business unit wallet',now,amounts},
    async ({request,postMember,bearer,countReads,importDay,collect,htmlFor}) => {
      await importDay(from);
      await collect(now);
      const providerReads = await countReads();
      const created = await postMember(route+'?/create',{connectionId,projectId:'',from,to,unit:'requests',quantity:'7'});
      assert.equal(created.status,303,'AI/ML API is eligible to save a manual business count');
      const location = created.headers.get('location');
      assert.ok(location);
      const countId = new URL(location,'https://fixture.invalid').searchParams.get('countId');
      assert.ok(countId);
      const rest = () => request('/api/v1/business-unit-costs?'+new URLSearchParams({countId}),{headers:bearer});
      const direct = await rest();
      assert.equal(direct.status,200);
      const {data,meta} = await direct.json();
      assert.deepEqual([data.state,data.count.provider,data.count.quantity,data.days],['ready','aimlapi','7',2]);
      assert.deepEqual(data.series.map(({currency,total,perUnit,missingCostDays,readings}) => [currency,total,perUnit,missingCostDays,
        readings.map(({date,amount})=>[date,amount])]),[['USD','1.75','0.25',0,[[from,'1.75'],[to,'0']]]]);
      const rpc = await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_business_unit_costs',arguments:{countId}}})});
      assert.equal(rpc.status,200);
      const message = await rpc.json();
      assert.deepEqual(message.result?.structuredContent,{data,asOf:meta.asOf});
      assert.doesNotMatch(JSON.stringify([data,message]),sensitive);
      assert.match(await htmlFor(location),/data-business-cost-currency="USD"[^>]*data-unit-rate="0\.25"/);

      const zero = await postMember(route+'?/update',{id:countId,revision:data.count.revision,quantity:'0'});
      assert.equal(zero.status,303);
      const updated = await (await rest()).json();
      assert.deepEqual([updated.data.count.quantity,updated.data.series[0].total,updated.data.series[0].perUnit],['0','1.75',null]);
      assert.equal(await countReads(),providerReads);
    });
});

test('AI/ML API reports closed UTC model cost anomalies from one saved account in Costs, REST and MCP', {timeout:70_000}, async () => {
  const now = '2026-03-01T12:00:00.000Z';
  const date = '2026-02-28', label = 'Synthetic posted model costs';
  const baseline = ['2026-01-31','2026-02-01','2026-02-02','2026-02-03','2026-02-04','2026-02-05','2026-02-06'];
  const amounts = Object.fromEntries([...baseline.map(day=>[day,0]),[date,3.25]]);
  await withAimlapiWorker({label,now,amounts,revisedDate:date},async ({DB,request,action,bearer,countReads,setClock,importDay,collect,htmlFor,future}) => {
    const rest = (override={}) => request('/api/v1/cost-anomalies?'+new URLSearchParams({provider:'aimlapi',...override}),{headers:bearer});
    const mcp = async arguments_ => {
      const response = await request('/mcp',{method:'POST',headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_anomalies',arguments:arguments_}})});
      assert.equal(response.status,200);
      return response.json();
    };
    const report = async override => {
      const response = await rest(override);
      assert.equal(response.status,200,'AI/ML API must be available on the saved-cost anomaly endpoint');
      const {data,meta} = await response.json();
      const rpc = await mcp({provider:'aimlapi',...override});
      assert.deepEqual(rpc.result?.structuredContent,{data,asOf:meta.asOf});
      assert.doesNotMatch(JSON.stringify([data,meta,rpc]),sensitive);
      return data;
    };
    const costsPath = '/costs?'+new URLSearchParams({aimlapiAnomaly:'1',aimlapiAnomalyConnection:connectionId,aimlapiAnomalyDate:date});

    for (const day of baseline.slice(0,6)) await importDay(day);
    await collect(now);
    const incomplete = await report();
    assert.equal(incomplete.date,date);
    assert.deepEqual(incomplete.connection,{id:connectionId,label});
    assert.deepEqual(incomplete.series.map(({receiptState,assessment})=>[receiptState,assessment.reason,assessment.baseline.usableDays]),
      [['comparable','insufficient_baseline',6]]);
    assert.match(await htmlFor(costsPath,1),/data-aimlapi-anomaly-history/);
    const early = await htmlFor(costsPath.replace(date,baseline[1]),1);
    assert.match(early,/data-aimlapi-anomaly-reason="insufficient_baseline"/);
    const earlyReport=await report({connectionId,date:baseline[1]});
    assert.deepEqual(earlyReport.series[0].assessment.baseline,{start:'2026-01-04',end:baseline[1],usableDays:1});
    assert.ok(early.includes(`href="/connections/${connectionId}#history-import-title" data-aimlapi-anomaly-history`));
    await importDay(baseline[6]);
    const recorded = await DB.prepare('SELECT posting_date,amount FROM aimlapi_model_cost_days WHERE connection_id=? ORDER BY posting_date')
      .bind(connectionId).all();
    assert.deepEqual(recorded.results,[...baseline.map(day=>({posting_date:day,amount:'0'})),{posting_date:date,amount:'3.25'}]);
    assert.equal(await countReads(),7*4+5);
    const opened = await report({connectionId,date});
    assert.equal(opened.provider,'aimlapi');
    assert.equal(opened.state,'assessed');
    assert.equal(opened.sourceRef,'https://docs.aimlapi.com/api-references/service-endpoints/account-balance#get-account-transactions');
    assert.equal(opened.series.length,1);
    const [{observedAt,receiptState,assessment}] = opened.series;
    assert.deepEqual([observedAt,receiptState,assessment.kind,assessment.reason,assessment.currency],
      [now,'comparable','new_spend','zero_baseline','USD']);
    assert.deepEqual([assessment.observed,assessment.expected,assessment.delta,assessment.mad],['3.25','0','3.25','0']);
    assert.deepEqual(assessment.baseline,{start:baseline[0],end:date,usableDays:7});
    assert.deepEqual(assessment.evidence,[{date,amount:'3.25'}]);
    const main = await htmlFor('/costs',0);
    assert.match(main,/data-aimlapi-anomaly-link/);
    assert.doesNotMatch(main,/data-aimlapi-anomaly-reason=/);
    const html = await htmlFor(costsPath,1);
    assert.match(html,/id="aimlapi-cost-anomaly-title"/);
    assert.match(html,/data-aimlapi-anomaly-state="assessed"/);
    assert.match(html,/data-aimlapi-anomaly-receipt="comparable"/);
    assert.match(html,/data-aimlapi-anomaly-reason="zero_baseline"/);
    assert.match(html,/data-aimlapi-anomaly-currency="USD"/);
    assert.match(html,/data-aimlapi-anomaly-observed="3.25"/);
    assert.match(html,/data-aimlapi-anomaly-expected="0"/);
    assert.match(html,/data-aimlapi-anomaly-delta="3.25"/);
    assert.match(html,/data-aimlapi-anomaly-source/);
    assert.equal(await countReads(),7*4+5);
    for (const day of ['2026-03-01','2026-02-30','2026-01-30']) {
      assert.equal((await rest({connectionId,date:day})).status,400,day);
      assert.equal((await mcp({provider:'aimlapi',connectionId,date:day})).result?.isError,true,day);
    }
    await action('/alerts/rules?/saveAnomalyThreshold',{currency:'USD',revision:'',absoluteIncrease:'4',relativeIncrease:'50'});
    const normal = await report({connectionId,date});
    assert.deepEqual(normal.series[0].assessment.thresholds,{minimumAbsoluteIncrease:'4',minimumRelativeIncreaseBps:5000});
    assert.equal(normal.series[0].assessment.kind,'normal');

    const otherId = 'a1000000-0000-4000-8000-000000000002';
    await DB.prepare("INSERT INTO connections(id,provider_id,label,status,created_at,due_at) VALUES (?,'aimlapi',?,'connected',?,?)")
      .bind(otherId,'Another synthetic account',now,future).run();
    assert.equal((await report()).state,'ambiguous_scope');
    assert.deepEqual((await report({connectionId:otherId,date})).series.map(series=>[series.receiptState,series.assessment.observed]),
      [['unverified',null]]);
    await setClock('2026-03-01T13:00:00.000Z','mismatch');
    await importDay(date,'invalid_response');
    const disputed = await report({connectionId,date});
    assert.deepEqual(disputed.series.map(series=>[series.receiptState,series.observedAt,series.assessment.observed,series.assessment.reason]),
      [['unverified',null,null,'missing_candidate']]);
    assert.match(await htmlFor(costsPath),/data-aimlapi-anomaly-receipt="unverified"/);
    assert.equal(await countReads(),8*4+5);
  });
});

test('AI/ML API finds named model anomalies when the confirmed UTC account charge stays flat', {timeout:70_000}, async () => {
  const now = '2026-03-09T20:30:00.000Z';
  const date = '2026-03-08';
  const label = 'Synthetic model anomaly wallet';
  const baseline = ['2026-03-01','2026-03-02','2026-03-03','2026-03-04','2026-03-05','2026-03-06','2026-03-07'];
  const chargesByDay = Object.fromEntries(baseline.map(day=>[day,[['fixture/chat',2.25],['fixture/legacy',7.75]]]));
  chargesByDay[date] = [['fixture/chat',6.5],['fixture/legacy',0.5],['fixture/new',3]];
  await withAimlapiWorker({label,now,chargesByDay},async ({DB,request,bearer,countReads,importDay,collect,htmlFor}) => {
    const args = {provider:'aimlapi',connectionId};
    const report = async (selection = args) => {
      const rest = await request('/api/v1/cost-anomalies?' + new URLSearchParams(selection),{headers:bearer});
      assert.equal(rest.status,200);
      const {data,meta} = await rest.json();
      assert.equal(meta.asOf,now);
      const mcp = await request('/mcp',{method:'POST',
        headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_cost_anomalies',arguments:selection}})});
      assert.equal(mcp.status,200);
      const message = await mcp.json();
      assert.deepEqual(message.result?.structuredContent,{data,asOf:now});
      assert.doesNotMatch(JSON.stringify([data,meta,message]),sensitive);
      assert.equal(data.date,date);
      assert.equal(data.state,'assessed');
      assert.deepEqual(data.connection,{id:connectionId,label});
      assert.equal(data.series.length,1);
      return data.series[0];
    };
    const costsPath = '/costs?' + new URLSearchParams({aimlapiAnomaly:'1',aimlapiAnomalyConnection:connectionId,aimlapiAnomalyDate:date});

    for (const day of baseline.slice(0,6)) await importDay(day);
    await collect(now);
    const short = await report();
    assert.equal(short.receiptState,'comparable');
    assert.equal(short.assessment.reason,'insufficient_baseline');
    assert.equal(short.assessment.baseline.usableDays,6);
    assert.deepEqual(short.modelAnomalies,{state:'ready',present:3,comparable:0,anomalous:0,findings:[]});
    assert.equal(await countReads(),6*4+5);

    await importDay(baseline[6]);
    const full = await report({...args,date});
    assert.deepEqual([full.observedAt,full.receiptState,full.assessment.kind,full.assessment.currency,
      full.assessment.observed,full.assessment.expected,full.assessment.delta],
      [now,'comparable','normal','USD','10','10','0']);
    assert.deepEqual(full.assessment.baseline,{start:'2026-02-08',end:date,usableDays:7});
    const {findings,...counts} = full.modelAnomalies;
    assert.deepEqual(counts,{state:'ready',present:3,comparable:3,anomalous:2});
    assert.deepEqual(findings.map(({id,label,assessment})=>[
      id,label,assessment.kind,assessment.reason,assessment.currency,assessment.observed,assessment.expected,assessment.delta
    ]),[
      ['model/fixture%2Fchat','fixture/chat','spike','thresholds_exceeded','USD','6.5','2.25','4.25'],
      ['model/fixture%2Fnew','fixture/new','new_spend','zero_baseline','USD','3','0','3']
    ]);
    for (const {assessment} of findings) {
      assert.deepEqual(assessment.baseline,full.assessment.baseline);
      assert.deepEqual(assessment.thresholds,full.assessment.thresholds);
    }
    const payer = await DB.prepare('SELECT billing_account_key FROM aimlapi_model_cost_days WHERE connection_id=? AND posting_date=?')
      .bind(connectionId,date).first('billing_account_key');
    assert.match(payer,/^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(full).includes(payer));
    const html = await htmlFor(costsPath,1);
    assert.match(html,/<section\b[^>]*data-aimlapi-model-anomalies="ready"/);
    assert.match(html,/<tr\b[^>]*data-aimlapi-model-anomaly-finding="model\/fixture%2Fchat"[^>]*>[\s\S]*?fixture\/chat/);
    assert.match(html,/<tr\b[^>]*data-aimlapi-model-anomaly-finding="model\/fixture%2Fnew"[^>]*>[\s\S]*?fixture\/new/);
    assert.doesNotMatch(html,/data-aimlapi-model-anomaly-finding="model\/fixture%2Flegacy"/);
    assert.ok(!html.includes(payer));

    for (const proof of [null,'[["model/fixture%2Fchat","200"]]']) {
      const change = await DB.prepare('UPDATE aimlapi_model_cost_days SET model_charges=? WHERE connection_id=? AND posting_date=?')
        .bind(proof,connectionId,date).run();
      assert.equal(change.meta.changes,1);
      const partial = await report();
      assert.deepEqual(partial,{...full,modelAnomalies:{state:'unavailable'}});
    }
    const partialPage = await htmlFor(costsPath,1);
    assert.match(partialPage,/<section\b[^>]*data-aimlapi-model-anomalies="unavailable"/);
    assert.match(partialPage,/data-aimlapi-anomaly-observed="10"/);
    assert.ok(partialPage.includes(`href="/connections/${connectionId}#history-import-title" data-aimlapi-anomaly-history`));
    assert.equal(await countReads(),7*4+5,'saved account and model anomaly reviews do not request provider data');
  });
});

test('AI/ML API opt-in monitors one payer day, retries an eligible notice and recovers after two healthy UTC days', {timeout:70_000}, async () => {
  const start = '2026-03-09T12:00:00.000Z';
  const openingDay = '2026-03-08';
  const revisedDate = '2026-03-11';
  const label = 'Synthetic AI/ML monitored wallet';
  const baseline = Array.from({length:7},(_,offset)=>'2026-03-0'+(offset+1));
  const amounts = Object.fromEntries([...baseline.map(day=>[day,2]),[openingDay,12],
    ['2026-03-09',2],['2026-03-10',2],[revisedDate,15]]);
  await withAimlapiWorker({label,now:start,amounts,revisedDate},async ({DB,action,countReads,importDay,collect,runCron,addPeer,setClock,htmlFor}) => {
    const metric = 'aimlapi.daily_reported_model_cost';
    const peer = 'a1000000-0000-4000-8000-000000000003';
    const review = day => '/costs?'+new URLSearchParams({aimlapiAnomaly:'1',aimlapiAnomalyConnection:connectionId,aimlapiAnomalyDate:day})+'#aimlapi-cost-anomaly-title';
    const select = id => action('/alerts/rules?/saveAimlapiAnomaly',{aimlapiConnection:id});
    const progress = id => DB.prepare('SELECT last_assessed_day AS assessed,pending_day AS pending FROM cost_anomaly_progress WHERE connection_id=? AND metric_id=?')
      .bind(id,metric).first();
    const incident = day => DB.prepare(`SELECT id,opened_day AS day,billing_account_key AS payer,
        opening_assessment ->> '$.observed' AS observed,recovery_threshold AS expected,healthy_days AS healthy,
        acknowledged_at AS acknowledged,resolved_day AS resolved
      FROM cost_anomaly_incidents WHERE metric_id=? AND opened_day=?`).bind(metric,day).first();
    const deliveries = () => DB.prepare('SELECT message,status FROM fixture_deliveries ORDER BY rowid').all();
    const firstRules = await htmlFor('/alerts/rules');
    assert.ok(firstRules.includes('data-aimlapi-anomaly-monitoring="off"'),'AI/ML monitoring must be off initially');
    assert.match(firstRules,/name="aimlapiConnection"/);
    for (const day of baseline) await importDay(day);
    await collect(start);
    assert.equal(await progress(connectionId),null);
    assert.equal(await countReads(),7*4+5);
    await action('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:webhook,enabled:'on'});
    await action('/alerts/rules?/saveAnomaly',{notify:'on'});
    await select(connectionId);
    assert.match(await htmlFor('/alerts/rules'),/data-aimlapi-anomaly-monitoring="active"/);
    await collect('2026-03-09T12:20:00.000Z');
    assert.deepEqual(await progress(connectionId),{assessed:null,pending:openingDay});
    await runCron('2026-03-09T12:21:00.000Z','rollover-commit');
    assert.equal(await incident(openingDay),null,'a candidate that expires after proof read cannot create an incident');
    assert.deepEqual(await progress(connectionId),{assessed:null,pending:openingDay},'the stale candidate does not consume a payer day');
    await runCron('2026-03-09T12:25:00.000Z');
    const opened = await incident(openingDay);
    assert.ok(opened);
    assert.deepEqual([opened.day,opened.healthy,opened.observed,opened.expected],[openingDay,0,'12','2']);
    assert.deepEqual(await progress(connectionId),{assessed:openingDay,pending:null});
    assert.match(opened.payer,/^[0-9a-f]{64}$/);
    assert.equal(await DB.prepare('SELECT last_assessed_day FROM aimlapi_cost_anomaly_assessed_days WHERE billing_account_key=?')
      .bind(opened.payer).first('last_assessed_day'),openingDay);
    const evidence = review(openingDay);
    assert.ok((await htmlFor('/')).replaceAll('&amp;','&').includes(evidence));
    const openedCost = await htmlFor('/costs?incident='+opened.id);
    assert.ok(openedCost.replaceAll('&amp;','&').includes(evidence));
    await runCron('2026-03-09T12:30:00.000Z','retry-notice');
    assert.deepEqual((await deliveries()).results.map(row=>row.status),[429]);
    await runCron('2026-03-09T12:40:00.000Z');
    const sent = (await deliveries()).results;
    assert.deepEqual(sent.map(row=>row.status),[429,200]);
    assert.ok(sent[1].message.includes(evidence));
    assert.ok(!sent[1].message.includes(opened.payer));
    assert.doesNotMatch(sent[1].message,sensitive);
    assert.equal(await countReads(),7*4+10,'assessment and notifications reuse saved provider data');

    await addPeer(peer,'Another credential for the same payer');
    await select(peer);
    await collect('2026-03-09T12:45:00.000Z',peer);
    assert.equal(await progress(peer),null,'a duplicate credential cannot assess a consumed payer day');
    await select(connectionId);
    await action('/costs?/acknowledgeAnomaly',{id:opened.id});
    assert.ok((await incident(openingDay)).acknowledged);

    await collect('2026-03-10T12:00:00.000Z');
    await runCron('2026-03-10T12:05:00.000Z');
    assert.deepEqual([(await incident(openingDay)).healthy,(await incident(openingDay)).resolved],[1,null]);
    await collect('2026-03-11T12:00:00.000Z');
    await runCron('2026-03-11T12:05:00.000Z');
    assert.deepEqual([(await incident(openingDay)).healthy,(await incident(openingDay)).resolved],[2,'2026-03-10']);

    await collect('2026-03-12T12:00:00.000Z');
    await runCron('2026-03-12T12:05:00.000Z');
    const later = await incident(revisedDate);
    assert.ok(later);
    const pending = DB.prepare("SELECT 1 FROM notification_outbox WHERE state='pending' AND anomaly_incident_id=?").bind(later.id);
    assert.ok(await pending.first());
    await setClock('2026-03-12T12:06:00.000Z','corrected');
    await importDay(revisedDate);
    await runCron('2026-03-12T12:10:00.000Z');
    assert.equal(await pending.first(),null);
    assert.deepEqual((await deliveries()).results.map(row=>row.status),[429,200],'revised evidence suppresses the pending notice');
    assert.equal((await incident(revisedDate)).observed,'15','review revisions leave opening evidence intact');
  });
});

test('AI/ML API scheduled model monitoring opens, acknowledges and resolves one model while the payer total stays flat', {timeout:70_000}, async () => {
  const now = '2026-03-09T20:00:00.000Z';
  const day = '2026-03-08', revisedDate = '2026-03-13';
  const label = 'Synthetic model monitoring wallet';
  const baseline = ['2026-03-01','2026-03-02','2026-03-03','2026-03-04','2026-03-05','2026-03-06','2026-03-07'];
  const typical = [['fixture/chat',2.25],['fixture/legacy',7.75]];
  const chargesByDay = {
    ...Object.fromEntries(baseline.map(date=>[date,typical])),
    [day]: [['fixture/chat',6.5],['fixture/legacy',3.5]],
    '2026-03-09': typical,
    '2026-03-10': [['fixture/legacy',7.75],[null,2.25]],
    '2026-03-11': [['fixture/legacy',10]],
    '2026-03-12': [['fixture/legacy',10]],
    [revisedDate]: [['fixture/chat',9.5],['fixture/legacy',0.5]]
  };
  await withAimlapiWorker({label,now,chargesByDay,revisedDate,revisedCharges:typical},async ({
    DB,request,action,bearer,countReads,importDay,collect,runCron,addPeer,setClock,htmlFor,future
  }) => {
    const modelId = 'model/fixture%2Fchat';
    const peer = 'a1000000-0000-4000-8000-000000000005';
    const rules = '/alerts/rules';
    const select = id => action(rules+'?/saveAimlapiAnomaly',{aimlapiConnection:id});
    const models = (id,enabled) => action(rules+'?/saveAimlapiAnomaly',{
      aimlapiConnection:id,aimlapiModelField:'1',...(enabled ? {aimlapiModelEnabled:'1'} : {})
    });
    const incident = date => DB.prepare(`SELECT id,connection_id AS connectionId,metric_id AS metric,billing_account_key AS payer,
      aimlapi_model_label AS label,aimlapi_model_opening_evidence AS evidence,opening_assessment AS assessment,
      aimlapi_model_last_day AS lastDay,healthy_days AS healthy,acknowledged_at AS acknowledged,resolved_day AS resolved
      FROM cost_anomaly_incidents WHERE aimlapi_model_id=? AND opened_day=?`).bind(modelId,date).first();
    const incidentCount = () => DB.prepare('SELECT count(*) AS count FROM cost_anomaly_incidents').first('count');
    const accountCount = () => DB.prepare('SELECT count(*) AS count FROM cost_anomaly_incidents WHERE aimlapi_model_id IS NULL').first('count');
    const watermark = payer => DB.prepare(`SELECT last_assessed_day AS day,last_assessed_token AS token
      FROM aimlapi_model_anomaly_assessed_days WHERE billing_account_key=?`).bind(payer).first();
    const pendingNotice = id => DB.prepare("SELECT 1 FROM notification_outbox WHERE anomaly_incident_id=? AND state='pending'").bind(id).first();
    const deliveries = () => DB.prepare('SELECT message,status FROM fixture_deliveries ORDER BY rowid').all();
    const assessmentPath = '/api/v1/cost-anomalies?' + new URLSearchParams({provider:'aimlapi',connectionId,date:day});
    const review = '/costs?' + new URLSearchParams({aimlapiAnomaly:'1',aimlapiAnomalyConnection:connectionId,aimlapiAnomalyDate:day}) +
      '#aimlapi-cost-anomaly-title';

    for (const date of baseline) await importDay(date);
    await collect(now);
    assert.equal(await incidentCount(),0);
    assert.ok((await htmlFor(rules)).includes('data-aimlapi-model-monitoring="off"'),'model monitoring starts off');
    await action('/alerts/channels?/save',{kind:'slack',revision:'',endpoint:webhook,enabled:'on'});
    await action(rules+'?/saveAnomaly',{notify:'on'});
    await select(connectionId);
    const accountRules = await htmlFor(rules);
    assert.match(accountRules,/data-aimlapi-anomaly-monitoring="active"/);
    assert.match(accountRules,/data-aimlapi-model-monitoring="off"/);
    await models(connectionId,true);
    assert.match(await htmlFor(rules),/data-aimlapi-model-monitoring="active"/);
    await collect('2026-03-09T20:20:00.000Z');
    await runCron('2026-03-09T20:25:00.000Z');

    const opened = await incident(day);
    assert.ok(opened,'the model’s increase opens an incident even with no change in the account total');
    assert.deepEqual([opened.connectionId,opened.label,opened.lastDay,opened.healthy,opened.resolved],
      [connectionId,'fixture/chat',day,0,null]);
    assert.equal(await accountCount(),0);
    assert.equal(await incidentCount(),1);
    assert.match(opened.payer,/^[0-9a-f]{64}$/);
    const assessed = await watermark(opened.payer);
    assert.equal(assessed.day,day);
    const [evidencePayer,,evidenceModel,readings] = JSON.parse(opened.evidence);
    assert.deepEqual([evidencePayer,evidenceModel],[opened.payer,modelId]);
    assert.deepEqual(readings.slice(-8),[...baseline.map(date=>[date,'2.25']),[day,'6.5']]);
    const response = await request(assessmentPath,{headers:bearer});
    assert.equal(response.status,200);
    const {data:{series:[reviewSeries]}} = await response.json();
    assert.deepEqual([reviewSeries.assessment.kind,reviewSeries.assessment.observed,reviewSeries.assessment.delta],['normal','10','0']);
    const finding = reviewSeries.modelAnomalies.findings.find(({id})=>id===modelId);
    assert.deepEqual(JSON.parse(opened.assessment),finding?.assessment);
    const overview = await htmlFor('/');
    assert.match(overview,/data-aimlapi-model-attention/);
    assert.ok(overview.includes(`data-attention-id="anomaly:${opened.id}"`));
    const costs = await htmlFor('/costs?incident='+opened.id);
    assert.ok(costs.includes(`id="cost-anomaly-${opened.id}"`));
    for (const html of [overview,costs]) {
      assert.match(html,/fixture\/chat/);
      assert.ok(html.replaceAll('&amp;','&').includes(review));
      assert.ok(!html.includes(opened.payer) && !html.includes(opened.metric));
    }

    assert.ok(await pendingNotice(opened.id));
    await runCron('2026-03-09T20:30:00.000Z');
    const sent = (await deliveries()).results;
    assert.deepEqual(sent.map(row=>row.status),[200]);
    assert.match(sent[0].message,/fixture\/chat/);
    const incidentLink = sent[0].message.match(/\/costs\?[^)\s>]+#cost-anomaly-[0-9a-f-]+/)?.[0];
    assert.ok(incidentLink,'the notice links to the exact model incident');
    const link = new URL(incidentLink,'https://fixture.invalid');
    assert.equal(link.hash,'#cost-anomaly-'+opened.id);
    assert.deepEqual(Object.fromEntries(link.searchParams),{
      aimlapiAnomaly:'1',aimlapiAnomalyConnection:connectionId,aimlapiAnomalyDate:day,incident:opened.id
    });
    assert.ok(!sent[0].message.includes(opened.payer) && !sent[0].message.includes(opened.metric));
    assert.doesNotMatch(sent[0].message,sensitive);
    await action('/costs?/acknowledgeAnomaly',{id:opened.id});
    assert.ok((await incident(day)).acknowledged);
    assert.ok(!(await htmlFor('/')).includes(`data-attention-id="anomaly:${opened.id}"`));

    await addPeer(peer,'Another credential for the same payer');
    await select(peer);
    assert.match(await htmlFor(rules),/data-aimlapi-model-monitoring="off"/);
    await models(peer,true);
    await collect('2026-03-09T20:40:00.000Z',peer);
    await runCron('2026-03-09T20:45:00.000Z');
    assert.deepEqual(await watermark(opened.payer),assessed);
    assert.equal(await incidentCount(),1,'switching credentials does not reassess a payer day');
    await DB.prepare('UPDATE connections SET due_at=? WHERE id=?').bind(future,peer).run();
    await select(connectionId);
    await models(connectionId,true);

    const recovery = async (collectDay,lastDay,healthy,resolved = null) => {
      await collect(collectDay+'T20:00:00.000Z');
      await runCron(collectDay+'T20:05:00.000Z');
      const state = await incident(day);
      assert.deepEqual([state.lastDay,state.healthy,state.resolved,state.evidence],[lastDay,healthy,resolved,opened.evidence]);
    };
    await recovery('2026-03-10','2026-03-09',1);
    await recovery('2026-03-11','2026-03-09',1); // The positive unnamed residual leaves the missing model unknown.
    await recovery('2026-03-12','2026-03-11',1); // A fully attributed day supplies zero, with no carryover across the gap.
    await recovery('2026-03-13','2026-03-12',2,'2026-03-12');

    await collect('2026-03-14T20:00:00.000Z');
    await runCron('2026-03-14T20:05:00.000Z');
    const later = await incident(revisedDate);
    assert.ok(later && await pendingNotice(later.id));
    await setClock('2026-03-14T20:06:00.000Z','corrected');
    await importDay(revisedDate);
    const corrected = await DB.prepare('SELECT amount,model_charges FROM aimlapi_model_cost_days WHERE connection_id=? AND posting_date=?')
      .bind(connectionId,revisedDate).first();
    assert.equal(corrected.amount,'10');
    assert.deepEqual(JSON.parse(corrected.model_charges),[[modelId,'2.25'],['model/fixture%2Flegacy','7.75']]);
    await runCron('2026-03-14T20:10:00.000Z');
    assert.equal(await pendingNotice(later.id),null);
    assert.deepEqual((await deliveries()).results,sent,'a correction to the model amount suppresses the unsent notice at the same account total');
    assert.equal((await incident(revisedDate)).evidence,later.evidence);
    assert.equal(await accountCount(),0);
    await models(connectionId,false);
    const accountOnly = await htmlFor(rules);
    assert.match(accountOnly,/data-aimlapi-model-monitoring="off"/);
    assert.match(accountOnly,/data-aimlapi-anomaly-monitoring="active"/);
    assert.equal(await countReads(),7*4+8*5+4,'only history and snapshot collection request provider data');
  });
});
