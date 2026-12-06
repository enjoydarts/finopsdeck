import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {cp,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createTestHarness,unstable_splitSqlQuery} from 'wrangler';
import {digestToken,encryptCredentials} from '../../../packages/core/src/security.ts';
import {cloudflareBillingSourceRef} from '../src/lib/server/cloudflare-cost-evidence.ts';
import {accountKey} from '../../../packages/providers/src/cost-mapping.ts';

const workspace = fileURLToPath(new URL('..',import.meta.url));
const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
const secret = () => randomBytes(32).toString('base64url');
const now = '2026-12-04T08:00:00.000Z';
const monthStart = '2026-12-01T00:00:00.000Z';
const otherAnchor = '2026-11-15T00:00:00.000Z';
const metric = 'cloudflare.daily_billed_usage_cost';
const method = 'utc_daily_metered_cost_run_rate';
const primary = {id:'cf200000-0000-4000-8000-000000000001',label:'Synthetic Cloudflare forecast',account:'a'.repeat(32)};
const secondary = {id:'cf200000-0000-4000-8000-000000000002',label:'Synthetic Cloudflare second account',account:'b'.repeat(32)};
const contractId = 'cf200000-0000-4000-8000-000000000003';
const renewal = '2026-12-03';
const nativeMonth = '193.750000000000000031';
const combinedMonth = '201.000000000000000031';
const subscriptionScope = id => createHash('sha256').update(JSON.stringify(['cloudflare',id])).digest('hex');
const primaryScope=subscriptionScope('PRIMARY-PLAN-1');
const secondaryScope=subscriptionScope('SECONDARY-PLAN-1');
const forecasts = ({data}) => data.filter(row => row.providerId === 'cloudflare');
const scopeUrl = id => '/costs?cloudflareForecastConnection='+id;

function assertForecastRow(html,id,currency,amount) {
  const rows = html.match(/<[^>]*data-forecast-provider="cloudflare"[^>]*>/g) ?? [];
  assert.equal(rows.length,1);
  const [row] = rows;
  assert.ok(row.includes('data-forecast-connection="'+id+'"'));
  assert.ok(row.includes('data-forecast-currency="'+currency+'"'));
  assert.ok(row.includes('data-forecast-method="'+method+'"'));
  if (amount === null) assert.doesNotMatch(row,/data-forecast-amount=/);
  else assert.ok(row.includes('data-forecast-amount="'+amount+'"'));
}

