import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { formatAlertValue } from '../src/lib/alert-values.ts';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';

const now = '2026-03-10T06:30:00.000Z'; // March 9 is still in progress in America/Los_Angeles.
const sourceRef = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
const metricId = 'vercel.daily_billed_cost';
const forecastMethod = 'pacific_daily_billed_cost_run_rate';
const team = { id:'a8090000-0000-4000-8000-000000000001', label:'Synthetic Vercel team', scope:'team/team_synthetic' };
const org = { id:'a8090000-0000-4000-8000-000000000002', label:'Synthetic Vercel organization', scope:'organization/org_other' };
const projectId = 'a8090000-0000-4000-8000-000000000003';
const signed = '-1.250000000000000019';
const amountTotal = '4.749999999999999981';
const token = () => randomBytes(32).toString('base64url');
const dayArgs = { provider:'vercel', period:'day', connectionId:team.id };
const api = args => '/api/v1/cost-changes?' + new URLSearchParams(args);
const comparisonPage = args => '/costs/changes?' + new URLSearchParams(args);
const anomalyApi = args => '/api/v1/cost-anomalies?' + new URLSearchParams(args);

test('Vercel billed cost comparisons, forecasts and anomalies use closed Pacific dates across browser, REST and MCP', { timeout:40_000 }, async () => {
  const built = fileURLToPath(new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url));
  const config = JSON.parse(await readFile(built, 'utf8'));
  config.assets.directory = resolve(dirname(built), config.assets.directory);
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-vercel-cost-comparison-'));
  const bundle = join(root, 'worker');
  const configPath = join(root, 'wrangler.json');
  await cp(dirname(built), bundle, { recursive:true, filter:path => !basename(path).startsWith('.dev.vars') });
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
      throw new Error('Unexpected upstream fetch in saved Vercel billing analysis');
    };
    export default { ...worker, fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/__fixture/upstream-requests') return Response.json(upstreamRequests);
      return worker.fetch(request, env, ctx);
    } };
  `);
  config.main = fixture;
  const setupToken = token();
  await writeFile(configPath, JSON.stringify(config));
  const server = createTestHarness({ root, workers:[{configPath, secrets:{SETUP_TOKEN:setupToken, DATA_ENCRYPTION_KEY_V1:token()}}] });
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const request = (path, options) => server.fetch(new URL(path, base).href, { redirect:'manual', ...options });
    const setup = await request('/setup', { method:'POST', headers:{origin:base, accept:'text/html'},
      body:new URLSearchParams({setupToken, password:token(), locale:'en', timeZone:'Asia/Tokyo', displayCurrency:'USD'}) });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const issued = await request('/settings?/createToken', { method:'POST',
      headers:{origin:base, cookie, 'x-sveltekit-action':'true', accept:'application/json'},
      body:new URLSearchParams({label:'Vercel comparison fixture', days:'1'}) });
    assert.equal(issued.status, 200);
    const action = await issued.json();
    assert.equal(action.type, 'success');
    const values = JSON.parse(action.data);
    const bearer = { authorization:'Bearer ' + values[values[0].token] };
    const rest = async args => {
      const response = await request(api(args), {headers:bearer});
      if (response.status !== 200) assert.equal(response.status, 200, await response.text());
      return response.json();
    };
    const compare = async args => {
      const report = await rest(args);
      assert.equal(report.meta.asOf, now);
      const response = await request('/mcp', { method:'POST',
        headers:{...bearer, 'content-type':'application/json', accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'get_cost_changes', arguments:args}}) });
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.deepEqual(payload.result?.structuredContent, {data:report.data, asOf:now});
      return report.data;
    };
    const forecast = async connectionId => {
      const args = connectionId ? {connectionId} : {};
      const restResponse = await request('/api/v1/forecast?' + new URLSearchParams(args), {headers:bearer});
      if (restResponse.status !== 200) assert.equal(restResponse.status, 200, await restResponse.text());
      const {data,meta:{asOf,nextCursor,...meta}} = await restResponse.json();
      assert.equal(asOf, now);
      assert.equal(nextCursor, null);
      const mcpResponse = await request('/mcp', {method:'POST',
        headers:{...bearer, 'content-type':'application/json', accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0', id:2, method:'tools/call', params:{name:'get_forecast',arguments:args}})});
      assert.equal(mcpResponse.status, 200);
      assert.deepEqual((await mcpResponse.json()).result?.structuredContent, {data:{rows:data,...meta},asOf});
      return {rows:data.filter(row => row.providerId === 'vercel'),coverage:meta.vercelCoverage};
    };
    const anomaly = async args => {
      const selection = {provider:'vercel',...args};
      const restResponse = await request(anomalyApi(selection),{headers:bearer});
      if (restResponse.status !== 200) assert.equal(restResponse.status,200,await restResponse.text());
      const {data,meta} = await restResponse.json();
      assert.deepEqual(meta,{asOf:now});
      const mcpResponse = await request('/mcp',{method:'POST',
        headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'get_cost_anomalies',arguments:selection}})});
      assert.equal(mcpResponse.status,200);
      assert.deepEqual((await mcpResponse.json()).result?.structuredContent,{data,asOf:now});
      return data;
    };
    const html = async path => {
      const response = await request(path, {headers:{cookie, accept:'text/html'}});
      assert.equal(response.status, 200);
      return response.text();
    };

    const addConnection = ({id,label}) => DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'vercel',?,'connected','2026-01-01T00:00:00.000Z',?)`).bind(id,label,Date.parse('2027-01-01'));
    const payer = async ({scope}) => accountKey('vercel', scope.startsWith('team/') ? scope : scope.slice('organization/'.length));
    const teamHash = await payer(team);
    const orgHash = await payer(org);
    const dayRow = (connection, hash, {date,periodStart:start,periodEnd:end}, cost, mapping = 'vercel/2') =>
      DB.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
        focus_input_version,billing_account_key,billing_currency,reported_date,charge_period_start,charge_period_end,
        billed_cost,effective_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES (?,?,?,'native_focus',?,'1.3',?,'USD',?,?,?,?,'88.125',?,'daily','account','complete',?)`)
        .bind(connection.id,JSON.stringify([metricId,connection.scope,'USD',start,end]),mapping,sourceRef,hash,
          date,start,end,cost,metricId,new Date(Date.parse(end) + 3_600_000).toISOString());
    const march = Array.from({length:8}, (_,i) => pacificDay('2026-03-0' + (i + 1)));
    const february = Array.from({length:28}, (_,i) => pacificDay('2026-02-' + String(i+1).padStart(2,'0')));
    assert.equal(march[7].periodStart, '2026-03-08T08:00:00.000Z');
    assert.equal(march[7].periodEnd, '2026-03-09T07:00:00.000Z');
    await DB.batch([
      addConnection(team),
      ...march.map((day,i) => dayRow(team,teamHash,day,['1','1','1','1','1','1','0','2'][i])),
      ...february.map(day => dayRow(team,teamHash,day,day.date==='2026-02-28' ? '-1.000000000000000019' : '2')),
      dayRow(team,teamHash,{date:'2026-03-08',periodStart:'2026-03-08T00:00:00.000Z',periodEnd:'2026-03-09T00:00:00.000Z'},'1000','vercel/legacy_utc_day'),
      DB.prepare(`INSERT INTO fx_rates VALUES
        ('USD','EUR','2026-03-08','0.8','Synthetic stored rate'),
        ('USD','EUR','2026-03-09','0.9','Synthetic stored rate')`),
      DB.prepare(`INSERT INTO project_allocation_history (connection_id,project_id,project_name,weight_bps,effective_from)
        VALUES (?,?,'Project at Pacific close',10000,'2026-03-09T06:30:00.000Z')`).bind(team.id,projectId),
      DB.prepare(`INSERT INTO fixed_contracts
        (id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        VALUES ('a8090000-0000-4000-8000-000000000004','Synthetic Vercel renewal','connection',?,
          'monthly','2026-03-01','2026-03-20','25','USD','included')`).bind(team.id)
    ]);
    const publishKind = (kind,date) => DB.prepare(`INSERT INTO vercel_daily_charge_provenance
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,charge_kind)
      SELECT connection_id,source_record_key,observed_at,billing_account_key,billed_cost,?
      FROM cost_records WHERE connection_id=? AND mapping_version='vercel/2' AND reported_date=?
      ON CONFLICT(connection_id,source_record_key) DO UPDATE SET
        observed_at=excluded.observed_at,billed_cost=excluded.billed_cost,charge_kind=excluded.charge_kind`)
      .bind(kind,team.id,date);

    assert.equal((await request(anomalyApi({provider:'vercel'}))).status,401);
    const unclassified = await anomaly({});
    assert.equal(unclassified.series[0].receiptState,'unclassified');
    assert.equal(unclassified.series[0].assessment.kind,'unavailable');
    await DB.batch(march.map(day => publishKind('usage',day.date)));
    const spike = await anomaly({});
    assert.equal(spike.provider,'vercel');
    assert.equal(spike.state,'assessed');
    assert.equal(spike.reportingTimeZone,'America/Los_Angeles');
    assert.equal(spike.date,'2026-03-08');
    const [spendAnomaly] = spike.series;
    assert.equal(spendAnomaly.receiptState,'comparable');
    assert.deepEqual(
      [spendAnomaly.assessment.kind,spendAnomaly.assessment.expected,spendAnomaly.assessment.observed,spendAnomaly.assessment.delta,
        spendAnomaly.assessment.baseline.usableDays],
      ['spike','1','2','1',7]);
    assert.ok(spendAnomaly.readings.some(({date,amount}) => date === '2026-03-07' && amount === '0'));
    assert.ok(!JSON.stringify(spike).includes(teamHash));
    const anomalyPage = '/costs?' + new URLSearchParams({vercelAnomaly:'1',vercelConnection:team.id,vercelDate:'2026-03-08'});
    const spikePage = await html(anomalyPage);
    assert.match(spikePage,/data-vercel-anomaly-state="assessed"/);
    assert.match(spikePage,/data-vercel-anomaly-receipt="comparable"/);
    assert.match(spikePage,/data-vercel-anomaly-reason="thresholds_exceeded"/);
    assert.match(spikePage,/data-vercel-anomaly-source/);
    assert.match(spikePage,/America\/Los_Angeles/);
    assert.equal((await request(anomalyApi({provider:'vercel',date:'2026-03-09'}),{headers:bearer})).status,400);

    const publishSku = (day,sku,label,amount) => DB.prepare(`INSERT INTO vercel_daily_cost_breakdowns
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products)
      SELECT connection_id,source_record_key,observed_at,billing_account_key,billed_cost,?
      FROM cost_records WHERE connection_id=? AND mapping_version='vercel/2' AND reported_date=?`)
      .bind(JSON.stringify([{id:sku,label,amount}]),team.id,day.date);
    await DB.batch(march.map((day,i)=>i===7 ? publishSku(day,'edge/compute','Edge <compute>','2')
      : publishSku(day,'requests','Requests',i===6 ? '0' : '1')));
    const skuReview=(await anomaly({connectionId:team.id})).series[0].products;
    assert.deepEqual([skuReview.state,skuReview.usableDays,skuReview.present,skuReview.comparable,skuReview.anomalous],
      ['assessed',7,1,1,1]);
    assert.deepEqual(skuReview.findings.map(({id,label,assessment})=>[id,label,assessment.kind,assessment.delta]),
      [['sku/edge%2Fcompute','Edge <compute>','new_spend','2']]);
    const skuPage=await html(anomalyPage);
    assert.match(skuPage,/data-vercel-product-anomaly-review="assessed"/);
    assert.match(skuPage,/data-vercel-product-anomaly="sku\/edge%2Fcompute"/);
    assert.match(skuPage,/Edge &lt;compute(?:&gt;|>)/);
    await DB.prepare(`DELETE FROM vercel_daily_cost_breakdowns WHERE connection_id=? AND
      source_record_key=(SELECT source_record_key FROM cost_records WHERE connection_id=? AND reported_date='2026-03-07'
        AND mapping_version='vercel/2')`).bind(team.id,team.id).run();
    const shortSkuReview=(await anomaly({connectionId:team.id})).series[0];
    assert.equal(shortSkuReview.assessment.kind,'spike');
    assert.deepEqual([shortSkuReview.products.state,shortSkuReview.products.usableDays,shortSkuReview.products.findings],
      ['assessed',6,[]]);
    assert.match(await html(anomalyPage),/data-vercel-anomaly-history/);


    // A non-usage row can be hidden by the daily sum. The booked total remains intact.
    await publishKind('non_usage','2026-03-08').run();
    const fee = await anomaly({connectionId:team.id,date:'2026-03-08'});
    assert.equal(fee.series[0].receiptState,'non_usage');
    assert.equal(fee.series[0].reportedAmount,'2');
    assert.equal(fee.series[0].assessment.kind,'unavailable');
    assert.equal(fee.series[0].assessment.observed,null);
    assert.ok(!fee.series[0].readings.some(({date}) => date === '2026-03-08'));
    assert.equal(fee.series[0].products.state,'unavailable');

    assert.equal((await request('/api/v1/forecast')).status, 401);
    const reportingPeriod = {timeZone:'America/Los_Angeles',periodStart:'2026-03-01',periodEnd:'2026-04-01'};
    const projected = await forecast();
    assert.deepEqual(projected.coverage, {state:'ready',connection:{id:team.id,label:team.label},
      expectedThrough:'2026-03-09',unavailableCurrencies:[],reportingPeriod,missingDates:[],adjustmentDates:[],lastMonthBacktest:null});
    assert.equal(projected.rows.length,1);
    const [projection] = projected.rows;
    assert.deepEqual({method:projection.method,reason:projection.reason,observedDays:projection.observedDays,
      observedThrough:projection.observedThrough,forecast:projection.forecast,period:projection.reportingPeriod,
      backtest:projection.backtest,fixedCosts:projection.fixedCosts},
    {method:forecastMethod,reason:'projected',observedDays:8,observedThrough:'2026-03-09',
      forecast:{amount:'31',currency:'USD'},period:reportingPeriod,backtest:null,fixedCosts:null});
    assert.ok(!JSON.stringify(projected).includes(teamHash));
    for (const path of ['/costs','/']) {
      const forecastPage = await html(path);
      assert.match(forecastPage, /data-vercel-forecast-state="ready"/);
      const row = forecastPage.match(/<[^>]*data-forecast-provider="vercel"[^>]*>/)?.[0] ?? '';
      assert.ok(row.includes('data-forecast-amount="31"'));
    }
    const scopedForecastPath = '/?'+new URLSearchParams({connection:team.id,section:'billing',currency:'USD',
      from:'2026-03-01',to:'2026-03-31'});
    const nativeScoped = await html(scopedForecastPath);
    assert.match(nativeScoped,/id="overview-scoped-forecast"[^>]*data-overview-forecast-state="ready"/);
    assert.match(nativeScoped,/data-overview-forecast-time-zone="America\/Los_Angeles"/);
    assert.match(nativeScoped,/data-overview-forecast-observed-through="2026-03-08"/);
    assert.match(nativeScoped,/data-overview-forecast-actual="8"/);
    assert.match(nativeScoped,/data-overview-forecast-remaining="23"/);
    assert.match(nativeScoped,/data-overview-forecast-estimate="31"/);
    assert.doesNotMatch(nativeScoped,/data-overview-forecast-combined=/);

    const saveForecast = DB.prepare(`INSERT INTO vercel_forecast_samples
      (connection_id,forecast_date,period_start,billing_account_key,captured_at,observed_days,daily_amount,month_end_amount,model_version)
      VALUES (?,?,?,?,?,?,?,?,1)`);
    await DB.batch([
      saveForecast.bind(team.id,'2026-02-22','2026-02-01',teamHash,'2026-02-22T11:00:00.000Z',21,'2','56'),
      saveForecast.bind(team.id,'2026-03-08','2026-03-01',teamHash,'2026-03-08T11:00:00.000Z',7,'1.125000000000000001','34.875000000000000031')
    ]);
    const scored = await forecast(team.id);
    assert.deepEqual(scored.rows[0].backtest,{scoredDays:1,meanAbsoluteError:{amount:'0.874999999999999999',currency:'USD'}});
    assert.deepEqual(scored.coverage.lastMonthBacktest,{
      reportingPeriod:{timeZone:'America/Los_Angeles',periodStart:'2026-02-01',periodEnd:'2026-03-01'},
      forecastDate:'2026-02-22',issuedAt:'2026-02-22T11:00:00.000Z',remainingDays:7,
      forecast:{amount:'56',currency:'USD'},actual:{amount:'52.999999999999999981',currency:'USD'},
      absoluteError:{amount:'3.000000000000000019',currency:'USD'}
    });
    assert.ok(!JSON.stringify(scored).includes(teamHash));
    for (const path of ['/costs','/']) {
      const accuracyPage = await html(path);
      assert.match(accuracyPage,/data-vercel-month-backtest="ready"/);
      assert.ok(accuracyPage.includes('data-vercel-month-backtest-forecast="56"'));
      assert.ok(accuracyPage.includes('data-vercel-month-backtest-actual="52.999999999999999981"'));
      assert.ok(accuracyPage.includes('data-vercel-month-backtest-absolute-error="3.000000000000000019"'));
    }
    const scopedAccuracy = await html(scopedForecastPath);
    assert.match(scopedAccuracy,/data-forecast-backtest-provider="vercel"/);
    assert.match(scopedAccuracy,/data-forecast-backtest-time-zone="America\/Los_Angeles"/);
    assert.match(scopedAccuracy,/data-forecast-backtest-actual="52\.999999999999999981"/);

    const {periodStart:start,periodEnd:end} = march[7];
    await DB.prepare(`UPDATE cost_records SET billed_cost=? WHERE connection_id=? AND source_record_key=?`)
      .bind(signed,team.id,JSON.stringify([metricId,team.scope,'USD',start,end])).run();
    await publishKind('adjustment','2026-03-08').run();
    const credit = await anomaly({connectionId:team.id});
    assert.equal(credit.series[0].receiptState,'adjustment');
    assert.equal(credit.series[0].reportedAmount,signed);
    assert.equal(credit.series[0].assessment.kind,'unavailable');
    assert.match(await html(anomalyPage),/data-vercel-anomaly-receipt="adjustment"/);
    const adjusted = await forecast(team.id);
    assert.deepEqual(adjusted.coverage.adjustmentDates,['2026-03-08']);
    assert.deepEqual(adjusted.rows.map(({reason,forecast}) => [reason,forecast]),[['adjustments_present',null]]);
    assert.deepEqual(adjusted.rows[0].backtest,{scoredDays:1,meanAbsoluteError:{amount:'2.37500000000000002',currency:'USD'}});
    const adjustedScoped = await html(scopedForecastPath);
    assert.match(adjustedScoped,/data-overview-forecast-reason="adjustments_present"/);
    assert.doesNotMatch(adjustedScoped,/data-overview-forecast-estimate=/);

    assert.equal((await request(api(dayArgs))).status, 401);
    const report = await compare(dayArgs);
    assert.equal(report.provider, 'vercel');
    assert.equal(report.reportingTimeZone, 'America/Los_Angeles');
    assert.equal(report.state, 'ready');
    assert.deepEqual(report.windows, {
      previous:{start:'2026-03-07',end:'2026-03-08'}, current:{start:'2026-03-08',end:'2026-03-09'}
    });
    assert.deepEqual(report.comparisons.map(({currency,current,previous,delta}) => [currency,current,previous,delta]),
      [['USD',signed,'0',signed]]);
    assert.deepEqual(report.comparisons[0].projects, {
      items:[{id:projectId, label:'Project at Pacific close', current:signed, previous:'0', delta:signed}],
      residual:{current:'0',previous:'0',delta:'0'}
    });
    assert.deepEqual(report.comparisons[0].services.items, []);
    assert.deepEqual(report.comparisons[0].resources.items, []);
    assert.ok(!JSON.stringify(report).includes(teamHash), 'payer key remains internal');

    const inEuro = await compare({...dayArgs,displayCurrency:'EUR'});
    assert.deepEqual(inEuro.comparisons, report.comparisons);
    assert.deepEqual(inEuro.fx.comparisons[0].rates, [
      {date:'2026-03-07', rateDate:'2026-03-08', rate:'0.8', source:'Synthetic stored rate'},
      {date:'2026-03-08', rateDate:'2026-03-09', rate:'0.9', source:'Synthetic stored rate'}
    ]);

    const page = await html(comparisonPage(dayArgs));
    assert.match(page, /America\/Los_Angeles/);
    assert.match(page, /name="connectionId"/);
    assert.match(page, /data-vercel-comparison-source/);
    assert.ok(page.includes(formatAlertValue('en',signed,'USD','money')));
    const monthArgs = {...dayArgs, period:'monthToDate'};
    const month = await compare(monthArgs);
    assert.deepEqual(month.windows, {
      previous:{start:'2026-02-01',end:'2026-02-09'}, current:{start:'2026-03-01',end:'2026-03-09'}
    });
    assert.deepEqual(month.comparisons.map(({current,previous}) => [current,previous]), [[amountTotal,'16']]);
    assert.match(await html('/'), /data-comparison-provider="vercel" data-comparison-state="ready"/);

    await DB.batch([addConnection(org), dayRow(org,orgHash,march[6],'5'), dayRow(org,orgHash,march[7],'9')]);
    const ambiguous = await compare({provider:'vercel',period:'day'});
    assert.equal(ambiguous.state, 'ambiguous_scope');
    assert.deepEqual(ambiguous.comparisons, []);
    const orgReport = await compare({...dayArgs, connectionId:org.id.toUpperCase()});
    assert.deepEqual(orgReport.comparisons.map(({current,previous}) => [current,previous]), [['9','5']]);
    assert.equal(orgReport.comparisons[0].vercelProductCoverage,'unavailable');
    assert.equal(orgReport.comparisons[0].vercelTeamCoverage,'unavailable');
    assert.deepEqual(orgReport.comparisons[0].vercelSpendDrivers,{state:'unavailable'});
    const publishBreakdown = (day,products,teams,unallocated,usage) => DB.prepare(`INSERT INTO vercel_daily_cost_breakdowns
      (connection_id,source_record_key,observed_at,billing_account_key,billed_cost,products,teams,team_unallocated,product_usage)
      SELECT connection_id,source_record_key,observed_at,billing_account_key,billed_cost,?,?,?,?
      FROM cost_records WHERE connection_id=? AND reported_date=?`)
      .bind(JSON.stringify(products),JSON.stringify(teams),unallocated,JSON.stringify(usage),org.id,day.date);
    await DB.batch([
      publishBreakdown(march[6],[{id:'prod_compute',label:'Earlier compute name',amount:'5'}],[],'5',
        [{id:'prod_compute',unit:'GB-Hours',quantity:'100',effectiveCost:'7'}]),
      publishBreakdown(march[7],[{id:'prod_compute',label:'Compute',amount:'9.25'},
        {id:'prod_credit',label:'Product credit adjustment',amount:'-0.25'}],
        [{id:'team_deliver',label:'Delivery',amount:'6.5'}],'2.5',
        [{id:'prod_compute',unit:'GB-Hours',quantity:'125',effectiveCost:'10'}])
    ]);
    const orgArgs = {...dayArgs,connectionId:org.id};
    const [drivers] = (await compare(orgArgs)).comparisons;
    assert.equal(drivers.vercelProductCoverage,'complete');
    assert.equal(drivers.vercelTeamCoverage,'complete');
    assert.deepEqual(drivers.services,{
      items:[{id:'sku/prod_compute',label:'Compute',current:'9.25',previous:'5',delta:'4.25'},
        {id:'sku/prod_credit',label:'Product credit adjustment',current:'-0.25',previous:'0',delta:'-0.25'}],
      residual:{current:'0',previous:'0',delta:'0'}
    });
    assert.deepEqual(drivers.vercelTeams,{
      items:[{id:'team_deliver',label:'Delivery',current:'6.5',previous:'0',delta:'6.5'}],
      residual:{current:'2.5',previous:'5',delta:'-2.5'}
    });
    assert.deepEqual(drivers.vercelSpendDrivers,{
      state:'ready',comparableProducts:1,excludedProducts:1,
      volumeEffect:'1.75',unitCostEffect:'1.25',commitmentEffect:'1.25',residual:'-0.25',
      items:[{id:'sku/prod_compute',label:'Compute',unit:'GB-Hours',previousQuantity:'100',currentQuantity:'125',
        previousAverageEffectiveCost:'0.07',currentAverageEffectiveCost:'0.08',delta:'4.25',
        volumeEffect:'1.75',unitCostEffect:'1.25',commitmentEffect:'1.25',residual:'0'}]
    });
    const renderedDrivers = await html(comparisonPage(orgArgs));
    assert.match(renderedDrivers,/data-vercel-product-coverage="complete"/);
    assert.match(renderedDrivers,/data-vercel-team-coverage="complete"/);
    assert.match(renderedDrivers,/Product credit adjustment/);
    assert.match(renderedDrivers,/Delivery/);
    assert.match(renderedDrivers,/data-vercel-spend-drivers="ready"/);
    assert.match(renderedDrivers,/data-vercel-spend-driver-product="sku\/prod_compute"/);
    assert.match(renderedDrivers,/data-vercel-spend-driver-effect="volumeEffect" data-value="1\.75"/);
    assert.match(renderedDrivers,/GB-Hours/);
    await DB.prepare("UPDATE vercel_daily_cost_breakdowns SET product_usage=NULL WHERE connection_id=? AND billed_cost='9'").bind(org.id).run();
    const [missingUsage]=(await compare(orgArgs)).comparisons;
    assert.deepEqual(missingUsage.vercelSpendDrivers,{state:'unavailable'});
    assert.deepEqual(missingUsage.services,drivers.services);
    assert.deepEqual(missingUsage.vercelTeams,drivers.vercelTeams);
    await DB.prepare("UPDATE vercel_daily_cost_breakdowns SET products='[]' WHERE connection_id=? AND billed_cost='9'").bind(org.id).run();
    const [incomplete] = (await compare(orgArgs)).comparisons;
    assert.equal(incomplete.vercelProductCoverage,'unavailable');
    assert.deepEqual(incomplete.services.items,[]);
    assert.equal(incomplete.vercelTeamCoverage,'complete');
    assert.equal(incomplete.delta,'4');

    assert.equal((await request(api({...dayArgs,connectionId:'malformed'}), {headers:bearer})).status, 400);
    assert.equal((await compare({...dayArgs,connectionId:projectId})).state, 'no_connection');

    const ambiguousForecast = await forecast();
    assert.equal(ambiguousForecast.coverage.state,'ambiguous_scope');
    assert.deepEqual(ambiguousForecast.rows,[]);
    assert.equal((await forecast(team.id.toUpperCase())).rows[0].connectionId,team.id);
    assert.equal((await forecast(projectId)).coverage.state,'no_connection');
    assert.equal((await anomaly({})).state,'ambiguous_scope');
    assert.equal((await anomaly({connectionId:team.id.toUpperCase()})).series[0].receiptState,'adjustment');
    assert.match(await html('/costs?vercelForecastConnection='+team.id), /name="vercelForecastConnection"/);
    const scopedOverview = await html('/?vercelForecastConnection='+team.id);
    assert.match(scopedOverview, /data-vercel-forecast-state="ready"/);
    assert.ok(scopedOverview.includes(`href="/costs?vercelForecastConnection=${team.id}#vercel-forecast-scope"`));

    const emptyReceipt = '2026-03-09T09:00:00.000Z';
    await DB.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'vercel/empty-report','provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
      .bind(team.id,JSON.stringify(['vercel/empty-report',teamHash,start,emptyReceipt]),sourceRef,teamHash,start,end,team.scope,metricId,emptyReceipt).run();
    const withdrawn = await compare(dayArgs);
    assert.equal(withdrawn.state, 'unavailable');
    assert.deepEqual(withdrawn.comparisons, []);
    assert.deepEqual(withdrawn.gaps, [{currency:'USD',currentObservedDays:0,previousObservedDays:1}]);
    assert.equal((await compare({...dayArgs,connectionId:org.id})).state, 'ready');
    const absentAnomaly = (await anomaly({connectionId:team.id})).series[0];
    assert.equal(absentAnomaly.receiptState,'missing');
    assert.equal(absentAnomaly.reportedAmount,null);
    const missing = await forecast(team.id);
    assert.deepEqual(missing.coverage.missingDates,['2026-03-08']);
    assert.deepEqual(missing.coverage.adjustmentDates,[]);
    assert.deepEqual(missing.rows.map(({reason,forecast}) => [reason,forecast]),[['incomplete_history',null]]);
    assert.equal(missing.rows[0].backtest,null,'a withdrawn actual cannot be scored as zero');

    await DB.prepare(`UPDATE cost_records SET billed_cost='0', observed_at='2026-03-09T10:00:00.000Z'
      WHERE connection_id=? AND source_record_key=?`).bind(team.id, JSON.stringify([metricId,team.scope,'USD',start,end])).run();
    const restored = await compare(dayArgs);
    assert.equal(restored.state, 'ready');
    assert.deepEqual(restored.comparisons.map(({current,previous,delta}) => [current,previous,delta]), [['0','0','0']]);
    const restoredForecast = await forecast(team.id);
    assert.deepEqual(restoredForecast.coverage.missingDates,[]);
    assert.equal(restoredForecast.rows[0].observedDays,8);
    assert.equal(restoredForecast.rows[0].reason,'projected');
    assert.deepEqual(restoredForecast.rows[0].backtest,{scoredDays:1,meanAbsoluteError:{amount:'1.125000000000000001',currency:'USD'}});
    assert.equal(await DB.prepare('SELECT COUNT(*) AS n FROM vercel_forecast_samples').first('n'),2,
      'browser, REST and MCP reads do not store or change forecast samples');
    assert.equal(await (await request('/__fixture/upstream-requests')).json(), 0);
  } finally {
    await server.close();
    await rm(root, { recursive:true, force:true });
  }
});
