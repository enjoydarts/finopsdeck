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

const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const token = () => randomBytes(32).toString('base64url');
const beforeRelease = '2026-03-02T22:59:59.999Z';
const release = '2026-03-02T23:00:00.000Z';
const next = '2026-03-02';
const connectionId = '0b000000-0000-4000-8000-000000000001';
const otherId = '0b000000-0000-4000-8000-000000000002';
const projectId = '0b000000-0000-4000-8000-000000000003';
const projectNextId = '0b000000-0000-4000-8000-000000000004';
const peerId = '0b000000-0000-4000-8000-000000000006';
const baselineDates = ['2026-02-23', '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27'];
const sourceRef = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
const reportingPeriod = {timeZone:'Asia/Shanghai', periodStart:'2026-03-01', periodEnd:'2026-04-01'};
const forecastMethod = 'shanghai_daily_reported_cost_run_rate';
const moonshotRows = report => report.data.filter(row => row.providerId === 'moonshot');

function workerFixture(entrypoint) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';

    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.state.at_ms ?? ActualDate.now(); }
    };
    const clocked = name => async (event, env, ctx) => {
      const state = await env.DB.prepare('SELECT at_ms, latest_amount, fourth_amount, organization FROM fixture_state').first();
      return context.run({env, state}, () => worker[name](event, env, ctx));
    };
    export default {...worker, fetch:clocked('fetch'), queue:clocked('queue')};

    const windows = new Map([
      ['2026-02-01T16:00:00.000Z', ['2026-02-01', '2026-01-31T16:00:00.000Z', 100005]],
      ['2026-02-02T16:00:00.000Z', ['2026-02-02', '2026-02-01T16:00:00.000Z', 250001]],
      ['2026-02-28T16:00:00.000Z', ['2026-02-28', '2026-02-27T16:00:00.000Z', 125001]],
      ['2026-03-01T16:00:00.000Z', ['2026-03-01', '2026-02-28T16:00:00.000Z', 0]],
      ['2026-03-02T16:00:00.000Z', ['2026-03-02', '2026-03-01T16:00:00.000Z', 625005]],
      ['2026-03-03T16:00:00.000Z', ['2026-03-03', '2026-03-02T16:00:00.000Z', 274995]],
      ['2026-03-04T16:00:00.000Z', ['2026-03-04', '2026-03-03T16:00:00.000Z', 100000]]
    ]);
    for (const date of ${JSON.stringify(baselineDates)}) {
      const end = date + 'T16:00:00.000Z';
      const start = new Date(Date.parse(end) - 86_400_000).toISOString();
      windows.set(end, [date, start, 125001]);
    }
    const root = '/v1/admin/organizations';
    const envelope = data => Response.json({data, has_more:false, next:null});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const {env, state} = context.getStore();
      await env.DB.prepare('INSERT INTO fixture_reads VALUES (?, ?, ?)').bind(url.origin, url.pathname, url.search).run();
      if (!['https://api.moonshot.cn', 'https://api.moonshot.ai'].includes(url.origin) ||
          request.method !== 'GET' || request.redirect !== 'manual' ||
          request.headers.get('authorization') !== 'Bearer ' + env.FIXTURE_MOONSHOT_ADMIN_KEY) {
        throw new Error('Unexpected outbound request in Moonshot fixture');
      }
      if (url.pathname === root && !url.search) {
        return Response.json({id:state.organization, group_id:'tier-4', auth_type:'enterprise', name:'Synthetic organization', creator_uid:'fixture'});
      }
      const period = windows.get(new Date(Number(url.searchParams.get('end'))).toISOString());
      const [date, start, amount] = period ?? [];
      if (!date || url.searchParams.get('start') !== String(Date.parse(start))) {
        throw new Error('Unexpected Moonshot reporting window');
      }
      const search = new URLSearchParams({start:url.searchParams.get('start'), end:url.searchParams.get('end')});
      if (url.pathname === root + '/usage/completions') search.set('granularity', '1d');
      search.set('limit', url.pathname === root + '/billings/daily_bills' ? '2' : '1000');
      if (url.searchParams.size !== search.size || [...search].some(([key, value]) => url.searchParams.get(key) !== value)) {
        throw new Error('Unexpected Moonshot request parameters');
      }
      switch (url.pathname.slice(root.length)) {
        case '/billings/daily_bills': {
          const total = date === '2026-03-02' ? state.latest_amount : date === '2026-03-04' ? state.fourth_amount : amount;
          if (total === null) return envelope([]);
          const recharge = total > 0 ? 5 : 0;
          return envelope([{date, total_fee:total, recharge_fee:recharge, voucher_fee:total-recharge, model_details:[]}]);
        }
        case '/billings/product_bills': {
          const total = date === '2026-03-02' ? state.latest_amount : date === '2026-03-04' ? state.fourth_amount : amount;
          if (!total) return envelope([]);
          const recharge = date === '2026-03-03' ? 4 : 5;
          return envelope([{product:'kimi-k2/standard', product_type:'model', business_type:'inference',
            total_fee:total-recharge, recharge_fee:0, voucher_fee:total-recharge},
            {product:'web-search', product_type:'tool', business_type:'search',
              total_fee:recharge, recharge_fee:recharge, voucher_fee:0}]);
        }
        case '/usage/completions':
          return envelope([]);
        default:
          throw new Error('Unexpected Moonshot Admin API route');
      }
    };
  `;
}

function assertTotals(report, currency, current, previous, delta) {
  assert.equal(report.state, 'ready');
  assert.deepEqual(report.comparisons.map(row => [row.currency, row.current, row.previous, row.delta]),
    [[currency, current, previous, delta]]);
}

function assertForecastRow(html, {connectionId:id, currency, forecast, observedThrough}) {
  assert.match(html, /data-moonshot-forecast-state="ready"/);
  const rows = html.match(/<(tr|li)\b[^>]+data-forecast-provider="moonshot"[^>]*>[\s\S]*?<\/\1>/g) ?? [];
  assert.equal(rows.length, 1);
  const [row] = rows;
  for (const [name,value] of Object.entries({connection:id,currency,method:forecastMethod,
    'period-start':reportingPeriod.periodStart,'period-end':reportingPeriod.periodEnd,'period-time-zone':reportingPeriod.timeZone})) {
    assert.ok(row.includes(`data-forecast-${name}="${value}"`), name);
  }
  if (forecast) assert.ok(row.includes(`data-forecast-amount="${forecast.amount}"`));
  else assert.doesNotMatch(row, /data-forecast-amount=/);
  const lastDay = new Date(Date.parse(observedThrough) - 86_400_000).toISOString().slice(0,10);
  assert.ok(row.includes(`datetime="${lastDay}"`));
  assert.match(row, />[^<]*Asia\/Shanghai/);
}

test('Moonshot Admin API imports support Shanghai-day comparisons, anomaly assessments and month-end forecasts', {timeout:60_000}, async () => {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-moonshot-compare-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  const fixture = join(bundle, 'upstream-fixture.mjs');
  await cp(dirname(built), bundle, {recursive:true, filter:path => !basename(path).startsWith('.dev.vars')});
  await writeFile(fixture, workerFixture(config.main));
  config.main = fixture;
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const setupToken = token();
  const encryptionKey = token();
  const apiKey = 'sk-admin-' + token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({root, workers:[{configPath, secrets:{
    SETUP_TOKEN:setupToken, DATA_ENCRYPTION_KEY_V1:encryptionKey, FIXTURE_MOONSHOT_ADMIN_KEY:apiKey
  }}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_state (at_ms INTEGER NOT NULL, latest_amount INTEGER, fourth_amount INTEGER, organization TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_reads (origin TEXT NOT NULL, path TEXT NOT NULL, query TEXT NOT NULL)'),
      DB.prepare('INSERT INTO fixture_state VALUES (?, 625005, 100000, ?)').bind(Date.parse(beforeRelease), 'test-org'),
      DB.prepare('INSERT INTO fx_ecb_refresh (id, next_at) VALUES (1, ?)').bind(Date.parse('2026-03-04T00:00:00Z')),
      DB.prepare("INSERT INTO cost_anomaly_thresholds VALUES ('CNY','5.00004',7500,'synthetic-cny')"),
      DB.prepare(`INSERT INTO fx_rates VALUES
        ('CNY','USD','2026-02-28','0.1','Synthetic stored rate'),
        ('CNY','USD','2026-03-02','0.2','Synthetic stored rate')`)
    ]);

    const request = (path, options) => server.fetch(new URL(path, base).href, {redirect:'manual', ...options});
    const setup = await request('/setup', {method:'POST', headers:{origin:base, accept:'text/html'},
      body:new URLSearchParams({setupToken, password:token(), locale:'en', timeZone:'UTC', displayCurrency:'USD'})});
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const browser = async path => {
      const response = await request(path, {headers:{cookie, accept:'text/html'}});
      assert.equal(response.status, 200, path);
      return response.text();
    };
    const action = async (path, fields, status = 200) => {
      const response = await request(path, {method:'POST', headers:{
        origin:base, cookie, accept:'application/json', 'x-sveltekit-action':'true'
      }, body:new URLSearchParams(fields)});
      assert.equal(response.status, status, path);
      const result = await response.json();
      assert.equal(result.type, status === 200 ? 'success' : 'failure', path);
      return result;
    };
    const created = await action('/settings?/createToken', {label:'Moonshot Worker integration', days:'7'});
    const values = JSON.parse(created.data);
    const bearer = {authorization:'Bearer ' + values[values[0].token]};
    const seedConnection = async (id, label, region) => DB.batch([
      DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
        VALUES (?,'moonshot',?,'connected',?,?)`).bind(id, label, beforeRelease, Date.parse('2026-03-10T00:00:00Z')),
      DB.prepare('INSERT INTO credentials (connection_id, encrypted) VALUES (?, ?)')
        .bind(id, await encryptCredentials(encryptionKey, id, {apiKey, region}))
    ]);
    await seedConnection(connectionId, 'Synthetic Kimi billing account', 'china');
    await DB.prepare(`INSERT INTO project_allocation_history
      (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
      VALUES (?1,?2,'Team at charge cutoff',10000,'2026-03-02T00:00:00.000Z','2026-03-02T17:00:00.000Z'),
             (?1,?3,'Team after charge cutoff',10000,'2026-03-02T17:00:00.000Z',NULL)`)
      .bind(connectionId, projectId, projectNextId).run();

    const importDay = async (date, id = connectionId) => {
      await action('/connections/' + id + '?/history', {from:date, to:date});
      const progress = DB.prepare('SELECT status,last_error FROM connection_backfills WHERE connection_id=?').bind(id);
      let latest;
      for (let attempt = 0; attempt < 60; attempt++) {
        latest = await progress.first();
        if (latest?.status !== 'pending') break;
        await delay(100);
      }
      assert.deepEqual(latest, {status:'completed', last_error:null}, date);
      const row = await DB.prepare('SELECT lease_token FROM connections WHERE id=?').bind(id).first();
      assert.equal(row.lease_token, null, date);
    };
    const setClock = value => DB.prepare('UPDATE fixture_state SET at_ms=?').bind(Date.parse(value)).run();
    const revision = (value, organization = 'test-org') => DB.prepare(
      'UPDATE fixture_state SET at_ms=at_ms+60000,latest_amount=?,organization=?').bind(value, organization).run();
    const collectionState = async () => {
      const [reads, budget, records, incidents] = await DB.batch([
        DB.prepare('SELECT count(*) AS count FROM fixture_reads'),
        DB.prepare('SELECT sum(reserved_operations) AS reserved FROM queue_budget'),
        DB.prepare('SELECT count(*) AS count FROM cost_records'),
        DB.prepare('SELECT count(*) AS count FROM cost_anomaly_incidents')
      ]);
      return {reads:reads.results[0].count, reserved:budget.results[0].reserved, records:records.results[0].count,
        incidents:incidents.results[0].count};
    };
    const args = {provider:'moonshot', period:'day', connectionId};
    const api = '/api/v1/cost-changes?';
    const query = new URLSearchParams(args);
    const rest = async (selection = args) => {
      const response = await request(api + new URLSearchParams(selection), {headers:bearer});
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      return (await response.json()).data;
    };
    const mcpTool = (name, selection, authorization = bearer) => request('/mcp', {method:'POST',
      headers:{...authorization, 'content-type':'application/json', accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:selection}})
    });
    const mcpRequest = (selection, authorization) => mcpTool('get_cost_changes', selection, authorization);
    const mcpData = async response => {
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.ok(payload.result?.structuredContent?.data, JSON.stringify(payload));
      return payload.result.structuredContent.data;
    };
    const mcp = async (selection = args) => mcpData(await mcpRequest(selection));
    const anomalyPath = '/api/v1/cost-anomalies?';
    const anomalyArgs = {provider:'moonshot', connectionId, date:next};
    const anomalyRest = (selection = anomalyArgs, headers = bearer) => request(
      anomalyPath + new URLSearchParams(selection), {headers});
    const anomalyTool = (selection = anomalyArgs, authorization = bearer) => mcpTool(
      'get_cost_anomalies', selection, authorization);
    const anomaly = async (selection = anomalyArgs) => {
      const response = await anomalyRest(selection);
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      const {data} = await response.json();
      assert.deepEqual(await mcpData(await anomalyTool(selection)), data);
      return data;
    };
    const rejectAnomaly = async selection => {
      assert.equal((await anomalyRest(selection)).status, 400);
      const payload = await (await anomalyTool(selection)).json();
      assert.ok(payload.result?.isError || payload.error, JSON.stringify(payload));
    };
    const latestAnomalyArgs = {provider:'moonshot', connectionId};
    const costsAnomalyPath = '/costs?' + new URLSearchParams({
      moonshotAnomaly:'1', moonshotConnection:connectionId, moonshotDate:next, cloudflareDate:next
    });
    const forecastPath = '/api/v1/forecast';
    const forecast = async id => {
      const selection = id ? {connectionId:id} : {};
      const path = id ? forecastPath + '?' + new URLSearchParams(selection) : forecastPath;
      const response = await request(path, {headers:bearer});
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      const report = await response.json();
      const tool = await mcpData(await mcpTool('get_forecast', selection));
      assert.deepEqual(report.data, tool.rows);
      assert.deepEqual(report.meta.moonshotCoverage, tool.moonshotCoverage);
      return report;
    };

    assert.equal((await request(forecastPath)).status, 401);
    assert.equal((await mcpTool('get_forecast', {}, {})).status, 401);
    await setClock('2026-02-28T16:00:00.000Z');
    const rolledOver = await forecast();
    assert.equal(rolledOver.meta.periodStart, '2026-02-01');
    assert.deepEqual(rolledOver.meta.moonshotCoverage?.reportingPeriod, reportingPeriod);
    assert.equal(rolledOver.meta.moonshotCoverage.state, 'waiting_for_period');
    assert.deepEqual(moonshotRows(rolledOver), []);
    for (const path of ['/costs','/']) {
      const html = await browser(path);
      const section = html.match(/<section\b[^>]+data-moonshot-forecast-state="waiting_for_period"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
      assert.match(section, /datetime="2026-03-01"/);
      assert.match(section, /datetime="2026-03-31"/);
      assert.match(section, /Asia\/Shanghai/);
    }
    const waitingNativeScope = await browser('/?'+new URLSearchParams({connection:connectionId,currency:'CNY'}));
    assert.match(waitingNativeScope,/id="overview-scoped-forecast"[^>]*data-overview-forecast-state="waiting_for_period"/);
    assert.match(waitingNativeScope,/data-overview-forecast-period-start="2026-03-01"/);
    await setClock(beforeRelease);

    for (const date of ['2026-02-01', '2026-02-02', ...baselineDates, '2026-02-28', '2026-03-01']) await importDay(date);
    const beforeState = await collectionState();
    assert.equal(beforeState.reads, 36);
    const early = await action('/connections/' + connectionId + '?/history', {from:next, to:next}, 400);
    assert.equal(early.status, 400);
    assert.equal((await request(api + query)).status, 401);
    assert.equal((await mcpRequest(args, {})).status, 401);
    const before = await rest();
    assert.equal(before.reportingTimeZone, 'Asia/Shanghai');
    assert.deepEqual(before.windows, {
      current:{start:'2026-03-01', end:'2026-03-02'},
      previous:{start:'2026-02-28', end:'2026-03-01'}
    });
    assertTotals(before, 'CNY', '0', '1.25001', '-1.25001');
    assert.deepEqual(await mcp(), before);
    assert.deepEqual(await collectionState(), beforeState);

    await setClock(release);
    await importDay(next);
    const cutoffState = await collectionState();
    const atCutoff = await anomaly();
    assert.deepEqual(atCutoff, {
      provider:'moonshot', reportingTimeZone:'Asia/Shanghai', date:next, sourceRef, state:'assessed',
      connection:{id:connectionId,label:'Synthetic Kimi billing account'},
      series:[{receiptState:'comparable', observedAt:release, readings:[
        {date:'2026-02-02',amount:'2.50001',observedAt:beforeRelease},
        ...[...baselineDates,'2026-02-28'].map(date => ({date,amount:'1.25001',observedAt:beforeRelease})),
        {date:'2026-03-01',amount:'0',observedAt:beforeRelease},
        {date:next,amount:'6.25005',observedAt:release}
      ], assessment:{
        kind:'spike', reason:'thresholds_exceeded', date:next, currency:'CNY',
        thresholds:{minimumAbsoluteIncrease:'5.00004',minimumRelativeIncreaseBps:7500},
        observed:'6.25005', expected:'1.25001', delta:'5.00004', mad:'0',
        baseline:{start:'2026-02-02',end:next,usableDays:8}, evidence:[{date:next,amount:'6.25005'}]
      }, products:{
        state:'assessed',sourceRef:'https://platform.kimi.com/docs/admin-api/billing-product-bills',
        usableDays:8,present:2,comparable:2,anomalous:1,
        findings:[{id:'product/model/inference/kimi-k2%2Fstandard',label:'model · inference · kimi-k2/standard',assessment:{
          kind:'spike', reason:'thresholds_exceeded', date:next, currency:'CNY',
          thresholds:{minimumAbsoluteIncrease:'5.00004',minimumRelativeIncreaseBps:7500},
          observed:'6.25', expected:'1.24996', delta:'5.00004', mad:'0',
          baseline:{start:'2026-02-02',end:next,usableDays:8}, evidence:[{date:next,amount:'6.25'}]
        }}]
      }}]
    });
    assert.deepEqual(await anomaly(latestAnomalyArgs), atCutoff);
    assert.equal((await anomalyRest(anomalyArgs, {})).status, 401);
    assert.equal((await anomalyTool(anomalyArgs, {})).status, 401);
    for (const invalid of [{date:'2026-02-30'}, {date:'2026-03-03'}, {connectionId:'invalid'}]) {
      await rejectAnomaly({...anomalyArgs,...invalid});
    }
    const duplicateDate = new URLSearchParams(anomalyArgs);
    duplicateDate.append('date', '2026-03-01');
    assert.equal((await anomalyRest(duplicateDate)).status, 400);
    assert.deepEqual(await collectionState(), cutoffState);

    await setClock(beforeRelease);
    await rejectAnomaly(anomalyArgs);
    const lastAvailable = await anomaly(latestAnomalyArgs);
    assert.equal(lastAvailable.date, '2026-03-01');
    assert.deepEqual(lastAvailable.series.map(({receiptState,assessment}) =>
      [receiptState,assessment.kind,assessment.observed,assessment.baseline.usableDays]), [['comparable','normal','0',8]]);
    assert.deepEqual(lastAvailable.series.map(({products})=>[products.state,products.present,products.findings]),
      [['assessed',0,[]]]);
    assert.deepEqual(await collectionState(), cutoffState);

    const rawAt = '2026-03-02T23:00:01.000Z';
    const {meta:{changes:rawRows}} = await DB.prepare(`INSERT INTO observations
      (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at,
        period_start,period_end,reported_date)
      SELECT connection_id,resource_id,metric_id,kind,'999.00001',unit,currency,source,quality,coverage,completeness,?,
        period_start,period_end,reported_date
      FROM observations WHERE connection_id=? AND metric_id='moonshot.daily_billed_fee' AND reported_date=? LIMIT 1`)
      .bind(rawAt, connectionId, next).run();
    assert.equal(rawRows, 1, 'a newer raw observation exists without an organization receipt');
    await setClock(rawAt);
    assert.deepEqual(await anomaly(), atCutoff);

    await action('/settings?/save', {locale:'en', timeZone:'America/Los_Angeles', displayCurrency:'USD'});
    const defaultCosts = await browser('/costs?cloudflareDate=' + next);
    assert.match(defaultCosts, /data-moonshot-anomaly-link/);
    assert.doesNotMatch(defaultCosts, /data-moonshot-cost-anomaly=/);
    const costAnomaly = await browser(costsAnomalyPath);
    assert.match(costAnomaly, /data-moonshot-cost-anomaly="assessed"/);
    assert.match(costAnomaly, /data-moonshot-anomaly-currency="CNY"/);
    assert.match(costAnomaly, /data-moonshot-anomaly-receipt="comparable"/);
    assert.match(costAnomaly, /data-moonshot-anomaly-reason="thresholds_exceeded"/);
    assert.match(costAnomaly, /data-moonshot-product-anomalies="assessed"/);
    assert.match(costAnomaly, /data-moonshot-anomaly-product="product\/model\/inference\/kimi-k2%2Fstandard"/);
    assert.match(costAnomaly, /data-moonshot-product-anomaly-source/);
    assert.match(costAnomaly, /<time datetime="2026-03-02">Mar 2, 2026 · <span>Asia\/Shanghai<\/span>/);
    assert.match(costAnomaly, /<time datetime="2026-03-02T23:00:00.000Z">Mar 3, 2026, 7:00\sAM<\/time> ·\s*<span>Asia\/Shanghai<\/span>/);
    assert.match(costAnomaly, /6\.25005/);
    assert.match(costAnomaly, /5\.00004/);
    assert.match(costAnomaly, /name="cloudflareDate" value="2026-03-02"/);
    const verifiedReadings = costAnomaly.match(/<[^>]+\bdata-moonshot-anomaly-readings\b[^>]*>[\s\S]*?<\/details>/)?.[0] ?? '';
    assert.match(verifiedReadings, /<details\b[^>]*>[\s\S]*?<table\b/);
    assert.match(verifiedReadings, /<th\b[^>]*scope="col"[^>]*>Billing date \(Asia\/Shanghai\)<\/th>/);
    assert.deepEqual([...verifiedReadings.matchAll(/datetime="(\d{4}-\d{2}-\d{2})"/g)].map(([,date]) => date),
      atCutoff.series[0].readings.map(reading => reading.date));
    const candidateReading = (verifiedReadings.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [])
      .find(row => row.includes('datetime="2026-03-02"')) ?? '';
    assert.match(candidateReading, /<td[^>]*>CNY\s6\.25005<\/td>/);
    assert.match(verifiedReadings, /2\.50001/);
    assert.doesNotMatch(verifiedReadings, /999\.00001/);
    await action('/settings?/save', {locale:'en', timeZone:'UTC', displayCurrency:'USD'});
    await setClock(release);
    assert.deepEqual(await collectionState(), cutoffState);
    const evidence = await DB.prepare(`SELECT reported_date, charge_period_start, charge_period_end, reported_cost, billing_currency,
      source_ref, mapping_version FROM cost_records WHERE connection_id=? AND reported_date=?`).bind(connectionId, next).first();
    assert.deepEqual(evidence, {
      reported_date:'2026-03-02', charge_period_start:'2026-03-01T16:00:00.000Z', charge_period_end:'2026-03-02T16:00:00.000Z',
      reported_cost:'6.25005', billing_currency:'CNY', source_ref:sourceRef, mapping_version:'moonshot/1'
    });
    const atReleaseState = await collectionState();
    const ready = await rest();
    assert.equal(ready.reportingTimeZone, 'Asia/Shanghai');
    assert.deepEqual(ready.windows, {
      current:{start:'2026-03-02', end:'2026-03-03'},
      previous:{start:'2026-03-01', end:'2026-03-02'}
    });
    assertTotals(ready, 'CNY', '6.25005', '0', '6.25005');
    assert.deepEqual(ready.comparisons[0].projects, {
      items:[{id:projectId, label:'Team at charge cutoff', current:'6.25005', previous:'0', delta:'6.25005'}],
      residual:{current:'0', previous:'0', delta:'0'}
    });
    assert.equal(ready.comparisons[0].moonshotProductCoverage,'complete');
    const products = {
      items:[
        {id:'product/model/inference/kimi-k2%2Fstandard',label:'model · inference · kimi-k2/standard',current:'6.25',previous:'0',delta:'6.25'},
        {id:'product/tool/search/web-search',label:'tool · search · web-search',current:'0.00005',previous:'0',delta:'0.00005'}
      ],
      residual:{current:'0',previous:'0',delta:'0'}
    };
    assert.deepEqual(ready.comparisons[0].services,products);
    assert.deepEqual(await mcp(), ready);

    const converted = {...args, displayCurrency:'USD'};
    await DB.prepare('UPDATE fx_ecb_refresh SET next_at=0 WHERE id=1').run();
    const fx = await rest(converted);
    assert.deepEqual(fx.comparisons, ready.comparisons);
    assert.deepEqual(fx.fx, {currency:'USD', state:'ready', comparisons:[{
      currency:'CNY', state:'ready', current:'1.25001', previous:'0', delta:'1.25001', constantRateDelta:'0.625005',
      fxEffect:'0.625005', referenceDate:'2026-03-01', rates:[
        {date:'2026-03-01', rateDate:'2026-02-28', rate:'0.1', source:'Synthetic stored rate'},
        {date:'2026-03-02', rateDate:'2026-03-02', rate:'0.2', source:'Synthetic stored rate'}
      ]
    }]});
    assert.deepEqual(await mcp(converted), fx);
    assert.equal((await DB.prepare('SELECT next_at FROM fx_ecb_refresh WHERE id=1').first()).next_at, 0);
    assert.deepEqual(await collectionState(), atReleaseState);
    await DB.prepare('UPDATE fx_ecb_refresh SET next_at=? WHERE id=1').bind(Date.parse('2026-03-04T00:00:00Z')).run();

    const monthly = {...args, period:'monthToDate'};
    const month = await rest(monthly);
    assertTotals(month, 'CNY', '6.25005', '3.50006', '2.74999');
    assert.deepEqual(month.windows, {
      current:{start:'2026-03-01', end:'2026-03-03'},
      previous:{start:'2026-02-01', end:'2026-02-03'}
    });
    assert.equal(month.comparisons[0].moonshotProductCoverage,'complete');
    assert.deepEqual(await mcp(monthly), month);
    const changes = await browser('/costs/changes?' + query);
    const periods = changes.match(/<section[^>]+aria-labelledby="cost-change-periods"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(periods, /Synthetic Kimi billing account/);
    assert.match(periods, /datetime="2026-03-02"/);
    assert.match(periods, /datetime="2026-03-01"/);
    assert.match(periods, /Asia\/Shanghai/);
    assert.doesNotMatch(periods, /<span>UTC<\/span>/);
    assert.match(changes, /id="cost-change-CNY"/);
    assert.match(changes, /6\.25005/);
    assert.match(changes, /data-moonshot-product-coverage="complete"/);
    assert.match(changes, /kimi-k2\/standard/);
    const focusedProducts = await browser('/costs/changes?' + new URLSearchParams({...monthly,currency:'CNY',dimension:'services'}));
    assert.match(focusedProducts, /data-moonshot-product-coverage="complete"/);
    assert.match(focusedProducts, /web-search/);
    const overviewProducts = await browser('/?breakdown=all');
    assert.match(overviewProducts, /id="overview-breakdown-moonshot-CNY-services"/);
    const overview = await browser('/');
    const group = overview.match(/<div[^>]+data-comparison-provider="moonshot" data-comparison-state="ready"[\s\S]*?<\/ul>/)?.[0] ?? '';
    assert.match(group, /Asia\/Shanghai/);
    assert.match(group, /datetime="2026-03-02"/);
    assert.match(group, /datetime="2026-02-02"/);
    assert.match(group, /data-comparison-currency="CNY" data-comparison-delta="2.74999"/);
    assert.match(group, new RegExp('provider=moonshot&amp;period=monthToDate&amp;connectionId=' + connectionId));
    assert.deepEqual(await collectionState(), atReleaseState);

    await setClock('2026-03-01T22:59:59.999Z');
    const waiting = await browser('/');
    assert.match(waiting, /data-comparison-provider="moonshot" data-comparison-state="waiting_for_period"/);
    assert.match(waiting, /Waiting for enough complete days in Asia\/Shanghai to compare with last month\./);

    const thirdRelease = '2026-03-03T23:00:00.000Z';
    const fourthRelease = '2026-03-04T23:00:00.000Z';
    await DB.batch([
      DB.prepare('UPDATE fx_ecb_refresh SET next_at=? WHERE id=1').bind(Date.parse('2026-03-10T00:00:00Z')),
      DB.prepare(`INSERT INTO fixed_contracts
        (id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        VALUES ('0b000000-0000-4000-8000-000000000005','Synthetic Kimi fixed fee','connection',?,
          'monthly','2026-03-01','2026-03-20','7.25','CNY','included')`).bind(connectionId)
    ]);
    await setClock('2026-03-03T22:59:59.999Z');
    const twoDays = await forecast();
    assert.equal(twoDays.meta.moonshotCoverage.expectedThrough, '2026-03-03');
    assert.deepEqual(moonshotRows(twoDays).map(({observedDays,reason,forecast})=>[observedDays,reason,forecast]),
      [[2,'insufficient_days',null]]);
    assert.deepEqual(await collectionState(), atReleaseState);
    await setClock(thirdRelease);
    const missingThird = await forecast();
    assert.equal(missingThird.meta.moonshotCoverage.expectedThrough, '2026-03-04');
    assert.deepEqual(moonshotRows(missingThird).map(({observedDays,observedThrough,reason,forecast})=>
      [observedDays,observedThrough,reason,forecast]), [[2,'2026-03-03','incomplete_history',null]]);
    const uncollected = await anomaly({...anomalyArgs,date:'2026-03-03'});
    assert.deepEqual(uncollected.series.map(({receiptState,observedAt,assessment}) =>
      [receiptState,observedAt,assessment.kind,assessment.reason,assessment.observed]),
      [['missing',null,'unavailable','missing_candidate',null]]);
    assert.equal(uncollected.series[0].readings.at(-1).date, next);
    assert.deepEqual(await collectionState(), atReleaseState);
    await importDay('2026-03-03');

    const threeDayState = await collectionState();
    const splitMismatch = await rest();
    assertTotals(splitMismatch,'CNY','2.74995','6.25005','-3.5001');
    assert.equal(splitMismatch.comparisons[0].moonshotProductCoverage,'unavailable');
    assert.deepEqual(splitMismatch.comparisons[0].services.items,[]);
    assert.equal(splitMismatch.comparisons[0].services.residual.delta,'-3.5001');
    const estimate = await forecast();
    assert.deepEqual(estimate.meta.moonshotCoverage, {state:'ready',
      connection:{id:connectionId,label:'Synthetic Kimi billing account'}, expectedThrough:'2026-03-04',
      unavailableCurrencies:[], reportingPeriod});
    const [projected] = moonshotRows(estimate);
    assert.deepEqual(projected, {
      connectionId, connectionLabel:'Synthetic Kimi billing account', providerId:'moonshot', resourceId:'account',
      coverage:'account', metricId:'moonshot.daily_billed_fee', currency:'CNY', sourceRef, method:forecastMethod,
      reportingPeriod, observedDays:3, observedThrough:'2026-03-04', lastObservedAt:thirdRelease,
      forecast:{amount:'93',currency:'CNY'}, quality:'forecast', reason:'projected',
      scenarioRange:{low:{amount:'9',currency:'CNY'}, high:{amount:'184.0014',currency:'CNY'}},
      backtest:null, fixedCosts:null
    });
    for (const path of ['/costs','/']) assertForecastRow(await browser(path), projected);
    const kimiScopedPath = '/?'+new URLSearchParams({connection:connectionId,section:'billing',currency:'CNY',
      from:'2026-03-01',to:'2026-03-31'});
    const historyOnly = await browser(kimiScopedPath);
    assert.match(historyOnly,/id="overview-scoped-forecast"[^>]*data-overview-forecast-state="unavailable"/);
    assert.doesNotMatch(historyOnly,/data-overview-forecast-estimate=/);
    // Reproduce the organization receipt persisted by a regular collection.
    await DB.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
      SELECT connection_id,billing_account_key,billing_currency,observed_at FROM cost_records
      WHERE connection_id=? AND metric_id='moonshot.daily_billed_fee' AND reported_date='2026-03-03'
        AND completeness='complete' ORDER BY observed_at DESC LIMIT 1`).bind(connectionId).run();
    try {
      const kimiScoped = await browser(kimiScopedPath);
      assert.match(kimiScoped,/id="overview-scoped-forecast"[^>]*data-overview-forecast-state="ready"/);
      assert.match(kimiScoped,/data-overview-forecast-time-zone="Asia\/Shanghai"/);
      assert.match(kimiScoped,/data-overview-forecast-observed-through="2026-03-03"/);
      assert.match(kimiScoped,/data-overview-forecast-actual="9"/);
      assert.match(kimiScoped,/data-overview-forecast-remaining="84"/);
      assert.match(kimiScoped,/data-overview-forecast-estimate="93"/);
      assert.doesNotMatch(kimiScoped,/data-overview-forecast-combined=/);
    } finally {
      await DB.prepare('DELETE FROM moonshot_forecast_payers WHERE connection_id=?').bind(connectionId).run();
    }
    assert.deepEqual(await collectionState(), threeDayState);

    await setClock(fourthRelease);
    const missingFourth = await forecast(connectionId);
    assert.equal(missingFourth.meta.moonshotCoverage.expectedThrough, '2026-03-05');
    assert.deepEqual(moonshotRows(missingFourth).map(({observedDays,observedThrough,reason,forecast,scenarioRange})=>
      [observedDays,observedThrough,reason,forecast,scenarioRange]), [[3,'2026-03-04','incomplete_history',null,null]]);
    assert.deepEqual(await collectionState(), threeDayState);
    await importDay('2026-03-04');
    const recordedFourth = moonshotRows(await forecast(connectionId));
    assert.deepEqual(recordedFourth.map(({forecast,backtest})=>[forecast,backtest]),
      [[{amount:'77.5',currency:'CNY'}, null]],'history advances the projection without issuing a historical prediction');

    const reviseFourth = async amount => {
      await DB.prepare('UPDATE fixture_state SET at_ms=at_ms+60000,fourth_amount=?').bind(amount).run();
      await importDay('2026-03-04');
    };
    await reviseFourth(null);
    const withdrawnState = await collectionState();
    const withdrawnEstimate = await forecast(connectionId);
    assert.deepEqual(moonshotRows(withdrawnEstimate).map(({observedDays,observedThrough,reason,forecast,scenarioRange,backtest})=>
      [observedDays,observedThrough,reason,forecast,scenarioRange,backtest]), [[3,'2026-03-04','incomplete_history',null,null,null]]);
    for (const path of ['/costs','/']) {
      const html = await browser(path);
      assertForecastRow(html, moonshotRows(withdrawnEstimate)[0]);
      const links = [...html.matchAll(/href="(\/dashboards\/moonshot\?[^" ]+)"/g)]
        .map(([,href]) => new URL(href.replaceAll('&amp;', '&'), base).searchParams);
      assert.ok(links.some(query => query.get('connection') === connectionId && query.get('section') === 'billing' &&
        query.get('from') === '2026-03-01' && query.get('to') === '2026-03-04'));
      assert.doesNotMatch(html, /href="[^"]*#history-import-title"/);
    }
    assert.deepEqual(await collectionState(), withdrawnState);

    await reviseFourth(0);
    const restoredState = await collectionState();
    const confirmedZero = moonshotRows(await forecast(connectionId));
    assert.deepEqual(confirmedZero.map(({observedDays,observedThrough,forecast,scenarioRange})=>
      [observedDays,observedThrough,forecast,scenarioRange]), [[4,'2026-03-05',{amount:'69.75',currency:'CNY'},
      {low:{amount:'9',currency:'CNY'}, high:{amount:'177.75135',currency:'CNY'}}]]);
    assertForecastRow(await browser('/costs'), confirmedZero[0]);
    assert.deepEqual(await collectionState(), restoredState);
    await setClock(release);

    await seedConnection(otherId, 'Synthetic Kimi USD account', 'global');
    const unscoped = {provider:'moonshot', period:'day'};
    assert.deepEqual(await rest(unscoped), ready);
    assert.equal((await rest({...args, connectionId:otherId})).state, 'unavailable');
    await importDay('2026-03-01', otherId);
    await importDay(next, otherId);
    assert.equal((await rest(unscoped)).state, 'ambiguous_scope');
    const inUsd = {...args, connectionId:otherId};
    const usd = await rest(inUsd);
    assertTotals(usd, 'USD', '6.25005', '0', '6.25005');
    assert.equal(usd.comparisons[0].moonshotProductCoverage,'complete');
    assert.deepEqual(usd.comparisons[0].services,products);
    assert.deepEqual(await mcp(inUsd), usd);
    assert.deepEqual(await rest(), ready);
    const usdAnomaly = await anomaly({...anomalyArgs,connectionId:otherId});
    assert.equal(usdAnomaly.sourceRef, 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills');
    assert.equal(usdAnomaly.connection.id, otherId);
    assert.deepEqual(usdAnomaly.series.map(({receiptState,assessment}) => [receiptState,assessment.currency,
      assessment.observed,assessment.reason,assessment.baseline.usableDays,assessment.thresholds]),
      [['comparable','USD','6.25005','insufficient_baseline',1,{minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000}]]);
    assert.equal((await anomaly({provider:'moonshot',date:next})).state, 'ambiguous_scope');
    assert.equal((await anomaly({...anomalyArgs,connectionId:projectId})).state, 'no_connection');
    const usdAnomalyPage = await browser(costsAnomalyPath.replace(connectionId, otherId));
    assert.match(usdAnomalyPage, /data-moonshot-anomaly-currency="USD"/);
    assert.doesNotMatch(usdAnomalyPage, /data-moonshot-anomaly-currency="CNY"/);
    assert.match(await browser(costsAnomalyPath.replace(next, '2026-03-03')), /data-moonshot-cost-anomaly="invalid_date"/);
    assert.match(await browser('/costs/changes?' + query), /<select name="connectionId"/);
    for (const malformed of ['connectionId=invalid', 'connectionId=' + connectionId + '&connectionId=' + otherId]) {
      assert.equal((await request(api + 'provider=moonshot&' + malformed, {headers:bearer})).status, 400);
      const invalidSelection = await browser('/costs/changes?provider=moonshot&' + malformed);
      assert.match(invalidSelection, /<select name="connectionId"/);
      assert.doesNotMatch(invalidSelection, /id="cost-change-(CNY|USD)"/);
    }
    const invalidTool = await mcpRequest({...args, connectionId:'invalid'});
    const invalidPayload = await invalidTool.json();
    assert.ok(invalidPayload.result?.isError || invalidPayload.error, JSON.stringify(invalidPayload));

    await setClock(thirdRelease);
    const beforeScopeReads = await collectionState();
    const mixedScope = await forecast();
    assert.equal(mixedScope.meta.moonshotCoverage.state, 'ambiguous_scope');
    assert.deepEqual(moonshotRows(mixedScope), []);
    for (const path of ['/costs','/']) {
      const html = await browser(path);
      assert.match(html, /data-moonshot-forecast-state="ambiguous_scope"/);
      assert.doesNotMatch(html, /data-forecast-provider="moonshot"/);
    }
    const focusedPath = '/costs?moonshotForecastConnection=';
    const scopeHtml = await browser(focusedPath + connectionId + '&cloudflareDate=2026-03-02');
    assert.match(scopeHtml, /name="moonshotForecastConnection"/);
    assert.match(scopeHtml, /name="cloudflareDate" value="2026-03-02"/);
    assertForecastRow(scopeHtml, projected);
    assert.deepEqual(moonshotRows(await forecast(connectionId)), [projected]);
    const globalOnly = moonshotRows(await forecast(otherId));
    assert.deepEqual(globalOnly.map(({connectionId,currency,observedDays,reason,sourceRef})=>
      [connectionId,currency,observedDays,reason,sourceRef]),
      [[otherId,'USD',2,'incomplete_history','https://platform.kimi.ai/docs/admin-api/billing-daily-bills']]);
    assertForecastRow(await browser(focusedPath + otherId), globalOnly[0]);
    for (const invalid of ['invalid', connectionId + '&moonshotForecastConnection=' + otherId]) {
      const selection = await browser(focusedPath + invalid);
      assert.match(selection, /name="moonshotForecastConnection"/);
      assert.doesNotMatch(selection, /data-forecast-provider="moonshot"/);
    }
    assert.deepEqual(await collectionState(), beforeScopeReads);
    await setClock(release);

    await revision(750005);
    await importDay(next);
    const corrected = await rest();
    assertTotals(corrected, 'CNY', '7.50005', '0', '7.50005');
    assert.deepEqual(await mcp(), corrected);

    await revision(null);
    await importDay(next);
    const withdrawn = await rest();
    assert.equal(withdrawn.state, 'unavailable');
    assert.deepEqual(withdrawn.comparisons, []);
    assert.deepEqual(withdrawn.gaps, [{currency:'CNY', currentObservedDays:0, previousObservedDays:1}]);
    assert.deepEqual(await mcp(), withdrawn);
    assert.doesNotMatch(await browser('/costs/changes?' + query), /id="cost-change-CNY"/);
    const anomalyWithdrawn = await anomaly();
    assert.deepEqual(anomalyWithdrawn.series.map(({receiptState,observedAt,assessment}) =>
      [receiptState,observedAt,assessment.kind,assessment.observed]), [['withdrawn','2026-03-02T23:02:00.000Z','unavailable',null]]);
    assert.equal(anomalyWithdrawn.series[0].readings.at(-1).date, '2026-03-01');
    assert.equal(anomalyWithdrawn.series[0].products.state,'unavailable');
    assert.match(await browser(costsAnomalyPath), /data-moonshot-anomaly-receipt="withdrawn"/);

    await revision(625005);
    await importDay(next);
    assert.deepEqual(await rest(), ready);

    // A newer receipt from a second CN credential can contradict the dated bill for the same payer.
    await seedConnection(peerId, 'Synthetic duplicate Kimi billing account', 'china');
    await revision(750005);
    await importDay(next, peerId);
    const conflictState = await collectionState();
    const conflict = await anomaly();
    assert.deepEqual(conflict.series.map(({receiptState,observedAt,assessment}) =>
      [receiptState,observedAt,assessment.reason,assessment.observed]),
      [['conflicting','2026-03-02T23:03:00.000Z','missing_candidate',null]]);
    assert.equal(conflict.series[0].readings.at(-1).date, '2026-03-01');
    assert.equal(conflict.series[0].products.state,'unavailable');
    assert.match(await browser(costsAnomalyPath), /data-moonshot-anomaly-receipt="conflicting"/);
    const peerDisagrees = await anomaly({...anomalyArgs,connectionId:peerId});
    assert.deepEqual(peerDisagrees.series.map(({receiptState,assessment}) => [receiptState,assessment.observed]),
      [['comparable','7.50005']]);
    const peerContext = await anomaly({...anomalyArgs,connectionId:peerId,date:'2026-03-01'});
    assert.equal(peerContext.state, 'unavailable', 'a different credential cannot supply a candidate or baseline');
    assert.deepEqual(peerContext.series, []);
    assert.deepEqual(await collectionState(), conflictState);

    await revision(null);
    await importDay(next, peerId);
    const peerWithdrawalState = await collectionState();
    assert.deepEqual(await anomaly(), conflict);
    const peerWithdrawal = await anomaly({...anomalyArgs,connectionId:peerId});
    assert.deepEqual(peerWithdrawal.series.map(({receiptState,observedAt,assessment}) =>
      [receiptState,observedAt,assessment.observed]), [['withdrawn','2026-03-02T23:05:00.000Z',null]]);
    assert.deepEqual(await collectionState(), peerWithdrawalState);

    await revision(625005, 'another-test-org');
    await importDay(next);
    const mixed = await rest();
    assert.equal(mixed.state, 'ambiguous_scope');
    assert.deepEqual(mixed.comparisons, [], 'an organization change cannot be combined with the previous billing account');
    assert.deepEqual(await mcp(), mixed);
    const mixedAnomaly = await anomaly();
    assert.equal(mixedAnomaly.state, 'ambiguous_scope');
    assert.deepEqual(mixedAnomaly.series, []);
    const {results:paths} = await DB.prepare('SELECT origin,path,count(*) AS count FROM fixture_reads GROUP BY origin,path ORDER BY origin,path').all();
    const successPaths = [
      '/v1/admin/organizations', '/v1/admin/organizations/billings/daily_bills',
      '/v1/admin/organizations/billings/product_bills', '/v1/admin/organizations/usage/completions'
    ];
    assert.deepEqual(paths, [
      ...successPaths.map(path => ({origin:'https://api.moonshot.ai', path, count:2})),
      ...successPaths.map(path => ({origin:'https://api.moonshot.cn', path, count:20}))
    ]);
  } finally {
    await server.close();
    await rm(root, {recursive:true, force:true});
  }
});