test('Cloudflare calendar-month forecasts use saved metered evidence across Costs, Overview, REST and MCP', {timeout:30_000}, async () => {
  const built = join(workspace,'.svelte-kit/cloudflare/worker/wrangler.json');
  const config = JSON.parse(await readFile(built,'utf8'));
  config.assets.directory = resolve(dirname(built),config.assets.directory);
  const root = await mkdtemp(join(tmpdir(),'finopsdeck-cloudflare-forecast-'));
  const bundle = join(root,'worker');
  const configPath = join(root,'wrangler.json');
  await cp(dirname(built),bundle,{recursive:true});
  const fixture = join(bundle,'fixed-clock.mjs');
  await writeFile(fixture,`
    export { default } from ${JSON.stringify('./'+basename(config.main))};
    const RealDate = Date;
    const fixtureNow = RealDate.parse(${JSON.stringify(now)});
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [fixtureNow])); }
      static now() { return fixtureNow; }
    };
    globalThis.fetch = async () => { throw new Error('Unexpected upstream fetch in Cloudflare forecast integration'); };
  `);
  config.main = fixture;
  const setupToken = secret();
  const encryptionKey = secret();
  await writeFile(configPath,JSON.stringify(config));
  const server = createTestHarness({root,workers:[{configPath,secrets:{SETUP_TOKEN:setupToken,DATA_ENCRYPTION_KEY_V1:encryptionKey}}]});
  try {
    const base = (await server.listen()).url.origin;
    const {DB} = await server.getWorker().getEnv();
    const files = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file,migrations),'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    const request = (path,options) => server.fetch(new URL(path,base).href,{redirect:'manual',...options});
    const setup = await request('/setup',{method:'POST',headers:{origin:base,accept:'text/html'},
      body:new URLSearchParams({setupToken,password:secret(),locale:'en',timeZone:'Asia/Tokyo',displayCurrency:'EUR'})});
    assert.equal(setup.status,303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';',1)[0]).join('; ');
    assert.match(cookie,/finopsdeck_session=/);
    const issued = await request('/settings?/createToken',{method:'POST',
      headers:{origin:base,cookie,'x-sveltekit-action':'true',accept:'application/json'},
      body:new URLSearchParams({label:'Worker integration',days:'1'})});
    assert.equal(issued.status,200);
    const action = await issued.json();
    assert.equal(action.type,'success');
    const values = JSON.parse(action.data);
    const readToken = values[values[0].token];
    assert.match(readToken,/^[A-Za-z0-9_-]{43}$/);
    const bearer = {authorization:'Bearer '+readToken};
    const readForecast = async id => {
      const response = await request('/api/v1/forecast'+(id ? '?connectionId='+id : ''),{headers:bearer});
      assert.equal(response.status,200);
      return response.json();
    };
    const forecastHtml = async path => {
      const response = await request(path,{headers:{cookie,accept:'text/html'}});
      assert.equal(response.status,200);
      return response.text();
    };
    const mcpForecast = async id => {
      const response = await request('/mcp',{method:'POST',
        headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
          params:{name:'get_forecast',arguments:{connectionId:id}}})});
      assert.equal(response.status,200);
      return (await response.json()).result.structuredContent.data;
    };
    const seedConnection = ({id,label}) => DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,'cloudflare',?,'connected',?,?)`).bind(id,label,monthStart,Date.parse('2027-01-01'));
    const seedReceipt = (id,payer,date,receipt,charges) => DB.prepare(`INSERT INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges,subscription_scope) VALUES (?,?,?,?,?,?)`)
      .bind(id,date,receipt,payer,JSON.stringify(charges),id===primary.id ? primaryScope : secondaryScope);
    const payer = await accountKey('cloudflare',primary.account);
    const secondPayer = await accountKey('cloudflare',secondary.account);
    await DB.batch([
      seedConnection(primary),
      ...['0','6.250000000000000001','12.500000000000000002'].map((amount,index) => seedReceipt(primary.id,payer,'2026-12-0'+(index+1),
        '2026-12-0'+(index+2)+'T06:00:00.000Z',[
          ['USD',metric,amount,monthStart,false],['EUR',metric,'9921',otherAnchor,false]
        ])),
      ...Array.from({length:30},(_,index)=>{
        const date='2026-11-'+String(index+1).padStart(2,'0');
        const after=new Date(Date.parse(date)+30*60*60_000).toISOString();
        const last=index===29;
        return seedReceipt(primary.id,payer,date,after,[
          ['USD',metric,last ? '-1.125000000000000001' : '2','2026-11-01T00:00:00.000Z',last]
        ]);
      }),
      DB.prepare(`INSERT INTO utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
        captured_at,observed_days,daily_amount,month_end_amount,cloudflare_subscription_scope)
        VALUES (?,'2026-11-24','USD','cloudflare_metered',?,'2026-11-24T08:00:00.000Z',23,'2','60',?)`).bind(primary.id,payer,primaryScope),
      DB.prepare(`INSERT INTO fixed_contracts
        (id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        VALUES (?,'Synthetic fixed fee','connection',?,
          'monthly','2026-12-01',?,'7.25','USD','included')`).bind(contractId,primary.id,renewal),
      DB.prepare('INSERT INTO credentials(connection_id,encrypted) VALUES (?,?)').bind(primary.id,
        await encryptCredentials(encryptionKey,primary.id,{accountId:primary.account,apiKey:'synthetic-token'}))
    ]);

    const report = await readForecast();
    assert.equal(report.meta.periodStart,'2026-12-01');
    assert.equal(report.meta.periodEnd,'2027-01-01');
    const {cloudflareCoverage} = report.meta;
    assert.equal(cloudflareCoverage?.state,'ready');
    assert.deepEqual(cloudflareCoverage.connection,{id:primary.id,label:primary.label});
    assert.equal(cloudflareCoverage.expectedThrough,'2026-12-04');
    assert.deepEqual(cloudflareCoverage.unavailableCurrencies,['EUR']);
    assert.deepEqual(cloudflareCoverage.misalignedCurrencies,['EUR']);
    assert.deepEqual(cloudflareCoverage.lastMonthBacktests,[{
      reportingPeriod:{timeZone:'UTC',periodStart:'2026-11-01',periodEnd:'2026-12-01'},
      forecastDate:'2026-11-24',issuedAt:'2026-11-24T08:00:00.000Z',remainingDays:7,
      forecast:{amount:'60',currency:'USD'},actual:{amount:'56.874999999999999999',currency:'USD'},
      absoluteError:{amount:'3.125000000000000001',currency:'USD'}
    }]);
    assert.ok(!JSON.stringify(report).includes(payer));
    assert.ok(!JSON.stringify(report).includes(primaryScope));
    const rows = forecasts(report);
    assert.equal(rows.length,1);
    const [row] = rows;
    assert.deepEqual([row.connectionId,row.metricId,row.sourceRef,row.method,row.observedDays,row.observedThrough,row.lastObservedAt],[
      primary.id,metric,cloudflareBillingSourceRef,method,3,'2026-12-04','2026-12-04T06:00:00.000Z'
    ]);
    assert.deepEqual(row.forecast,{amount:nativeMonth,currency:'USD'});
    assert.deepEqual(row.scenarioRange,{
      low:{amount:'18.750000000000000003',currency:'USD'},
      high:{amount:'368.750000000000000059',currency:'USD'}
    });
    assert.deepEqual(row.fixedCosts.scheduled,{amount:'7.25',currency:'USD'});
    assert.deepEqual(row.fixedCosts.monthEndTotal,{amount:combinedMonth,currency:'USD'});

    for (const path of ['/','/costs']) {
      const html = await forecastHtml(path);
      assert.match(html,/data-cloudflare-forecast-state="ready"/);
      assert.match(html,/data-cloudflare-misaligned-currencies="EUR"/);
      assertForecastRow(html,primary.id,'USD',nativeMonth);
      assert.ok(html.includes('data-utc-month-backtest-provider="cloudflare"'));
      assert.ok(html.includes('data-utc-month-backtest-actual="56.874999999999999999"'));
      assert.ok(html.includes('data-utc-month-backtest-absolute-error="3.125000000000000001"'));
    }
    const cloudflareScopedPath = '/?'+new URLSearchParams({connection:primary.id,section:'billing',
      currency:'USD',from:'2026-12-01',to:'2026-12-03'});
    const cloudflareScoped = await forecastHtml(cloudflareScopedPath);
    assert.match(cloudflareScoped,/id="overview-scoped-forecast"[^>]*data-overview-forecast-state="ready"/);
    assert.match(cloudflareScoped,/data-overview-forecast-time-zone="UTC"/);
    assert.match(cloudflareScoped,/data-overview-forecast-observed-through="2026-12-03"/);
    assert.match(cloudflareScoped,/data-overview-forecast-actual="18\.750000000000000003"/);
    assert.match(cloudflareScoped,/data-overview-forecast-remaining="175\.000000000000000028"/);
    assert.match(cloudflareScoped,/data-overview-forecast-estimate="193\.750000000000000031"/);
    assert.match(cloudflareScoped,/data-forecast-backtest-actual="56\.874999999999999999"/);
    assert.doesNotMatch(cloudflareScoped,/data-overview-forecast-combined=|data-overview-forecast-currency="EUR"/);

    const fullMonthScope = {connection:primary.id,section:'billing',currency:'USD',from:'2026-12-01',to:'2026-12-31'};
    const fixedOverview = (scope = fullMonthScope) => forecastHtml('/?'+new URLSearchParams(scope));
    const fixedSchedule = /<section\b(?=[^>]*id="overview-scoped-fixed-costs")[^>]*>[\s\S]*?<\/section>/;
    const fee = (html,label) => html.match(new RegExp(`<dt\\b[^>]*>${label}</dt>\\s*<dd\\b[^>]*>([\\s\\S]*?)</dd>`))?.[1]
      .replaceAll(/<span\b[^>]*>[\s\S]*?<\/span>|<!--[\s\S]*?-->/g,'').trim().replaceAll(/\s+/g,' ') ?? '';
    const plannedOverview = await fixedOverview();
    assert.match(plannedOverview,/data-overview-forecast-estimate="193\.750000000000000031"/);
    const plannedSchedule = plannedOverview.match(fixedSchedule)?.[0];
    assert.ok(plannedSchedule,'the full UTC month shows the selected connection’s standalone fixed schedule');
    assert.match(plannedSchedule,/data-forecast-fixed-currency="USD"/);
    assert.equal(fee(plannedSchedule,'Scheduled payments'),'USD 7.25');
    assert.equal(fee(plannedSchedule,'Matched billed fees'),'USD 0.00');
    assert.doesNotMatch(plannedSchedule,/data-cloudflare-recorded-invoice-billed=/);

    const contractUrl='/costs/contracts/'+contractId;
    const renewalQuery='renewalOn='+renewal;
    const recordForm=await forecastHtml(contractUrl+'?'+renewalQuery);
    assert.match(recordForm,/data-cloudflare-fixed-invoice-form/);
    const viewer=secret();
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('cloudflare-forecast-viewer','viewer','active','en','UTC','USD',?)`).bind(now),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        VALUES (?,'cloudflare-forecast-viewer',?)`).bind(await digestToken(viewer),Date.parse(now)+60_000)
    ]);
    const viewerCookie='finopsdeck_session='+viewer;
    const viewerPage=await request(contractUrl+'?'+renewalQuery,{headers:{cookie:viewerCookie,accept:'text/html'}});
    assert.equal(viewerPage.status,200);
    assert.doesNotMatch(await viewerPage.text(),/data-cloudflare-fixed-invoice-form/);
    const entry={revision:'1',connectionGeneration:'0',renewalOn:renewal,invoiceNumber:'IN-1234',lineNumber:'2',issuedOn:renewal,
      serviceStart:renewal,serviceEnd:'2027-01-02',currency:'USD',amount:'7.2500',attested:'yes'};
    const postInvoice=(fields,headers={})=>request(contractUrl+'?/recordCloudflareInvoice&'+renewalQuery,{
      method:'POST',headers:{origin:base,cookie,accept:'text/html',...headers},body:new URLSearchParams(fields)
    });
    assert.equal((await postInvoice(entry,{cookie:viewerCookie})).status,403);
    assert.equal((await postInvoice(entry,{origin:'https://unrelated.example'})).status,403);
    assert.equal((await postInvoice({...entry,amount:'7.26'})).status,422);
    const recorded=await postInvoice(entry);
    const recordedHtml=await recorded.text();
    assert.equal(recorded.status,200);
    assert.match(recordedHtml,/data-cloudflare-recorded-invoice/);
    assert.match(recordedHtml,/IN-1234/);
    assert.equal((await postInvoice(entry)).status,422);
    assert.equal(await DB.prepare("SELECT count(*) AS n FROM contract_charge_links WHERE unlinked_at IS NULL").first('n'),1);
    assert.equal(await DB.prepare("SELECT count(*) AS n FROM cost_records WHERE connection_id=?").bind(primary.id).first('n'),0);
    const reconciled=await readForecast(primary.id);
    const [matched]=forecasts(reconciled);
    assert.equal(matched.forecast.amount,nativeMonth);
    assert.deepEqual(matched.fixedCosts.billed,{amount:'7.25',currency:'USD'});
    assert.deepEqual(matched.fixedCosts.recordedInvoiceBilled,matched.fixedCosts.billed);
    assert.deepEqual(matched.fixedCosts.scheduled,{amount:'0',currency:'USD'});
    assert.deepEqual(matched.fixedCosts.monthEndTotal,{amount:combinedMonth,currency:'USD'});
    assert.doesNotMatch(JSON.stringify(reconciled),/IN-1234/);
    assert.deepEqual((await mcpForecast(primary.id)).rows,reconciled.data);
    for (const path of ['/',scopeUrl(primary.id)]) {
      const html=await forecastHtml(path);
      assertForecastRow(html,primary.id,'USD',nativeMonth);
      assert.match(html,/data-cloudflare-recorded-invoice-billed="7.25"/);
      assert.doesNotMatch(html,/IN-1234/);
    }
    const recordedOverview = await fixedOverview();
    const recordedSchedule = recordedOverview.match(fixedSchedule)?.[0] ?? '';
    assert.equal(fee(recordedSchedule,'Scheduled payments'),'USD 0.00');
    assert.equal(fee(recordedSchedule,'Matched billed fees'),'USD 7.25');
    assert.match(recordedSchedule,/data-cloudflare-recorded-invoice-billed="7\.25"/);
    assert.match(recordedOverview,/data-overview-forecast-estimate="193\.750000000000000031"/);
    assert.doesNotMatch(recordedOverview,/data-overview-forecast-combined=|IN-1234/);
    const otherCurrency = (await fixedOverview({...fullMonthScope,currency:'EUR'})).match(fixedSchedule)?.[0] ?? '';
    assert.doesNotMatch(otherCurrency,/7\.25|data-forecast-fixed-currency="USD"/);

    await DB.batch([seedConnection(secondary),...[1,2,3].map(day => seedReceipt(secondary.id,secondPayer,'2026-12-0'+day,
      '2026-12-0'+(day+1)+'T06:00:00.000Z',[['EUR',metric,'2.5',monthStart,false]]))]);
    const ambiguous = await readForecast();
    assert.equal(ambiguous.meta.cloudflareCoverage.state,'ambiguous_scope');
    assert.deepEqual(forecasts(ambiguous),[]);
    for (const path of ['/','/costs']) {
      const html = await forecastHtml(path);
      assert.match(html,/data-cloudflare-forecast-state="ambiguous_scope"/);
      assert.doesNotMatch(html,/data-forecast-provider="cloudflare"/);
      assert.doesNotMatch(html,/data-utc-month-backtest-provider="cloudflare"/);
    }
    const secondaryReport = await readForecast(secondary.id);
    assert.deepEqual(forecasts(secondaryReport).map(({connectionId,forecast}) => [connectionId,forecast]),
      [[secondary.id,{amount:'77.5',currency:'EUR'}]]);
    const selection = await forecastHtml(scopeUrl(secondary.id)+'&cloudflareConnection='+primary.id+'&cloudflareDate=2026-12-03');
    assert.match(selection,/name="cloudflareForecastConnection"/);
    assert.match(selection,new RegExp('name="cloudflareConnection" value="'+primary.id+'"'));
    assert.match(selection,/name="cloudflareDate" value="2026-12-03"/);
    assertForecastRow(selection,secondary.id,'EUR','77.5');

    const mcp = await mcpForecast(primary.id.toUpperCase());
    assert.deepEqual(mcp.cloudflareCoverage,cloudflareCoverage);
    assert.deepEqual(mcp.rows,reconciled.data);

    await DB.prepare(`UPDATE utc_forecast_samples SET cloudflare_subscription_scope=? WHERE connection_id=?`)
      .bind(secondaryScope,primary.id).run();
    assert.equal((await readForecast(primary.id)).meta.cloudflareCoverage.lastMonthBacktests,undefined);
    await DB.prepare(`UPDATE utc_forecast_samples SET cloudflare_subscription_scope=? WHERE connection_id=?`)
      .bind(primaryScope,primary.id).run();

    const changeScope=scope=>DB.prepare(`UPDATE cloudflare_daily_billing_receipts SET subscription_scope=?
      WHERE connection_id=? AND charge_date='2026-12-02'`).bind(scope,primary.id).run();
    const alternate=subscriptionScope('PRIMARY-PLAN-2');
    for (const scope of [null,alternate]) {
      await changeScope(scope);
      const unconfirmed=await readForecast(primary.id);
      assert.deepEqual(forecasts(unconfirmed),[]);
      assert.deepEqual(unconfirmed.meta.cloudflareCoverage.subscriptionScopeUnavailableCurrencies,['EUR','USD']);
      assert.ok(JSON.stringify(unconfirmed).includes(alternate)===false);
      assert.match(await forecastHtml(scopeUrl(primary.id)),/data-cloudflare-subscription-scope-unavailable="EUR,USD"/);
      const unconfirmedMcp=await mcpForecast(primary.id);
      assert.deepEqual(unconfirmedMcp.cloudflareCoverage,unconfirmed.meta.cloudflareCoverage);
      assert.deepEqual(unconfirmedMcp.rows,unconfirmed.data);
    }
    await changeScope(primaryScope);
    assert.deepEqual(forecasts(await readForecast(primary.id)),forecasts(reconciled));

    await DB.prepare(`UPDATE cloudflare_daily_billing_receipts
      SET charges='[]',observed_at='2026-12-04T07:00:00.000Z'
      WHERE connection_id=? AND charge_date='2026-12-03'`).bind(primary.id).run();
    const gapReport = await readForecast(primary.id);
    assert.deepEqual(forecasts(gapReport).map(({observedDays,reason,forecast}) => [observedDays,reason,forecast]),
      [[2,'incomplete_history',null]]);
    const gapMcp = await mcpForecast(primary.id);
    assert.deepEqual(gapMcp.cloudflareCoverage,gapReport.meta.cloudflareCoverage);
    assert.deepEqual(gapMcp.rows,gapReport.data);
    assertForecastRow(await forecastHtml(scopeUrl(primary.id)),primary.id,'USD',null);
    const scopedGap = await forecastHtml(cloudflareScopedPath);
    assert.match(scopedGap,/data-overview-forecast-reason="incomplete_history"/);
    assert.match(scopedGap,/data-overview-forecast-observed-through="2026-12-02"/);
    assert.match(scopedGap,/data-overview-forecast-eligible-through="2026-12-03"/);
    assert.doesNotMatch(scopedGap,/data-overview-forecast-estimate=/);
    assert.deepEqual(forecasts(await readForecast(secondary.id)),forecasts(secondaryReport));
    assert.equal(await DB.prepare('SELECT COUNT(*) AS count FROM utc_forecast_samples').first('count'),1);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
