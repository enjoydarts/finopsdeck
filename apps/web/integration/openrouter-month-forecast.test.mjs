import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';

const now = '2026-12-05T22:00:00.000Z';
const metricId = 'openrouter.daily_inference_cost';
const sourceRef = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint';
const method = 'utc_daily_reported_cost_run_rate';
const primary = { id:'c7080000-0000-4000-8000-000000000001', label:'Synthetic OpenRouter forecast' };
const secondary = { id:'c7080000-0000-4000-8000-000000000002', label:'Synthetic OpenRouter second account' };
const token = () => randomBytes(32).toString('base64url');
const usd = amount => ({ amount, currency:'USD' });
const openRouterRows = ({data}) => data.filter(row => row.providerId === 'openrouter');
const scopeUrl = id => '/costs?openrouterForecastConnection=' + id;

function assertForecastRow(html, connectionId, reason, amount) {
  const rows = html.match(/<[^>]*data-forecast-provider="openrouter"[^>]*>/g) ?? [];
  assert.equal(rows.length, 1);
  const [row] = rows;
  for (const [attribute,value] of Object.entries({connection:connectionId,currency:'USD',method,reason})) {
    assert.ok(row.includes(`data-forecast-${attribute}="${value}"`), row);
  }
  if (amount === null) assert.doesNotMatch(row, /data-forecast-amount=/);
  else assert.ok(row.includes(`data-forecast-amount="${amount}"`), row);
}

test('OpenRouter month-end forecasts use the same saved credit evidence in browser, REST and MCP', { timeout:30_000 }, async () => {
  const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
  const config = JSON.parse(await readFile(built, 'utf8'));
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-openrouter-month-forecast-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  await cp(dirname(built), bundle, { recursive:true });
  const fixture = join(bundle, 'fixed-clock.mjs');
  await writeFile(fixture, `
    import worker from ${JSON.stringify('./' + basename(config.main))};
    const ActualDate = Date;
    const now = ActualDate.parse(${JSON.stringify(now)});
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    let upstreamRequests = 0;
    globalThis.fetch = async () => {
      upstreamRequests++;
      throw new Error('Unexpected upstream fetch in OpenRouter forecast integration');
    };
    export default { ...worker, fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/__fixture/upstream-requests') return Response.json(upstreamRequests);
      return worker.fetch(request, env, ctx);
    } };
  `);
  config.main = fixture;
  const setupToken = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({ root, workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:token()}}] });
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const request = (path, options) => server.fetch(new URL(path, base).href, { redirect:'manual', ...options });
    const setup = await request('/setup', { method:'POST', headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:token(),locale:'en',timeZone:'Asia/Tokyo',displayCurrency:'USD'}) });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const issued = await request('/settings?/createToken', { method:'POST',
      headers:{origin:base,cookie,'x-sveltekit-action':'true',accept:'application/json'},
      body:new URLSearchParams({label:'OpenRouter month integration',days:'1'}) });
    assert.equal(issued.status, 200);
    const action = await issued.json();
    assert.equal(action.type, 'success');
    const values = JSON.parse(action.data);
    const bearer = { authorization:'Bearer ' + values[values[0].token] };
    const rest = async connectionId => {
      const response = await request('/api/v1/forecast' + (connectionId ? '?connectionId=' + connectionId : ''), { headers:bearer });
      assert.equal(response.status, 200);
      return response.json();
    };
    const browser = async path => {
      const response = await request(path, { headers:{cookie,accept:'text/html'} });
      assert.equal(response.status, 200, path);
      return response.text();
    };
    const mcp = async connectionId => {
      const response = await request('/mcp', { method:'POST',
        headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
          params:{name:'get_forecast',arguments:connectionId ? {connectionId} : {}}}) });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.ok(payload.result?.structuredContent, JSON.stringify(payload));
      return payload.result.structuredContent;
    };
    const assertMcpParity = async (report, connectionId) => {
      const { asOf, nextCursor, ...summary } = report.meta;
      assert.equal(nextCursor, null);
      assert.deepEqual(await mcp(connectionId), { data:{ rows:report.data, ...summary }, asOf });
    };
    const seedConnection = ({id,label}) => DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'openrouter',?,'connected','2026-12-01T00:00:00.000Z',?)`).bind(id,label,Date.parse('2027-01-01'));
    const seedDay = (id, day, amount) => {
      const date = '2026-12-0' + day;
      const start = date + 'T00:00:00.000Z';
      const end = '2026-12-0' + (day + 1) + 'T00:00:00.000Z';
      const observedAt = '2026-12-0' + (day + 1) + 'T01:00:00.000Z';
      // Mirror the SDK's account-wide Activity mapping and same-observation receipt key.
      return [
        DB.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
          billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
          VALUES (?,?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
          .bind(id,JSON.stringify([metricId,'account','USD',start,end]),sourceRef,start,end,amount,metricId,observedAt),
        DB.prepare(`INSERT INTO openrouter_activity_receipts(connection_id,charge_date,observed_at,credit_amount)
          VALUES (?,?,?,?)`).bind(id,date,observedAt,amount)
      ];
    };
    await DB.batch([
      seedConnection(primary),
      ...['0','2.25','4.5','2.25'].flatMap((amount,index) => seedDay(primary.id,index+1,amount)),
      DB.prepare(`INSERT INTO fixed_contracts
        (id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        VALUES ('c7080000-0000-4000-8000-000000000003','Synthetic fixed fee','connection',?,
          'monthly','2026-12-01','2026-12-20','25','USD','included')`).bind(primary.id)
    ]);

    assert.equal((await request('/api/v1/forecast')).status, 401);
    const ready = await rest();
    assert.equal(ready.meta.asOf, now);
    assert.equal(ready.meta.periodStart, '2026-12-01');
    assert.equal(ready.meta.periodEnd, '2027-01-01');
    assert.deepEqual(ready.meta.openrouterCoverage, {
      state:'ready', connection:primary, expectedThrough:'2026-12-05',
      unavailableCurrencies:[], missingDates:[], adjustmentDates:[]
    });
    assert.deepEqual(openRouterRows(ready), [{
      providerId:'openrouter', connectionId:primary.id, connectionLabel:primary.label,
      metricId, sourceRef, method, resourceId:'account', coverage:'account', currency:'USD',
      reason:'projected', quality:'forecast', observedDays:4, observedThrough:'2026-12-05',
      lastObservedAt:'2026-12-05T01:00:00.000Z', forecast:usd('69.75'),
      scenarioRange:{low:usd('9'),high:usd('130.5')}, backtest:{scoredDays:1,meanAbsoluteError:usd('0')}, fixedCosts:null
    }]);
    await assertMcpParity(ready);
    for (const path of ['/','/costs']) {
      const html = await browser(path);
      assert.match(html,/data-openrouter-forecast-state="ready"/);
      assertForecastRow(html,primary.id,'projected','69.75');
    }

    await DB.batch([seedConnection(secondary), ...[1,2,3,4].flatMap(day => seedDay(secondary.id,day,'1.5'))]);
    const ambiguous = await rest();
    assert.equal(ambiguous.meta.openrouterCoverage.state, 'ambiguous_scope');
    assert.deepEqual(openRouterRows(ambiguous), []);
    await assertMcpParity(ambiguous);
    for (const path of ['/','/costs']) {
      const html = await browser(path);
      assert.match(html,/data-openrouter-forecast-state="ambiguous_scope"/);
      assert.doesNotMatch(html,/data-forecast-provider="openrouter"/);
    }
    const selected = await rest(secondary.id.toUpperCase());
    assert.deepEqual(openRouterRows(selected).map(({connectionId,forecast}) => [connectionId,forecast]),
      [[secondary.id,usd('46.5')]]);
    await assertMcpParity(selected,secondary.id.toUpperCase());
    const scoped = await browser(scopeUrl(secondary.id));
    assert.match(scoped,/name="openrouterForecastConnection"/);
    assertForecastRow(scoped,secondary.id,'projected','46.5');

    await DB.prepare(`UPDATE openrouter_activity_receipts SET credit_amount='4.75'
      WHERE connection_id=? AND charge_date='2026-12-03'`).bind(primary.id).run();
    const gap = await rest(primary.id);
    assert.deepEqual(gap.meta.openrouterCoverage.missingDates, ['2026-12-03']);
    assert.deepEqual(gap.meta.openrouterCoverage.adjustmentDates, []);
    assert.deepEqual(openRouterRows(gap).map(({observedDays,reason,forecast}) => [observedDays,reason,forecast]),
      [[3,'incomplete_history',null]]);
    await assertMcpParity(gap,primary.id);
    const gapHtml = await browser(scopeUrl(primary.id));
    assert.match(gapHtml, /data-openrouter-forecast-missing-dates="2026-12-03"/);
    assertForecastRow(gapHtml,primary.id,'incomplete_history',null);

    const reviseDay = (amount, observedAt) => DB.batch([
      DB.prepare(`UPDATE cost_records SET reported_cost=?, observed_at=?
        WHERE connection_id=? AND metric_id=? AND charge_period_start='2026-12-03T00:00:00.000Z'`)
        .bind(amount,observedAt,primary.id,metricId),
      DB.prepare(`UPDATE openrouter_activity_receipts SET credit_amount=?, observed_at=?
        WHERE connection_id=? AND charge_date='2026-12-03'`).bind(amount,observedAt,primary.id)
    ]);
    // The latest revision can affect the projection, but it was unavailable before December 4 closed.
    await reviseDay('4.75','2026-12-05T02:00:00.000Z');
    const revised = await rest(primary.id);
    assert.deepEqual(openRouterRows(revised).map(({forecast,backtest}) => [forecast,backtest]), [[usd('71.6875'),null]]);
    await assertMcpParity(revised,primary.id);

    await reviseDay('-4.75','2026-12-05T03:00:00.000Z');
    const adjusted = await rest(primary.id);
    assert.equal(adjusted.meta.openrouterCoverage.state, 'ready');
    assert.deepEqual(adjusted.meta.openrouterCoverage.missingDates, []);
    assert.deepEqual(adjusted.meta.openrouterCoverage.adjustmentDates, ['2026-12-03']);
    assert.deepEqual(openRouterRows(adjusted).map(({reason,forecast,scenarioRange,backtest,fixedCosts}) =>
      [reason,forecast,scenarioRange,backtest,fixedCosts]), [['adjustments_present',null,null,null,null]]);
    await assertMcpParity(adjusted,primary.id);
    const adjustmentHtml = await browser(scopeUrl(primary.id));
    assert.match(adjustmentHtml, /data-openrouter-forecast-adjustment-dates="2026-12-03"/);
    assertForecastRow(adjustmentHtml,primary.id,'adjustments_present',null);
    assert.deepEqual(await rest(secondary.id), selected);
    assert.equal(await (await request('/__fixture/upstream-requests')).json(), 0);
  } finally {
    await server.close();
    await rm(root, { recursive:true, force:true });
  }
});
