import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { formatMoney, formatNumber, formatQuantity } from '../../../packages/i18n/src/index.ts';
import { utcCalendarMonth } from '../../../packages/plugin-sdk/src/index.ts';
import { providerCatalog, providerText } from '../../../packages/providers/src/public.ts';
import { accountKey, anthropicAnalyticsCostRef, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { evaluateDailyCostAnomaly } from '../../../packages/pricing/src/anomalies.ts';
import { getCostChangeWindows } from '../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, multiplyDecimal } from '../../../packages/pricing/src/decimal.ts';
import { formatAlertValue, formatAnomalyThresholds } from '../src/lib/alert-values.ts';
import { digestToken, encryptCredentials } from '../../../packages/core/src/security.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const wrangler = join(workspace, 'node_modules/.bin/wrangler');
const built = join(workspace, '.svelte-kit/cloudflare/worker/wrangler.json');
const token = () => randomBytes(32).toString('base64url');
const { parse: parseActionData } = createRequire(import.meta.resolve('@sveltejs/kit/package.json'))('devalue');

async function unusedPort() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address();
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  return port;
}

test('Cloudflare Worker setup, ten locales, Queue collection, REST export and MCP reads', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'finopsdeck-worker-test-'));
  const setupToken = token();
  const administrator = token();
  const encryptionKey = token();
  const configPath = join(directory, 'wrangler.json');
  const env = { ...process.env, WRANGLER_LOG_PATH: join(directory, 'wrangler.log'), WRANGLER_SEND_METRICS: 'false' };
  let worker;
  let fixturePlatform;
  let diagnostics = '';
  try {
    const config = JSON.parse(await readFile(built, 'utf8'));
    config.main = resolve(dirname(built), config.main);
    config.assets.directory = resolve(dirname(built), config.assets.directory);
    for (const database of config.d1_databases) database.migrations_dir = resolve(dirname(built), database.migrations_dir);
    const fixtureBundle = join(directory, 'worker');
    await cp(dirname(config.main),fixtureBundle,{recursive:true});
    const upstreamFixture = join(fixtureBundle, 'upstream-fixture.mjs');
    const openaiFixtureKey = 'synthetic-worker-openai-cost-report-key';
    const upstashFixture = {email:'upstash-fixture@example.com',apiKey:'synthetic-upstash-developer-key'};
    const qstashRegions = [
      {id:'e9000000-0000-4000-8000-000000000011',region:'us-east-1'},
      {id:'e9000000-0000-4000-8000-000000000012',region:'eu-central-1'}
    ];
    const indexResources = [
      {product:'vector',inventory:'/v2/vector/index',id:'e9000000-0000-4000-8000-000000000013',name:'Vector fixture'},
      {product:'search',inventory:'/v2/search',id:'e9000000-0000-4000-8000-000000000014',name:'Search fixture'}
    ];
    const priorQstashDate = new Date(Date.now()-86_400_000).toISOString().slice(0,10);
    await writeFile(upstreamFixture,`
      import worker from ${JSON.stringify('./' + basename(config.main))};
      const originalFetch = globalThis.fetch.bind(globalThis);
      const requests = [];
      const daySeconds = 86400;
      let upstreamRequestCount = 0;
      let catalogReads = 0;
      globalThis.fetch = (input, init) => {
        upstreamRequestCount++;
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin === 'https://openrouter.ai' && url.pathname === '/api/v1/model/synthetic/catalog-model') {
          if (init?.method !== 'GET' || init.redirect !== 'manual' || url.search || new Headers(init.headers).has('authorization')) {
            throw new Error('Unexpected catalog price request');
          }
          return Promise.resolve(Response.json({data:{id:'synthetic/catalog-model',canonical_slug:'synthetic/catalog-model-20261110',
            pricing:{prompt:++catalogReads===1?'0.0000000123456789012345':'0.0000000223456789012345',completion:'0'}}}));
        }
        if (url.origin === 'https://api.upstash.com') {
          if (init?.method !== 'GET' || new Headers(init.headers).get('authorization') !==
              ${JSON.stringify('Basic ' + btoa(upstashFixture.email + ':' + upstashFixture.apiKey))}) {
            return Promise.resolve(new Response(null,{status:403}));
          }
          if (url.pathname === '/v2/redis/databases' && !url.search) {
            return Promise.resolve(Response.json(['one','two'].map(id=>({database_id:id,database_name:'Redis fixture '+id}))));
          }
          if (['/v2/redis/stats/one','/v2/redis/stats/two'].includes(url.pathname) && url.search === '?period=1h') {
            return Promise.resolve(Response.json({daily_net_commands:25,total_monthly_billing:1.25}));
          }
          if (['/v2/redis/database/one','/v2/redis/database/two'].includes(url.pathname) && url.search === '?credentials=hide') {
            return Promise.resolve(Response.json({database_id:url.pathname.split('/').at(-1)}));
          }
          if (url.pathname === '/v2/vector/index/stats' && !url.search) {
            return Promise.resolve(Response.json({record_count:3,request:6,bandwidth:0,storage:2048,billing:7.25,rerank_count:0}));
          }
          if (url.pathname === '/v2/search/stats' && !url.search) {
            return Promise.resolve(Response.json({record_count:0,request:2,bandwidth:0,storage:0,billing:0,rerank_count:0}));
          }
          const indexResources = ${JSON.stringify(indexResources)};
          const listing = indexResources.find(({inventory})=>url.pathname===inventory);
          if (listing && !url.search) {
            return Promise.resolve(Response.json([{id:listing.id,name:listing.name,token:'synthetic-index-secret'}]));
          }
          const indexStats = indexResources.find(({inventory,id})=>url.pathname===inventory+'/'+id+'/stats');
          if (indexStats && url.search === '?period=1h') {
            return Promise.resolve(Response.json({monthly_cost:7.25,storage_usage:2048,current_vector_count:0,daily_rerank_count:0,daily_query_count:2}));
          }
          const indexLimits = indexResources.find(({inventory,id})=>url.pathname===inventory+'/'+id);
          if (indexLimits && !url.search) {
            return Promise.resolve(Response.json({id:indexLimits.id,max_vector_count:500,
              max_daily_queries:indexLimits.product==='search'?-1:20,token:'synthetic-index-secret'}));
          }
          const qstashRegions = ${JSON.stringify(qstashRegions)};
          if (url.pathname === '/v2/qstash/users' && !url.search) {
            return Promise.resolve(Response.json(qstashRegions.map(region=>({...region,token:'synthetic-qstash-secret',max_message_size:1024}))));
          }
          const qstashIndex = qstashRegions.findIndex(({id})=>url.pathname==='/v2/qstash/stats/'+id);
          if (qstashIndex >= 0 && url.search === '?period=1h') {
            return Promise.resolve(Response.json({
              total_monthly_billing:8,dlq_message_count:0,
              daily_billings:[{x:${JSON.stringify(priorQstashDate+' 12:00:00.123 +0000 UTC')},y:qstashIndex===0 ? 1.75 : 0}]
            }));
          }
          throw new Error('Unexpected upstream request in Upstash fixture');
        }
        if (url.origin !== 'https://api.openai.com') return originalFetch(input, init);
        requests.push({path:url.pathname,params:Object.fromEntries(url.searchParams)});
        if (url.pathname !== '/v1/organization/costs' || init?.method !== 'GET' ||
          new Headers(init.headers).get('authorization') !== ${JSON.stringify('Bearer ' + openaiFixtureKey)}) {
          return Promise.resolve(new Response(null,{status:403}));
        }
        const start_time = Number(url.searchParams.get('start_time'));
        const end_time = Number(url.searchParams.get('end_time'));
        const grouping = url.searchParams.get('group_by') ?? url.searchParams.get('group_by[]');
        const result = (value, fields = {}) => ({object:'organization.costs.result',organization_id:'org-synthetic-costs',
          amount:{currency:'usd',value},line_item:null,project_id:null,api_key_id:null,api_source:null,user_id:null,
          model:null,token_type:null,quantity:null,quantity_unit:null,...fields});
        const bucket = (start_time,results) => ({object:'bucket',start_time,end_time:start_time+daySeconds,results});
        const singleDay = grouping === 'project_id'
          ? [result(1.234501,{project_id:'project-integration-fixture'}),result(-0.000001,{project_id:null})] : [result(1.2345)];
        const line = (value,line_item,token_type,quantity,currency = 'usd') => result(value,{
          line_item,model:'gpt-6.2-astra',token_type,quantity,quantity_unit:'tokens',amount:{currency,value}
        });
        const total = (value,currency = 'usd') => result(value,{amount:{currency,value}});
        const inputLineName = 'gpt-6.2-astra, input_tokens';
        const changedLineName = 'Synthetic attribution change';
        const sourceCost = (value,api_source,currency='usd') => result(value,{api_source,amount:{currency,value}});
        const windowCost = (value,completion_window,currency='usd') => result(value,{completion_window,amount:{currency,value}});
        const byDay = grouping === 'line_item' ? [
          [line(900,inputLineName,'input',900)],
          [line('1.250000000000000001',inputLineName,'input',3210),line(0.25,'Previous synthetic output','output',812),
            line(0.25,changedLineName,'input',400),result(0.25),
            line(7,inputLineName,'input',700,'eur'),line(160,inputLineName,'input',1600,'jpy')],
          [line('2.250000000000000003',inputLineName,'input',4123),line(0.125,'Current synthetic cached input','input_cached',234),
            line(0.125,changedLineName,'input_cached',500),result(1),
            line(11,inputLineName,'input',1100,'eur'),line(200,inputLineName,'input',2000,'jpy')]
        ] : grouping === 'api_source' ? [
          [sourceCost(999,'unlabeled')],
          [sourceCost('1.250000000000000001','agents_api'),sourceCost(0.75,'unlabeled'),sourceCost(8,'unlabeled','eur')],
          [sourceCost('2.250000000000000003','agents_api'),sourceCost(1.25,'unlabeled'),
            sourceCost(11,'unlabeled','eur'),sourceCost(200,'unlabeled','jpy')]
        ] : grouping === 'completion_window' ? [
          [windowCost(999,'unlabeled'),windowCost(0,'unlabeled','eur')],
          [windowCost('1.250000000000000001','2h'),windowCost(0.75,'unlabeled'),windowCost(8,null,'eur')],
          [windowCost('2.250000000000000003','2h'),windowCost(1.25,'8h'),
            windowCost(11,'unlabeled','eur'),windowCost(200,'unlabeled','jpy')]
        ] : [
          [total(999),total(0,'eur')],
          [total('2.000000000000000001'),total(8,'eur')],
          [total('3.500000000000000003'),total(11,'eur'),total(200,'jpy')]
        ];
        const data = end_time-start_time === 3*daySeconds
          ? byDay.map((results,index) => bucket(start_time+index*daySeconds,results))
          : [bucket(start_time,singleDay)];
        // Keep the provider's exact numeric JSON tokens without a binary float round trip.
        const body = JSON.stringify({object:'page',data,has_more:false,next_page:null})
          .replace(/"value":"(-?\\d+(?:\\.\\d+)?)"/g,'"value":$1');
        return Promise.resolve(new Response(body,{headers:{'content-type':'application/json'}}));
      };
      export default {
        ...worker,
        async fetch(request,env,ctx) {
          const url = new URL(request.url);
          const awsReconciliation = url.pathname.startsWith('/costs/imports/aws/') && url.pathname.endsWith('/reconcile');
          const awsCostUsage = url.pathname === '/costs/imports/aws/cost-usage' || url.pathname === '/costs/imports/aws/cost-usage/export';
          if (awsReconciliation || awsCostUsage || url.pathname === '/costs/imports/focus/export' ||
            (url.pathname === '/costs/imports/focus' && url.searchParams.has('/prepareExport'))) {
            const before = upstreamRequestCount;
            const upstream = await worker.fetch(request,env,ctx);
            const response = new Response(upstream.body,upstream);
            const header = awsReconciliation ? 'x-fixture-aws-reconciliation-upstream-requests'
              : awsCostUsage ? 'x-fixture-aws-cost-usage-upstream-requests' : 'x-fixture-focus-export-upstream-requests';
            response.headers.set(header,String(upstreamRequestCount-before));
            return response;
          }
          if (!url.pathname.endsWith('/openai-costs')) return worker.fetch(request,env,ctx);
          const before = requests.length;
          const upstream = await worker.fetch(request,env,ctx);
          const response = new Response(upstream.body,upstream);
          response.headers.set('x-fixture-openai-requests',JSON.stringify(requests.slice(before)));
          return response;
        }
      };
    `);
    config.main = upstreamFixture;
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(join(directory, '.dev.vars'), `SETUP_TOKEN="${setupToken}"\nDATA_ENCRYPTION_KEY_V1="${encryptionKey}"\n`, { mode: 0o600 });

    const state = join(directory, 'state');
    const [database] = config.d1_databases;
    assert.equal(database.database_id,'00000000-0000-4000-8000-000000000001');
    const fixtureConfigPath = join(directory,'fixture-bindings.json');
    await writeFile(fixtureConfigPath,JSON.stringify({name:'finopsdeck-worker-fixtures',
      compatibility_date:config.compatibility_date,d1_databases:[database]}));
    // Wrangler dev uses the v3 directory beneath --persist-to. Reuse its local D1 from
    // a single binding proxy throughout the test instead of starting a CLI for each fixture.
    fixturePlatform = await getPlatformProxy({configPath:fixtureConfigPath,remoteBindings:false,persist:{path:join(state,'v3')}});
    const {DB} = fixturePlatform.env;
    const executeSql = (sql) => DB.batch(unstable_splitSqlQuery(sql).map(statement=>DB.prepare(statement)));
    const executeFixtureSql = async (file) => executeSql(await readFile(file,'utf8'));
    const migrations = (await readdir(database.migrations_dir)).filter(name=>name.endsWith('.sql')).sort();
    assert.ok(migrations.length > 0);
    for (const migration of migrations) await executeFixtureSql(join(database.migrations_dir,migration));
    const fxDate = new Date().toISOString().slice(0, 10);
    const observedAt = new Date().toISOString();
    const {periodStart: monthStart, periodEnd: monthEnd} = utcCalendarMonth(observedAt);
    const currentCycle = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
    const previousCycle = new Date(Date.now() - 44 * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
    const dailyChargeDates = [3,2,1].map(days =>
      new Date(Date.now() - days * 86_400_000).toISOString().slice(0,10) + 'T00:00:00.000Z');
    const analyticsDates = Array.from({length:9}, (_,index) =>
      new Date(Date.parse(fxDate) - (8 - index) * 86_400_000).toISOString());
    const analyticsReadings = analyticsDates.slice(0,-1).map((start,index) => ({
      start,end:analyticsDates[index + 1],amount:index === 7 ? 12 : 2
    }));
    const incidentId = 'd0000000-0000-4000-8000-000000000001';
    const anomalyDate = analyticsDates[7].slice(0,10);
    const openingAssessment = evaluateDailyCostAnomaly({
      date:anomalyDate,currency:'USD',minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000,
      samples:analyticsReadings.map(({start,amount}) => ({date:start.slice(0,10),amount:String(amount)}))
    });
    const costConnection = 'd0000000-0000-4000-8000-000000000002';
    const openaiCostConnection = 'e9000000-0000-4000-8000-000000000007';
    const openaiCostEncrypted = await encryptCredentials(encryptionKey,openaiCostConnection,{apiKey:openaiFixtureKey});
    const fxFixture = join(directory, 'fx.sql');
    await writeFile(fxFixture, `INSERT INTO fx_ecb_days (rate_date, rates)
      VALUES ('${fxDate}', '{"EUR":"1","USD":"1.25","JPY":"175"}'),
        ('${analyticsDates[6].slice(0,10)}', '{"EUR":"1","USD":"1.25","JPY":"175"}'),
        ('${anomalyDate}', '{"EUR":"1","USD":"1.25","JPY":"180"}');
      INSERT INTO fx_ecb_refresh (id, next_at) VALUES (1, ${Date.now() + 60 * 60_000});
      INSERT INTO connections (id, provider_id, label, status, created_at, due_at, resource_inventory_at)
      VALUES ('d1-fixture', 'cloudflare', 'D1 inventory fixture', 'connected', '${fxDate}', ${Date.now() + 60 * 60_000}, '${fxDate}');
      INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
      VALUES ('paused-fixture', 'cloudflare', 'Paused connection fixture', 'paused', '${fxDate}', ${Date.now() + 60 * 60_000});
      INSERT INTO connections (id, provider_id, label, status, created_at, due_at)
      VALUES ('redis-fixture', 'upstash', 'Redis billing fixture', 'paused', '${fxDate}', ${Date.now() + 60 * 60_000}),
        ('${costConnection}', 'anthropic', 'Cost analytics fixture', 'paused', '${fxDate}', ${Date.now() + 60 * 60_000}),
        ('turso-fixture', 'turso', 'Turso row allowance fixture', 'connected', '${fxDate}', ${Date.now() + 60 * 60_000}),
        ('neon-fixture', 'neon', 'Neon Free fixture', 'paused', '${fxDate}', ${Date.now() + 60 * 60_000});
      INSERT INTO quota_windows (connection_id,scope,scope_id,metric_key,kind,unit,window_type,window_cadence,origin,window_id,
        used,quota_limit,limit_kind,window_start,window_end,reset_at,timezone,observed_at,quality,coverage,source_ref)
      VALUES ('turso-fixture','account','account','turso.organization_rows_read','included','rows','calendar','month','provider',
        'start:${monthStart}','100','100','finite','${monthStart}','${monthEnd}','${monthEnd}','UTC','${observedAt}',
        'actual','complete','turso.organization.subscription-limits');
      INSERT INTO allowance_forecast_samples
        (connection_id,metric_id,sample_day,observed_at,scope_id,plan_signature,generation,window_start,sequence_start,used)
      VALUES ('turso-fixture','turso.organization_rows_read','${fxDate}','${observedAt}','account','["fixture-org","fixture-plan","0","100"]',
        0,'${monthStart}','${observedAt}','100');
      INSERT INTO connection_capabilities (connection_id,checked_at,report)
      VALUES ('neon-fixture','${observedAt}','{"historicalUsage":"plan_required"}');
      WITH RECURSIVE indexes(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM indexes WHERE i < 51)
      INSERT INTO collection_resources (connection_id, resource_id, name, seen_at)
      SELECT 'd1-fixture', printf('d1/a0000000-0000-0000-0000-%012d', i), printf('database-%03d', i), '${fxDate}' FROM indexes;
      INSERT INTO metric_current (connection_id, resource_id, metric_id, kind, value, unit, source, quality, coverage, completeness, observed_at)
      VALUES ('d1-fixture', 'd1/a0000000-0000-0000-0000-000000000001', 'cloudflare.d1_storage', 'gauge', '1048576',
        'bytes', 'fixture', 'actual', 'resource', 'complete', '${fxDate}'),
        ('d1-fixture', 'account', 'cloudflare.workers_analytics_cpu_ms', 'period_total', '2048',
        'ms', 'fixture', 'estimated', 'account', 'unknown', '${fxDate}');
      INSERT INTO metric_current (connection_id, resource_id, metric_id, kind, value, unit, currency, source, quality, coverage,
        completeness, observed_at, period_start)
      VALUES ('d1-fixture','account/billing-period/${previousCycle}','cloudflare.r2_billed_usage_cost','cost','17','money','USD',
        'api','actual','account','unknown','${observedAt}','${previousCycle}'),
        ('d1-fixture','account/billing-period/${currentCycle}','cloudflare.r2_billed_usage_cost','cost','8.25','money','USD',
        'api','actual','account','unknown','${observedAt}','${currentCycle}');
      INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
        billing_currency,billing_period_start,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('d1-fixture','old-r2','cloudflare/1','provider_api','fixture','known-account','USD','${previousCycle}', '17',
        'cloudflare.r2_billed_usage_cost','billing_cycle','account','unknown','${observedAt}'),
        ('d1-fixture','current-r2','cloudflare/1','provider_api','fixture','known-account','USD','${currentCycle}', '8.25',
        'cloudflare.r2_billed_usage_cost','billing_cycle','account','unknown','${observedAt}'),
        ('d1-fixture','current-workers','cloudflare/1','provider_api','fixture','known-account','USD','${currentCycle}', '3.50',
        'cloudflare.workers_billed_usage_cost','billing_cycle','account','unknown','${observedAt}');
      INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
        billing_period_start,billing_period_end,reported_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES ('redis-fixture','calendar-redis','upstash/2','provider_api','fixture',NULL,'USD','${monthStart}','${monthEnd}', '12.34',
        'redis/example','upstash.monthly_cost','month_to_date','resource','complete','${observedAt}'),
        ('d1-fixture','calendar-overlap','cloudflare/1','provider_api','fixture','known-account','USD','${monthStart}','${monthEnd}', '99',
        NULL,'cloudflare.daily_billed_usage_cost','month_to_date','account','complete','${observedAt}');
      INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
        billing_period_start,billing_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('d1-fixture','calendar-billed','cloudflare/1','provider_api','fixture','known-account','USD','${monthStart}','${monthEnd}', '5.665',
        'cloudflare.daily_billed_usage_cost','month_to_date','account','complete','${observedAt}');
      INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
        charge_period_start,charge_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('d1-fixture','daily-first','cloudflare/1','provider_api','fixture','known-account','USD','${dailyChargeDates[0]}','${dailyChargeDates[1]}',
        '0','cloudflare.daily_r2_billed_usage_cost','daily','account','unknown','${observedAt}'),
        ('d1-fixture','daily-second','cloudflare/1','provider_api','fixture','known-account','USD','${dailyChargeDates[1]}','${dailyChargeDates[2]}',
        '0','cloudflare.daily_r2_billed_usage_cost','daily','account','unknown','${observedAt}');
      INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,billing_currency,
        charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ${analyticsReadings.map(({start,end,amount}) => `('${costConnection}','${start}','${end}','anthropic/1','provider_api',
        '${anthropicAnalyticsCostRef}','USD','${start}','${end}','${amount}','anthropic.daily_cost','daily','account','complete','${observedAt}')`).join(',')};
      INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day)
      VALUES ('${incidentId}','${costConnection}','anthropic.daily_cost','USD','${anomalyDate}','${observedAt}',
        '${JSON.stringify(openingAssessment)}','2','${anomalyDate}');`);
    await executeFixtureSql(fxFixture);
    const port = await unusedPort();
    worker = spawn(wrangler, ['dev', '--local', '--test-scheduled', '--ip', '127.0.0.1', '--port', String(port), '--config', configPath, '--persist-to', state],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = (chunk) => { diagnostics = (diagnostics + chunk).slice(-5000); };
    worker.stdout.on('data', capture);
    worker.stderr.on('data', capture);
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const health = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) })
        .then(response => response.ok ? response.json() : null).catch(() => null);
      if (health) {
        assert.deepEqual(health, { ok: true });
        ready = true;
        break;
      }
      await delay(250);
    }
    assert.ok(ready, 'Worker did not become ready');

    const requests = {
      en: 'en-GB', ja: 'ja-JP', 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-HK', es: 'es-MX', it: 'it-IT',
      fr: 'fr-CA', de: 'de-AT', ko: 'ko-KR', pt: 'pt-BR'
    };
    for (const [locale, language] of Object.entries(requests)) {
      const response = await fetch(base + '/setup', { headers: { 'accept-language': language } });
      assert.equal(response.status, 200);
      assert.ok((await response.text()).includes(`<html lang="${locale}" data-theme="system">`));
    }
    assert.equal((await fetch(base + '/api/v1/balances')).status, 401);
    assert.equal((await fetch(base + '/api/v1/health')).status, 401);
    assert.equal((await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);

    const cookies = new Map();
    async function request(path, { data, body, headers = {}, authenticated = true } = {}) {
      const method = data || body ? 'POST' : 'GET';
      const response = await fetch(base + path, {
        method,
        redirect: 'manual',
        headers: {
          ...(authenticated && cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
          ...(method === 'POST' ? { origin: base } : {}),
          ...(data ? { accept: 'text/html' } : {}),
          ...headers
        },
        body: data ? new URLSearchParams(data) : body
      });
      if (authenticated) for (const entry of response.headers.getSetCookie()) {
        const pair = entry.split(';', 1)[0];
        const separator = pair.indexOf('=');
        cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
      }
      return response;
    }

    const theme = await request('/theme', { data: { theme: 'dark', returnTo: '/setup' } });
    assert.equal(theme.status, 303);
    assert.equal(theme.headers.get('location'), '/setup');
    const setupResponse = await request('/setup');
    assert.equal(setupResponse.headers.get('referrer-policy'), 'same-origin');
    const setupPage = await setupResponse.text();
    assert.match(setupPage, /data-theme="dark"/);
    assert.match(setupPage, /href="[^"]*\/brand\/favicon\.svg\?v=3"/);
    assert.match(setupPage, /src="\/brand\/logo-horizontal-reverse\.svg\?v=3"/);
    const refusedTheme = await request('/theme', {
      data: { theme: 'light', returnTo: '/setup' }, headers: { origin: 'https://example.test' }
    });
    assert.equal(refusedTheme.status, 403);
    for (const name of ['favicon', 'logo-mark', 'logo-reverse', 'logo-mono', 'logo-horizontal', 'logo-horizontal-reverse']) {
      const asset = await request('/brand/' + name + '.svg?v=3', { authenticated: false });
      assert.equal(asset.status, 200, name);
      assert.match(asset.headers.get('content-type'), /image\/svg/);
      assert.deepEqual(
        Buffer.from(await asset.arrayBuffer()),
        await readFile(new URL('../static/brand/' + name + '.svg', import.meta.url)),
        name
      );
    }

    const setup = await request('/setup', {
      data: { setupToken, password: administrator, locale: 'ja', timeZone: 'Asia/Tokyo', displayCurrency: 'JPY' }
    });
    assert.equal(setup.status, 303);
    assert.ok(cookies.get('finopsdeck_session'));
    const owner = await DB.prepare(`SELECT id,role,status,locale,time_zone AS timeZone,display_currency AS displayCurrency
      FROM workspace_members WHERE bootstrap_admin_id=1`).first();
    assert.deepEqual(owner,{id:'bootstrap-owner',role:'owner',status:'active',locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'JPY'});
    const [viewerToken,adminToken] = [token(),token()];
    const [viewerHash,adminHash] = await Promise.all([digestToken(viewerToken),digestToken(adminToken)]);
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members (id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('fixture-viewer','viewer','active','es','UTC','EUR',?),('fixture-admin','admin','active','en','UTC','USD',?)`)
        .bind(observedAt,observedAt),
      DB.prepare(`INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at)
        VALUES (?1,'fixture-viewer',?3),(?2,'fixture-admin',?3)`).bind(viewerHash,adminHash,Date.now()+60*60_000)
    ]);
    const asMember = (session,path,data,headers={}) => request(path,{
      authenticated:false,data,headers:{cookie:'finopsdeck_session='+session,...headers}
    });
    const viewerCosts=await asMember(viewerToken,'/costs');
    assert.equal(viewerCosts.status,200);
    assert.match(await viewerCosts.text(),/<html lang="es"(?:\s|>)/);
    assert.equal((await asMember(viewerToken,'/api/v1/health')).status,200);
    assert.equal((await asMember(viewerToken,'/costs/imports/aws/example/export')).status,403);
    assert.equal((await asMember(viewerToken,'/costs/imports/aws/cost-usage')).status,200);
    assert.equal((await asMember(viewerToken,'/costs/imports/aws/cost-usage/export')).status,403);
    assert.equal((await asMember(viewerToken,'/costs/imports/aws/cost-usage?/compareMonths',{batch:'anything'})).status,403);
    assert.equal((await asMember(adminToken,'/costs/imports/aws/cost-usage?/compareMonths',{batch:'anything'})).status,400);
    assert.equal((await asMember(viewerToken,'/projects?/create',{name:'Restricted team fixture'})).status,403);
    assert.equal((await asMember(adminToken,'/projects?/create',{name:'Restricted team fixture'})).status,200);
    assert.equal((await asMember(adminToken,'/settings?/createToken',{label:'Forbidden token',days:'30'})).status,403);
    const viewerSettings=await asMember(viewerToken,'/settings',undefined,{
      cookie:'finopsdeck_session='+viewerToken+'; finopsdeck_theme=dark'
    });
    assert.equal(viewerSettings.status,200);
    const viewerSettingsHtml=await viewerSettings.text();
    assert.match(viewerSettingsHtml,/<html lang="es" data-theme="system">/);
    assert.match(viewerSettingsHtml,/action="\?\/save"/);
    assert.match(viewerSettingsHtml,/href="\/settings\/passkeys"/);
    assert.doesNotMatch(viewerSettingsHtml,/action="\?\/createToken"|href="\/settings\/(fx|diagnostics|mcp)"/);
    const adminSettings=await asMember(adminToken,'/settings');
    assert.equal(adminSettings.status,200);
    assert.match(await adminSettings.text(),/href="\/settings\/fx"/);
    const preferences={locale:'ko',timeZone:'Europe/Paris',displayCurrency:'CAD',memberId:'bootstrap-owner'};
    assert.equal((await asMember(viewerToken,'/settings?/save',{...preferences,displayCurrency:'---'})).status,400);
    assert.equal((await asMember(viewerToken,'/settings?/save',preferences,{origin:'https://other.example'})).status,403);
    assert.equal((await asMember(viewerToken,'/settings?/save',preferences)).status,200);
    assert.equal((await asMember(viewerToken,'/theme',{theme:'light',returnTo:'/settings'},{origin:'https://other.example'})).status,403);
    assert.equal((await asMember(viewerToken,'/theme',{theme:'light',returnTo:'/settings'})).status,303);
    const [ownerSettings,memberPreferences]=await Promise.all([
      DB.prepare(`SELECT locale, time_zone AS timeZone, display_currency AS displayCurrency, theme
        FROM workspace_members WHERE id='bootstrap-owner'`).first(),
      DB.prepare(`SELECT locale, time_zone AS timeZone, display_currency AS displayCurrency, theme
        FROM workspace_members WHERE id='fixture-viewer'`).first()
    ]);
    assert.deepEqual(ownerSettings,{locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'JPY',theme:null});
    assert.deepEqual(memberPreferences,{locale:'ko',timeZone:'Europe/Paris',displayCurrency:'CAD',theme:'light'});
    assert.equal((await request('/settings?/save',{data:{locale:'ja',timeZone:'Asia/Tokyo',displayCurrency:'JPY'}})).status,200);
    assert.match(await (await request('/settings')).text(),/<html lang="ja" data-theme="dark">/);
    const separateSession=token();
    await DB.prepare(`INSERT INTO workspace_member_sessions (token_hash,member_id,expires_at)
      VALUES (?,'fixture-viewer',?)`).bind(await digestToken(separateSession),Date.now()+60*60_000).run();
    const savedSettings=await asMember(separateSession,'/settings');
    assert.equal(savedSettings.status,200);
    assert.match(await savedSettings.text(),/<html lang="ko" data-theme="light">/);
    await DB.prepare("UPDATE workspace_members SET status='suspended' WHERE id='fixture-viewer'").run();
    assert.equal((await asMember(separateSession,'/settings?/save',{...preferences,locale:'pt'})).status,303);
    assert.equal((await DB.prepare("SELECT locale FROM workspace_members WHERE id='fixture-viewer'").first('locale')),'ko');
    await DB.prepare("UPDATE workspace_members SET status='active' WHERE id='fixture-viewer'").run();
    assert.equal((await asMember(adminToken,'/oauth/callback/github/install')).status,403);
    assert.equal((await asMember(viewerToken,'/costs/what-if',{currency:'USD'}, {origin:'https://other.example'})).status,403);
    assert.equal((await asMember(viewerToken,'/costs/what-if',{currency:'USD'})).status,400);
    assert.equal((await asMember(viewerToken,'/logout',{})).status,303);
    assert.equal((await asMember(viewerToken,'/costs')).status,303);
    await DB.batch([DB.prepare("DELETE FROM workspace_members WHERE id IN ('fixture-viewer','fixture-admin')"),
      DB.prepare("DELETE FROM projects WHERE name='Restricted team fixture'")]);
    const dashboard = await (await request('/', { headers: { 'accept-language': 'de' } })).text();
    assert.match(dashboard, /<html lang="ja"(?:\s|>)/);
    assert.match(dashboard, /src="\/brand\/logo-horizontal-reverse\.svg\?v=3"/);
    assert.match(dashboard, /src="\/brand\/logo-reverse\.svg\?v=3"/);
    assert.ok(dashboard.includes('data-billing-cycle-start="' + currentCycle + '"'));
    const calendar = dashboard.match(/<article[^>]+data-calendar-month-costs[^>]*>([\s\S]*?)<\/article>/)?.[1];
    assert.ok(calendar);
    const currentAnalytics = analyticsReadings.filter(({start}) => start >= monthStart).reduce((sum,{amount}) => sum + amount,0);
    assert.equal(calendar.match(/class="headline-value"[^>]*>([^<]+)<\/p>/)?.[1],formatAlertValue('ja',`${18 + currentAnalytics}.005`,'USD','money'));
    assert.match(calendar,/data-calendar-cost-coverage/);
    assert.match(calendar,/data-calendar-cost-component="billed"/);
    const firstProviderPage = await (await request('/api/v1/providers?limit=100')).json();
    assert.equal(firstProviderPage.data.length, 100);
    assert.equal(firstProviderPage.meta.nextCursor, '100');
    const secondProviderPage = await (await request('/api/v1/providers?limit=100&cursor=' + firstProviderPage.meta.nextCursor)).json();
    assert.ok(secondProviderPage.data.length > 0);
    const allProviders = [...firstProviderPage.data,...secondProviderPage.data].filter(provider => !provider.synthetic);
    assert.ok(allProviders.length >= 100);
    assert.equal(new Set(allProviders.map(provider => provider.id)).size,allProviders.length);
    const providersHtml = await (await request('/providers')).text();
    const catalogOrder = [...providersHtml.matchAll(/href="\/connections\/new\/([a-z0-9_]+)"/g)].map(match => match[1]);
    const appOrder = new Intl.Collator('ja',{numeric:true,sensitivity:'base'});
    const compareNames = (a,b) => appOrder.compare(providerText('ja',a,'name'),providerText('ja',b,'name')) || a.localeCompare(b,'en');
    const expectedOrder = [...allProviders.map(({id})=>id).sort(compareNames),'fixture'];
    assert.deepEqual(catalogOrder,expectedOrder);
    const connectionsHtml = await (await request('/connections')).text();
    const picker = connectionsHtml.match(/<select name="provider"[^>]*>(.*?)<\/select>/s)?.[1];
    assert.ok(picker,'Add connection provider menu');
    assert.deepEqual([...picker.matchAll(/<option value="([a-z0-9_]+)"/g)].map(match=>match[1]),expectedOrder);
    for (let offset=0;offset<allProviders.length;offset+=6) {
      await Promise.all(allProviders.slice(offset,offset+6).map(async ({id,fields,connections:methods}) => {
        const response = await request('/connections/new/'+id);
        assert.equal(response.status,200,id);
        const form = await response.text();
        const expected = providerText('ja',id,'name').replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
        const labels = [...form.matchAll(/<input name="label"[^>]*value="([^"]+)"[^>]*autocomplete="off"/g)];
        assert.ok(labels.length,id + ' default connection name');
        assert.ok(labels.every(match=>match[1]===expected),id);
        assert.match(form,/id="credential-steps"/,id);
        assert.equal([...form.matchAll(/data-provider-capability=/g)].length,8,id);
        assert.match(form,/id="permissions-heading"/,id);
        const defaultFields = ['github','vercel'].includes(id) ? methods.find(method => method.id === 'api_token').fields : fields;
        for (const field of defaultFields) assert.ok(form.includes('name="' + field.id + '"'),id+' '+field.id);
        assert.equal((await request('/dashboards/'+id)).status,200,id);
      }));
    }

    const oldCloudflareLink = await request('/connections?provider=cloudflare#add-connection');
    assert.equal(oldCloudflareLink.status, 303);
    assert.equal(oldCloudflareLink.headers.get('location'), '/connections/new/cloudflare');
    const cloudflareWizard = await request('/connections/new/cloudflare');
    assert.equal(cloudflareWizard.status, 200);
    assert.equal(cloudflareWizard.headers.get('referrer-policy'), 'same-origin');
    const cloudflareForm = await cloudflareWizard.text();
    assert.match(cloudflareForm, /name="accountId"/);
    assert.match(cloudflareForm, /name="apiKey"/);
    assert.doesNotMatch(cloudflareForm, /name="databaseId"/);
    assert.match(cloudflareForm, /id="credential-steps"/);
    assert.match(cloudflareForm, /Manage Account → API Tokens/);
    assert.match(cloudflareForm,/data-provider-capability="billing" data-capability-state="supported" data-verification-level="beta"/);
    assert.match(cloudflareForm,/data-provider-capability="quotas" data-capability-state="supported" data-verification-level="experimental"/);
    assert.match(cloudflareForm,/data-provider-access="billing usage historicalUsage">(?:(?!<\/li>)[\s\S])*?Pay-as-you-go(?:(?!<\/li>)[\s\S])*?Billing Read/);
    assert.match(cloudflareForm,/data-existing-connection="d1-fixture"/);
    assert.match(cloudflareForm,/data-existing-connection="paused-fixture"/);
    assert.doesNotMatch(cloudflareForm,/Redis billing fixture|Scope verification fixture|Cost analytics fixture/);
    const cloudflareAnonymous = await request('/connections/new/cloudflare',{authenticated:false});
    assert.equal(cloudflareAnonymous.status,303);
    assert.doesNotMatch(await cloudflareAnonymous.text(),/D1 inventory fixture/);
    const vercelForm = await (await request('/connections/new/vercel')).text();
    assert.match(vercelForm,/America\/Los_Angeles/);
    assert.match(vercelForm,/data-provider-capability="nativeFocus" data-capability-state="supported" data-verification-level="experimental"/);
    assert.match(vercelForm,/data-provider-access="billing usage resources historicalUsage nativeFocus"/);
    assert.match(vercelForm,/name="organizationId"[^>]+required/);
    assert.match(vercelForm,/href="\?scope=team"/);
    assert.doesNotMatch(vercelForm,/name="teamId"/);
    const teamWizard = await request('/connections/new/vercel?scope=team');
    assert.equal(teamWizard.status,200);
    const teamForm = await teamWizard.text();
    assert.match(teamForm,/name="teamId"[^>]+required/);
    assert.match(teamForm,/name="vercelScope" value="team"/);
    assert.match(teamForm,/data-provider-capability="billing" data-capability-state="supported" data-verification-level="experimental"/);
    assert.doesNotMatch(teamForm,/name="organizationId"/);
    const rejectedTeam = await request('/connections/new/vercel?/connect&scope=team',{data:{
      label:'Vercel',vercelScope:'team',teamId:'team_example?orgId=org_example',apiKey:'invalid-fixture-token'
    }});
    assert.equal(rejectedTeam.status,400);
    assert.match(await rejectedTeam.text(),/name="teamId"/);
    const anthropicSetup = await (await request('/connections/new/anthropic')).text();
    assert.match(anthropicSetup,/data-provider-capability="billing" data-capability-state="supported" data-verification-level="experimental"/);
    assert.match(anthropicSetup,/data-provider-access="billing usage historicalUsage"[\s\S]*?Claude Console[\s\S]*?Claude Enterprise/);
    const syntheticSetup = await (await request('/connections/new/fixture')).text();
    assert.doesNotMatch(syntheticSetup,/data-provider-capability=|data-existing-connection=/);
    const ociWizard = await request('/connections/new/oci');
    assert.equal(ociWizard.status,200);
    const ociForm = await ociWizard.text();
    assert.match(ociForm,/name="tenancyOcid"/);
    assert.match(ociForm,/name="userOcid"/);
    assert.match(ociForm,/enctype="multipart\/form-data"/);
    assert.match(ociForm,/<input type="file" name="privateKey"/);
    assert.match(ociForm,/read usage-report in tenancy/);
    const rejectedKey = new FormData();
    for (const [field,value] of Object.entries({label:'Invalid OCI fixture',tenancyOcid:'ocid1.tenancy.oc1..test',
      userOcid:'ocid1.user.oc1..test',fingerprint:'aa:'.repeat(15) + 'aa',region:'ap-tokyo-1'})) rejectedKey.set(field,value);
    rejectedKey.set('privateKey',new File(['test material'], 'fixture.pem'));
    const rejectedOci = await request('/connections/new/oci?/connect',{body:rejectedKey,headers:{accept:'text/html'}});
    assert.equal(rejectedOci.status,400);
    assert.doesNotMatch(await rejectedOci.text(),/test material/);
    const organizationBillingProviders = [
      ['aiven', 'Aiven', ['organizationId', 'apiKey'], /organization:billing:read/],
      ['clickhouse_cloud', 'ClickHouse Cloud', ['organizationId', 'keyId', 'apiKey'], /control-plane:organization:view-billing/],
      ['datadog', 'Datadog', ['site', 'billingCurrency', 'apiKey'], /billing_read and usage_read/],
      ['elastic_cloud', 'Elastic Cloud', ['organizationId', 'apiKey'], /Billing admin/],
      ['mongodb_atlas', 'MongoDB Atlas', ['organizationId', 'clientId', 'clientSecret'], /Organization Billing Viewer/],
      ['posthog', 'PostHog', ['organizationUuid', 'region', 'apiKey'], /organization-billing-api/]
    ];
    for (const [id, name, fields, guide] of organizationBillingProviders) {
      const wizard = await request('/connections/new/' + id);
      assert.equal(wizard.status, 200, name);
      const form = await wizard.text();
      for (const field of fields) assert.ok(form.includes('name="' + field + '"'), name + ' ' + field);
      assert.match(form, guide, name);
      assert.doesNotMatch(form, /name="(?:databaseId|projectId|clusterId)"/, name);
      const providerDashboard = await request('/dashboards/' + id);
      assert.equal(providerDashboard.status, 200, name);
      assert.ok((await providerDashboard.text()).includes(name), name);
    }
    const invalidAtlas = await request('/connections/new/mongodb_atlas?/connect', {
      data: { label: 'Invalid Atlas fixture', organizationId: 'invalid', clientId: 'fixture', clientSecret: 'synthetic-atlas-secret' }
    });
    assert.equal(invalidAtlas.status, 400);
    assert.doesNotMatch(await invalidAtlas.text(), /synthetic-atlas-secret/);
    const invalidDatadog = await request('/connections/new/datadog?/connect', {
      data: { label: 'Invalid site fixture', site: 'example.test', billingCurrency: 'USD', apiKey: 'synthetic-datadog-token' }
    });
    assert.equal(invalidDatadog.status, 400);
    assert.doesNotMatch(await invalidDatadog.text(), /synthetic-datadog-token/);
    const digitalOceanForm = await (await request('/connections/new/digitalocean')).text();
    assert.match(digitalOceanForm, /action="\?\/oauth"[\s\S]*action="\?\/connect"/);
    const birdForm = await (await request('/connections/new/bird')).text();
    assert.match(birdForm, /action="\/oauth\/connect\/bird"[\s\S]*org:billing:read[\s\S]*action="\?\/connect"/);
    assert.match(birdForm,/id="permissions-heading"[\s\S]*?id="credential-permissions-heading"[\s\S]*?org:billing:read[\s\S]*?id="connect-provider-heading"/);
    assert.doesNotMatch(birdForm, /name="(?:accessToken|refreshToken)"/);
    const searchApiSetup = await (await request('/connections/new/searchapi')).text();
    assert.match(searchApiSetup,/id="permissions-heading"[\s\S]*?検索分析にはScale以上のプランが必要です/);
    assert.doesNotMatch(searchApiSetup,/Account API key\. The Search Analytics API requires the Scale plan or above\./);
    const invalidBird = await request('/oauth/connect/bird', {data: {label: 'x'.repeat(81)}});
    assert.equal(invalidBird.headers.get('location'), '/connections/new/bird?oauth=failed');
    const badBirdCallback = await request('/oauth/callback/bird?error=access_denied');
    assert.equal(badBirdCallback.headers.get('location'), '/connections/new/bird?oauth=failed');
    const gitHubForm = await (await request('/connections/new/github')).text();
    assert.match(gitHubForm, /action="\/oauth\/connect\/github"[\s\S]*name="organization"[\s\S]*action="\?\/connect"/);
    const browserProviders = await (await request('/providers?auth=browser')).text();
    assert.match(browserProviders, /href="\/connections\/new\/bird"/);
    assert.match(browserProviders, /href="\/connections\/new\/github"/);
    assert.match(browserProviders, /href="\/connections\/new\/digitalocean"/);
    assert.doesNotMatch(browserProviders, /href="\/connections\/new\/cloudflare"/);
    assert.equal((await request('/connections/new/unknown-provider')).status, 404);
    const cloudflareCredentials = { providerId: 'cloudflare', label: 'D1 form test', accountId: 'a'.repeat(32) };
    const connectPath = '/connections/new/cloudflare?/connect';
    const missingToken = await request(connectPath, { data: cloudflareCredentials });
    assert.equal(missingToken.status, 400);
    for (const origin of ['null', 'https://example.test']) {
      const forbidden = await request(connectPath, { data: cloudflareCredentials, headers: { origin } });
      assert.equal(forbidden.status, 403);
    }
    const inventory = await request('/connections/d1-fixture');
    const openaiCostFixture = join(directory,'openai-costs.sql');
    await writeFile(openaiCostFixture,`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('${openaiCostConnection}','openai','OpenAI costs integration fixture','connected','${fxDate}',${Date.now()+60*60_000});
      INSERT INTO credentials (connection_id,encrypted) VALUES ('${openaiCostConnection}','${openaiCostEncrypted}');`);
    await executeFixtureSql(openaiCostFixture);
    const openaiCostsPath = '/connections/' + openaiCostConnection + '/openai-costs';
    const upstreamOpenAiRequests = response => JSON.parse(response.headers.get('x-fixture-openai-requests'));
    const expectedOpenAiRequests = (from,to,grouping) => {
      const start = Date.parse(from)/1000;
      const end = Date.parse(to)/1000 + 86_400;
      const path = '/v1/organization/costs';
      const params = {start_time:String(start),end_time:String(end),bucket_width:'1d',limit:String((end-start)/86_400)};
      return [{path,params},{path,params:{...params,group_by:grouping}}];
    };
    assert.equal((await request(openaiCostsPath,{authenticated:false})).status,303);
    const openaiCostScreen = await request(openaiCostsPath);
    assert.equal(openaiCostScreen.status,200);
    assert.deepEqual(upstreamOpenAiRequests(openaiCostScreen),[]);
    const openaiCostScreenHtml = await openaiCostScreen.text();
    assert.match(openaiCostScreenHtml,/id="openai-cost-breakdown"/);
    assert.match(openaiCostScreenHtml,/<option value="api_source"/);
    assert.doesNotMatch(openaiCostScreenHtml,/project-integration-fixture/);
    assert.equal((await request('/connections/d1-fixture/openai-costs')).status,404);
    assert.match(await (await request('/connections/'+openaiCostConnection)).text(),
      new RegExp('href="'+openaiCostsPath+'"'));
    assert.match(await (await request('/dashboards/openai?connection='+openaiCostConnection)).text(),
      new RegExp('href="'+openaiCostsPath+'"'));
    const openaiCostDay = analyticsDates[7].slice(0,10);
    const openaiReadParams = {from:openaiCostDay,to:openaiCostDay,grouping:'project_id'};
    const openaiAction = openaiCostsPath+'?/read';
    const actionHeaders = {accept:'application/json','x-sveltekit-action':'true'};
    const anonymousSave = await request(openaiAction,{
      authenticated:false,data:{...openaiReadParams,saveArchive:'yes'}
    });
    assert.equal(anonymousSave.status,303);
    assert.deepEqual(upstreamOpenAiRequests(anonymousSave),[]);
    const crossOriginOpenAi = await request(openaiAction,{
      data:{...openaiReadParams,saveArchive:'yes'},headers:{origin:'https://other.example'}
    });
    assert.equal(crossOriginOpenAi.status,403);
    assert.deepEqual(upstreamOpenAiRequests(crossOriginOpenAi),[]);
    const invalidComparison = await request(openaiAction,{data:{...openaiReadParams,comparisonDays:'2'}});
    assert.equal(invalidComparison.status,400);
    assert.deepEqual(upstreamOpenAiRequests(invalidComparison),[]);
    const invalidDate = await request(openaiAction,{
      data:{...openaiReadParams,to:fxDate,comparisonDays:'7'},headers:actionHeaders
    });
    const invalidDateAction = await invalidDate.json();
    assert.equal(invalidDateAction.type,'failure');
    assert.equal(invalidDateAction.status,400);
    assert.equal(parseActionData(invalidDateAction.data).input.comparisonDays,7);
    assert.deepEqual(upstreamOpenAiRequests(invalidDate),[]);
    const openaiRead = await request(openaiAction,{data:openaiReadParams});
    assert.equal(openaiRead.status,200);
    assert.deepEqual(upstreamOpenAiRequests(openaiRead),expectedOpenAiRequests(openaiCostDay,openaiCostDay,'project_id'));
    assert.match(openaiRead.headers.get('cache-control'),/no-store/);
    const openaiReport = await openaiRead.text();
    assert.match(openaiReport,/data-openai-cost-report/);
    assert.match(openaiReport,/data-openai-cost-state="matched"/);
    assert.match(openaiReport,/project-integration-fixture/);
    assert.ok(openaiReport.includes(formatAlertValue('ja','1.2345','USD','money')));
    assert.ok(!openaiReport.includes(openaiFixtureKey) && !openaiReport.includes(openaiCostEncrypted));
    assert.equal((await request(openaiAction,{data:openaiReadParams})).status,429);
    const comparisonInput = {from:analyticsDates[5].slice(0,10),to:openaiCostDay,grouping:'line_item',comparisonDays:'1'};
    const previousDay = analyticsDates[6].slice(0,10);
    const readOpenAiComparison = async headers => {
      // Each independent POST starts after the manual report quota permits another read.
      await DB.prepare('UPDATE login_attempts SET window_start = window_start - 60 WHERE key = ?')
        .bind('admin:openai-cost-breakdown').run();
      const response = await request(openaiAction,{data:comparisonInput,headers});
      assert.equal(response.status,200);
      assert.deepEqual(upstreamOpenAiRequests(response),expectedOpenAiRequests(comparisonInput.from,openaiCostDay,'line_item'));
      assert.match(response.headers.get('cache-control'),/no-store/);
      return response;
    };
    const comparisonRead = await readOpenAiComparison(actionHeaders);
    const comparisonAction = await comparisonRead.json();
    assert.equal(comparisonAction.type,'success');
    const {report,comparison,savedReconciliation} = parseActionData(comparisonAction.data);
    assert.ok(comparison,'The authenticated action should include a comparison alongside the daily report');
    assert.equal(comparison.state,'ready');
    assert.equal(comparison.days,1);
    assert.deepEqual(comparison.previous,{from:previousDay,to:previousDay});
    assert.deepEqual(comparison.current,{from:openaiCostDay,to:openaiCostDay});
    const usd = comparison.series.find(row=>row.currency === 'USD');
    assert.deepEqual([usd.previous,usd.current,usd.delta,usd.detailState,usd.matched],
      ['2.000000000000000001','3.500000000000000003','1.500000000000000002','matched',1]);
    assert.deepEqual(usd.groups.map(({name,previous,current,delta})=>[name,previous,current,delta]),[
      ['gpt-6.2-astra, input_tokens','1.250000000000000001','2.250000000000000003','1.000000000000000002']
    ]);
    const {quantityDrivers,delta:inputDelta} = usd.groups[0];
    assert.ok(quantityDrivers);
    const {unit,previousQuantity,currentQuantity,previousAverage,currentAverage,
      quantityEffect,averageCostEffect,residual} = quantityDrivers;
    assert.deepEqual([unit,previousQuantity,currentQuantity],['tokens','3210','4123']);
    for (const amount of [previousAverage,currentAverage,quantityEffect,averageCostEffect,residual]) {
      assert.equal(typeof amount,'string');
    }
    assert.equal([quantityEffect,averageCostEffect,residual].reduce(addDecimal,'0'),inputDelta);
    assert.equal(usd.other,null);
    assert.equal(usd.residual,'0.5');
    const eur = comparison.series.find(row=>row.currency === 'EUR');
    assert.deepEqual([eur.previous,eur.current,eur.delta,eur.detailState,eur.matched,eur.groups,eur.residual],
      ['8','11','3','unreconciled',0,[],'3']);
    const jpy = comparison.series.find(row=>row.currency === 'JPY');
    assert.deepEqual([jpy.previous,jpy.current,jpy.delta,jpy.detailState,jpy.matched,jpy.groups,jpy.residual],
      [null,'200',null,'incomplete_totals',0,[],null]);
    assert.equal(report.breakdownError,null);
    assert.ok(!savedReconciliation.rows.some(row=>row.day===previousDay && row.currency==='JPY'));
    const currentUsd = report.days.find(row=>row.day === openaiCostDay).currencies.find(row=>row.currency === 'USD');
    const inputLine = currentUsd.groups.find(row=>row.name === 'gpt-6.2-astra, input_tokens');
    assert.deepEqual([inputLine.amount,inputLine.quantity,inputLine.quantityUnit,inputLine.model,inputLine.tokenType],
      ['2.250000000000000003','4123','tokens','gpt-6.2-astra','input']);

    const comparisonHtml = await (await readOpenAiComparison()).text();
    const lineItemDriversMarker = /\sdata-openai-line-item-drivers(?=[\s=>])/;
    assert.match(comparisonHtml,/data-openai-cost-comparison="ready"/);
    for (const [currency,detail] of [['USD','matched'],['EUR','unreconciled'],['JPY','incomplete_totals']]) {
      const section = comparisonHtml.match(new RegExp(`data-openai-cost-comparison-currency="${currency}"[\\s\\S]*?</section>`))?.[0];
      assert.ok(section?.includes(`data-openai-cost-comparison-detail="${detail}"`));
      if (currency === 'USD') {
        assert.ok(section.includes('gpt-6.2-astra, input_tokens'));
        assert.match(section,lineItemDriversMarker);
        assert.match(section,/data-openai-line-item-driver="gpt-6\.2-astra, input_tokens"/);
        assert.ok(section.includes('+'+formatAlertValue('ja','0.5','USD','money')));
        assert.doesNotMatch(section,/Previous synthetic output|Current synthetic cached input|Synthetic attribution change/);
      } else {
        assert.doesNotMatch(section,lineItemDriversMarker);
      }
    }
    const openaiLedger = await request('/api/v1/costs?connectionId='+openaiCostConnection);
    assert.equal(openaiLedger.status,200);
    assert.deepEqual((await openaiLedger.json()).data,[]);
    const readOpenAiSources = async headers => {
      await DB.prepare('UPDATE login_attempts SET window_start = window_start - 60 WHERE key = ?')
        .bind('admin:openai-cost-breakdown').run();
      const sourceResult = await request(openaiAction,{data:{...comparisonInput,grouping:'api_source'},headers});
      assert.equal(sourceResult.status,200);
      assert.deepEqual(upstreamOpenAiRequests(sourceResult),expectedOpenAiRequests(comparisonInput.from,openaiCostDay,'api_source'));
      return sourceResult;
    };
    const sourceComparisonAction = await (await readOpenAiSources(actionHeaders)).json();
    assert.equal(sourceComparisonAction.type,'success');
    const sourceReport = parseActionData(sourceComparisonAction.data);
    assert.equal(sourceReport.report.breakdownError,null);
    const sourceUsd = sourceReport.comparison.series.find(row=>row.currency==='USD');
    assert.deepEqual([sourceUsd.delta,sourceUsd.detailState,sourceUsd.residual],['1.500000000000000002','matched','0']);
    assert.deepEqual(sourceUsd.groups.map(({name,delta})=>[name,delta]),[['agents_api','1.000000000000000002'],['unlabeled','0.5']]);
    assert.ok(sourceUsd.groups.every(group=>!Object.hasOwn(group,'quantityDrivers')));
    const sourceMarkup=await (await readOpenAiSources()).text();
    assert.match(sourceMarkup,/<bdi>Agents API<\/bdi>/);
    assert.match(sourceMarkup,/<bdi>API ソースの帰属情報なし<\/bdi>/);
    assert.match(sourceMarkup,/Agents API · USD/);
    assert.doesNotMatch(sourceMarkup,lineItemDriversMarker);
    const savedOpenAiCost = (day,currency,amount) => DB.prepare(`
      INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
        charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'openai/1','provider_api',?,?,?,?,?,'openai.daily_cost','daily','account','complete',?)
    `).bind(openaiCostConnection,'manual-report:'+day+':'+currency,openaiOrganizationCostRef,currency,day,
      new Date(Date.parse(day)+86_400_000).toISOString(),amount,observedAt);
    await DB.batch([
      savedOpenAiCost(analyticsDates[5],'EUR','0'),
      savedOpenAiCost(analyticsDates[6],'USD','2.000000000000000001'),
      savedOpenAiCost(analyticsDates[7],'USD','3.500000000000000004'),
      DB.prepare('INSERT INTO openai_daily_cost_absences (connection_id,charge_day,observed_at) VALUES (?,?,?)')
        .bind(openaiCostConnection,previousDay,observedAt)
    ]);
    const savedWindowRead = async (headers, overrides = {}) => {
      await DB.prepare('UPDATE login_attempts SET window_start = window_start - 60 WHERE key = ?')
        .bind('admin:openai-cost-breakdown').run();
      const data = {...comparisonInput,grouping:'completion_window',...overrides};
      const response = await request(openaiAction,{data,headers});
      assert.equal(response.status,200);
      assert.deepEqual(upstreamOpenAiRequests(response),expectedOpenAiRequests(data.from,data.to,data.grouping));
      assert.match(response.headers.get('cache-control'),/no-store/);
      return response;
    };
    const windowAction = await (await savedWindowRead(actionHeaders)).json();
    assert.equal(windowAction.type,'success');
    const windowData = parseActionData(windowAction.data);
    assert.equal(windowData.savedReconciliation.state,'ready');
    const savedRow = (day,currency) => windowData.savedReconciliation.rows.find(row=>row.day===day && row.currency===currency);
    assert.deepEqual(savedRow(comparisonInput.from,'EUR'),{day:comparisonInput.from,currency:'EUR',liveTotal:'0',
      savedTotal:'0',savedObservedAt:observedAt,difference:'0',status:'matched'});
    assert.deepEqual(savedRow(openaiCostDay,'USD'),{day:openaiCostDay,currency:'USD',liveTotal:'3.500000000000000003',
      savedTotal:'3.500000000000000004',savedObservedAt:observedAt,difference:'-0.000000000000000001',status:'different'});
    assert.equal(savedRow(previousDay,'USD').status,'missing-saved');
    assert.equal(savedRow(openaiCostDay,'JPY').savedTotal,null);
    const unavailableWindow = windowData.report.days.find(({day})=>day===previousDay).currencies.find(({currency})=>currency==='EUR');
    assert.equal(unavailableWindow.status,'missing-breakdown');
    assert.equal(unavailableWindow.total,'8');
    await DB.batch([
      DB.prepare('DELETE FROM openai_daily_cost_absences WHERE connection_id=?').bind(openaiCostConnection),
      DB.prepare("DELETE FROM cost_records WHERE connection_id=? AND source_record_key=?")
        .bind(openaiCostConnection,'manual-report:'+analyticsDates[6]+':USD'),
      savedOpenAiCost(analyticsDates[6],'CHF','4')
    ]);
    const savedWindowMarkup = await (await savedWindowRead()).text();
    assert.match(savedWindowMarkup,/data-openai-saved-reconciliation="ready"/);
    for (const status of ['matched','different','missing-saved','missing-live']) {
      assert.ok(savedWindowMarkup.includes('data-openai-saved-state="'+status+'"'));
    }

    const saveRequested = {saveArchive:'yes'};
    const noMatch = await savedWindowRead(undefined,{...saveRequested,grouping:'line_item'});
    const noMatchMarkup = await noMatch.text();
    assert.match(noMatchMarkup,/data-openai-cost-report="ready"/);
    assert.match(noMatchMarkup,/data-openai-archive-state="no_match"/);

    const updateCurrentOpenAiCost = amount => DB.prepare(`UPDATE cost_records SET reported_cost=?
      WHERE connection_id=? AND source_record_key=?`)
      .bind(amount,openaiCostConnection,'manual-report:'+analyticsDates[7]+':USD');
    await DB.batch([
      DB.prepare('DELETE FROM cost_records WHERE connection_id=? AND source_record_key=?')
        .bind(openaiCostConnection,'manual-report:'+analyticsDates[6]+':CHF'),
      savedOpenAiCost(analyticsDates[6],'USD','2.000000000000000001'),
      updateCurrentOpenAiCost('3.500000000000000003')
    ]);
    const readOpenAiLedger = () => DB.prepare('SELECT * FROM cost_records WHERE connection_id=? ORDER BY source_record_key')
      .bind(openaiCostConnection).all();
    const {results:ledgerBeforeArchive} = await readOpenAiLedger();
    const liveWindow = await savedWindowRead();
    assert.doesNotMatch(await liveWindow.text(),/data-openai-archive-state=/);
    const emptyArchiveList = await request(openaiCostsPath);
    assert.deepEqual(upstreamOpenAiRequests(emptyArchiveList),[]);
    assert.doesNotMatch(await emptyArchiveList.text(),/href="[^"]*\?archive=/);

    const archiveRead = await savedWindowRead(actionHeaders,saveRequested);
    const archiveAction = await archiveRead.json();
    assert.equal(archiveAction.type,'success');
    const {archiveState} = parseActionData(archiveAction.data);
    assert.equal(archiveState.state,'saved');
    const {archiveId} = archiveState;
    assert.match(archiveId,/^[0-9a-f-]{36}$/);
    assert.deepEqual((await readOpenAiLedger()).results,ledgerBeforeArchive);

    const archiveList = await request(openaiCostsPath);
    assert.equal(archiveList.status,200);
    assert.deepEqual(upstreamOpenAiRequests(archiveList),[]);
    assert.match(archiveList.headers.get('cache-control'),/no-store/);
    const archiveListMarkup = await archiveList.text();
    assert.match(archiveListMarkup,/data-openai-archive-list="ready"/);
    assert.match(archiveListMarkup,new RegExp('href="[^"]*\\?archive='+archiveId+'[&#"]'));
    assert.doesNotMatch(archiveListMarkup,/data-openai-archive-view=/);

    await updateCurrentOpenAiCost('123.456789').run();
    const selectedArchive = '?archive='+archiveId+'&comparisonDays=1';
    const archivedReport = await request(openaiCostsPath+selectedArchive);
    assert.equal(archivedReport.status,200);
    assert.deepEqual(upstreamOpenAiRequests(archivedReport),[]);
    assert.match(archivedReport.headers.get('cache-control'),/no-store/);
    const archivedMarkup = await archivedReport.text();
    assert.match(archivedMarkup,new RegExp('data-openai-archive-view="'+archiveId+'"'));
    assert.match(archivedMarkup,/data-openai-cost-comparison-currency="USD" data-openai-cost-comparison-detail="matched"/);
    for (const amount of ['2.000000000000000001','3.500000000000000003','1.500000000000000002','2.250000000000000003']) {
      assert.ok(archivedMarkup.includes(formatAlertValue('ja',amount,'USD','money')));
    }
    assert.match(archivedMarkup,new RegExp('id="openai-cost-'+comparisonInput.from+'-EUR"'));
    assert.ok(archivedMarkup.includes(formatAlertValue('ja','0','EUR','money')));
    assert.doesNotMatch(archivedMarkup,new RegExp('id="openai-cost-(?:'+previousDay+'|'+openaiCostDay+')-EUR"'));
    assert.doesNotMatch(archivedMarkup,/id="openai-cost-\d{4}-\d{2}-\d{2}-(?:JPY|CHF)"|123\.456789/);
    const archivedEvidence = [...archivedMarkup.matchAll(/data-openai-saved-state="matched"[^>]*>[\s\S]*?<\/tr>/g)];
    assert.equal(archivedEvidence.length,3);
    assert.ok(archivedEvidence.every(([row])=>row.includes('datetime="'+observedAt+'"')));
    assert.ok(!archivedMarkup.includes(openaiFixtureKey) && !archivedMarkup.includes(openaiCostEncrypted));

    const anonymousArchive = await request(openaiCostsPath+selectedArchive,{authenticated:false});
    assert.equal(anonymousArchive.status,303);
    assert.deepEqual(upstreamOpenAiRequests(anonymousArchive),[]);
    assert.doesNotMatch(await anonymousArchive.text(),/data-openai-archive-view|3\.500000000000000003/);
    const secondOpenAiConnection = 'e9000000-0000-4000-8000-000000000019';
    await DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'openai','Another OpenAI integration fixture','connected',?,?)`)
      .bind(secondOpenAiConnection,fxDate,Date.now()+60*60_000).run();
    const secondOpenAiPath = '/connections/'+secondOpenAiConnection+'/openai-costs';
    assert.equal((await request(secondOpenAiPath)).status,200);
    for (const path of [openaiCostsPath+'?archive=00000000-0000-4000-8000-000000000000',secondOpenAiPath+selectedArchive]) {
      const missingArchive = await request(path);
      assert.equal(missingArchive.status,404);
      assert.deepEqual(upstreamOpenAiRequests(missingArchive),[]);
    }
    await DB.prepare('DELETE FROM connections WHERE id=?').bind(secondOpenAiConnection).run();

    await DB.prepare('ALTER TABLE openai_cost_breakdown_archives RENAME TO unavailable_openai_cost_archives').run();
    try {
      const unavailableArchiveList = await request(openaiCostsPath);
      assert.equal(unavailableArchiveList.status,200);
      assert.deepEqual(upstreamOpenAiRequests(unavailableArchiveList),[]);
      assert.match(await unavailableArchiveList.text(),/data-openai-archive-list="unavailable"/);

      const unavailableArchive = await request(openaiCostsPath+selectedArchive);
      assert.equal(unavailableArchive.status,503);
      assert.deepEqual(upstreamOpenAiRequests(unavailableArchive),[]);
      assert.doesNotMatch(await unavailableArchive.text(),/data-openai-archive-view=|data-openai-cost-report=/);

      const liveDuringArchiveOutage = await (await savedWindowRead(undefined,saveRequested)).text();
      assert.match(liveDuringArchiveOutage,/data-openai-cost-report="ready"/);
      assert.match(liveDuringArchiveOutage,/data-openai-archive-state="unavailable"/);
    } finally {
      await DB.prepare('ALTER TABLE unavailable_openai_cost_archives RENAME TO openai_cost_breakdown_archives').run();
    }

    await DB.batch([
      DB.prepare("DELETE FROM cost_records WHERE connection_id=? AND source_record_key LIKE 'manual-report:%'").bind(openaiCostConnection),
      DB.prepare('DELETE FROM openai_daily_cost_absences WHERE connection_id=?').bind(openaiCostConnection)
    ]);
    const openAIDay = new Date(Date.now()-3*86_400_000).toISOString().slice(0,10);
    const openAISamples = Array.from({length:8},(_,index)=>{
      const start = new Date(Date.parse(openAIDay)-(7-index)*86_400_000);
      const end = new Date(start.getTime()+86_400_000);
      return DB.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
        billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES(?,?,'openai/1','provider_api',?,'USD',?,?,?,'openai.daily_cost','daily','account','complete',?)`)
        .bind(openaiCostConnection,start.toISOString(),openaiOrganizationCostRef,start.toISOString(),end.toISOString(),
          index===7 ? '9.000000000000000002' : '2.000000000000000001',observedAt);
    });
    await DB.batch(openAISamples);
    const openAISelection = {connectionId:openaiCostConnection,date:openAIDay};
    const openAIQuery = new URLSearchParams(openAISelection);
    const openAIReview = '/costs/openai-review';
    assert.equal((await request(openAIReview,{authenticated:false})).status,303);
    assert.match(await (await request('/costs')).text(),/href="\/costs\/openai-review"/);
    const openAIReviewMarkup = await (await request(openAIReview+'?'+openAIQuery)).text();
    assert.match(openAIReviewMarkup,/data-openai-review-currency="USD" data-kind="spike" data-receipt="available"/);
    assert.match(openAIReviewMarkup,/data-delta="7\.000000000000000001"/);
    const openAIReviewApi = '/api/v1/cost-anomalies?provider=openai&'+openAIQuery;
    const reviewResponse = await request(openAIReviewApi);
    assert.equal(reviewResponse.status,200);
    const {data:reviewedOpenAI} = await reviewResponse.json();
    assert.deepEqual([reviewedOpenAI.basis,reviewedOpenAI.series[0].assessment.delta,reviewedOpenAI.series[0].readings.length],
      ['reported_cost','7.000000000000000001',8]);
    const reviewedTool = await request('/mcp',{
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:28,method:'tools/call',params:{name:'get_cost_anomalies',arguments:{provider:'openai',...openAISelection}}})
    });
    assert.equal(reviewedTool.status,200);
    assert.deepEqual((await reviewedTool.json()).result.structuredContent.data,reviewedOpenAI);
    const recentOpenAI = await request('/api/v1/cost-anomalies?provider=openai&date='+openaiCostDay);
    assert.equal(recentOpenAI.status,400);
    await DB.prepare('INSERT INTO openai_daily_cost_absences (connection_id,charge_day,observed_at) VALUES (?,?,?)')
      .bind(openaiCostConnection,openAIDay,observedAt).run();
    const {data:openAIAbsence} = await (await request(openAIReviewApi)).json();
    assert.deepEqual([openAIAbsence.series[0].receiptState,openAIAbsence.series[0].assessment.observed],['unavailable',null]);
    const manualCostPath='/costs/business-unit-costs';
    const manualCreate=manualCostPath+'?/create';
    const countDay=new Date(Date.parse(openAIDay)-86_400_000).toISOString().slice(0,10);
    const manualCount={connectionId:openaiCostConnection,projectId:'',from:countDay,to:countDay,unit:'articles',quantity:'2'};
    assert.equal((await request(manualCostPath,{authenticated:false})).status,303);
    assert.equal((await request(manualCreate,{data:manualCount,headers:{origin:'https://other.example'}})).status,403);
    const registered=await request(manualCreate,{data:manualCount});
    assert.equal(registered.status,303);
    const location=registered.headers.get('location');
    const countId=new URL(location,base).searchParams.get('countId');
    assert.match(countId,/^[0-9a-f-]{36}$/);
    const manualHtml=await (await request(location)).text();
    assert.match(manualHtml,/pattern="0\|\[1-9\]\[0-9\]\{0,29\}"/);
    assert.match(manualHtml,/data-business-cost-currency="USD" data-unit-rate="1\.0000000000000000005"/);
    assert.equal((await request(manualCreate,{data:manualCount})).status,400);
    const manualApi='/api/v1/business-unit-costs?countId='+countId;
    assert.equal((await request(manualApi,{authenticated:false})).status,401);
    assert.equal((await request(manualApi+'&countId='+countId)).status,400);
    const {data:manualReport}=await (await request(manualApi)).json();
    assert.deepEqual([manualReport.count.quantity,manualReport.series[0].total,manualReport.series[0].perUnit],
      ['2','2.000000000000000001','1.0000000000000000005']);
    const manualMcp=await request('/mcp',{
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:29,method:'tools/call',params:{name:'get_business_unit_costs',arguments:{countId}}})
    });
    assert.equal(manualMcp.status,200);
    assert.deepEqual((await manualMcp.json()).result.structuredContent.data,manualReport);
    const update={id:countId,revision:manualReport.count.revision,quantity:'0'};
    assert.equal((await request(manualCostPath+'?/update&countId='+countId,{data:update})).status,303);
    assert.equal((await request(manualCostPath+'?/update&countId='+countId,{data:update})).status,409);
    const {data:updatedCount}=await (await request(manualApi)).json();
    assert.equal(updatedCount.series[0].perUnit,null);
    assert.equal((await request(manualCostPath+'?/remove&countId='+countId,
      {data:{id:countId,revision:updatedCount.count.revision}})).status,303);
    assert.equal((await request(manualApi)).status,404);
    await executeSql(`DELETE FROM connections WHERE id = '${openaiCostConnection}'`);
    assert.equal(inventory.status, 200);
    const connectionMarkup = await inventory.text();
    assert.match(connectionMarkup, /action="\?\/history"/);
    const invalidHistory = await request('/connections/d1-fixture?/history', {data:{from:'2026-02-30',to:'2026-03-01'}});
    assert.equal(invalidHistory.status,400);
    const inventoryMarkup = connectionMarkup.match(/<section[^>]+id="database-inventory"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(connectionMarkup, /Workers の CPU 時間/);
    assert.match(connectionMarkup, /ミリ秒/);
    assert.match(inventoryMarkup, /database-001/);
    assert.match(inventoryMarkup, /1 MiB/);
    assert.match(inventoryMarkup, /title="1,048,576 バイト"/);
    assert.match(inventoryMarkup, /database-002[\s\S]*?報告データなし|database-002[\s\S]*?報告データがありません/);
    assert.match(inventoryMarkup, /href="\?databases=2#database-inventory"/);
    assert.doesNotMatch(inventoryMarkup, /database-051/);
    const nextPage = await request('/connections/d1-fixture?databases=2');
    assert.equal(nextPage.status, 200);
    const nextMarkup = await nextPage.text();
    assert.match(nextMarkup, /database-051/);
    assert.match(nextMarkup, /href="\?databases=1#database-inventory"/);

    const resourcesPath = '/connections/d1-fixture?view=resources';
    assert.match(connectionMarkup, /href="\?view=resources"/);
    const listed = await request(resourcesPath);
    assert.equal(listed.status, 200);
    const resourcePath = '/connections/d1-fixture/resource?resource=d1%2Fa0000000-0000-0000-0000-000000000001';
    assert.ok((await listed.text()).includes(resourcePath));
    const scoped = await request(resourcePath);
    assert.equal(scoped.status, 200);
    const scopedMarkup = await scoped.text();
    assert.match(scopedMarkup, /database-001/);
    assert.match(scopedMarkup, /1,048,576/);
    assert.doesNotMatch(scopedMarkup, /Workers の CPU 時間|database-002/);
    assert.equal((await request('/connections/d1-fixture/resource?resource=account')).status, 404);

    const dashboardIndex = await request('/dashboards');
    assert.equal(dashboardIndex.status, 200);
    const dashboardList = await dashboardIndex.text();
    assert.equal((dashboardList.match(/data-dashboard-provider="cloudflare"/g) ?? []).length, 1);
    assert.equal((dashboardList.match(/href="\/dashboards\/cloudflare"/g) ?? []).length, 1);
    assert.match(dashboardList, /href="\/connections\/d1-fixture"/);
    assert.match(dashboardList, /href="\/connections\/paused-fixture"/);
    assert.ok(dashboardList.includes('data-billing-cycle-start="' + currentCycle + '"'));
    const redisCard = dashboardList.match(/data-dashboard-provider="upstash"[^>]*>([\s\S]*?)<\/details>/)?.[1];
    assert.ok(redisCard?.includes(formatMoney('ja','USD','12.34')));
    assert.match(redisCard, /プロバイダー報告額/);
    assert.match(redisCard, /tag-neutral/);

    const whatIfPath = '/costs/what-if';
    assert.equal((await request(whatIfPath,{authenticated:false})).status,303);
    assert.match(await (await request('/costs')).text(),/href="\/costs\/what-if"/);
    const scenarioForm = await request(whatIfPath);
    assert.equal(scenarioForm.status,200);
    assert.ok((await scenarioForm.text()).includes('pattern="[A-Za-z]{3}"'));
    const whatIfInputs = {currency:'USD',unit:'requests',
      baseline_quantity:'133.75',baseline_freeUnits:'10',baseline_includedUnits:'20',
      baseline_minimumUsageCharge:'12',baseline_fixedFee:'4',baseline_price:'0.1',baseline_through0:'100',baseline_nextPrice0:'0.2',
      scenario_quantity:'130',scenario_freeUnits:'10',scenario_includedUnits:'20',scenario_fixedFee:'2',scenario_price:'0.1'};
    const whatIf = await request(whatIfPath,{data:whatIfInputs});
    assert.equal(whatIf.status,200);
    const quote = await whatIf.text();
    assert.match(quote,/data-what-if-delta="-4"/);
    assert.match(quote,/data-what-if-field="total"[^>]*>[\s\S]*?data-baseline="16"[\s\S]*?data-scenario="12"/);
    const invalidQuote = await request(whatIfPath,{data:{...whatIfInputs,baseline_nextPrice0:''}});
    assert.equal(invalidQuote.status,400);
    assert.doesNotMatch(await invalidQuote.text(),/data-what-if-delta/);

    const catalogPath = '/costs/openrouter-prices';
    const catalogRefresh = catalogPath + '?/refresh';
    const catalogMonitor = catalogPath + '?/monitor';
    const catalogScenario = '/costs/what-if/openrouter';
    assert.equal((await request(catalogPath,{authenticated:false})).status,303);
    assert.equal((await request(catalogScenario,{authenticated:false})).status,303);
    assert.match(await (await request('/costs')).text(),/href="\/costs\/openrouter-prices"/);
    assert.match(await (await request(catalogPath)).text(),/data-catalog-empty/);
    assert.match(await (await request(catalogScenario)).text(),/data-catalog-scenario-empty/);
    const invalidModel = await request(catalogRefresh,{data:{model:'openrouter.ai/../credits'}});
    assert.equal(invalidModel.status,400);
    const catalogForm = {model:'synthetic/catalog-model'};
    const fetchedPrice = await request(catalogRefresh,{data:catalogForm});
    assert.equal(fetchedPrice.status,200);
    const catalogHtml = await fetchedPrice.text();
    assert.match(catalogHtml,/data-catalog-model="synthetic\/catalog-model"/);
    assert.match(catalogHtml,/data-catalog-rate="prompt" data-amount="0\.0123456789012345"/);
    assert.match(catalogHtml,/data-catalog-rate="completion" data-amount="0"/);
    assert.doesNotMatch(catalogHtml,/data-catalog-change=/);
    assert.equal((await request(catalogRefresh,{data:catalogForm})).status,429);
    assert.match(await (await request(catalogPath)).text(),/data-catalog-model="synthetic\/catalog-model"/);
    assert.match(catalogHtml,/data-catalog-monitor="off"/);
    assert.equal((await request(catalogMonitor,{data:{...catalogForm,mode:'enable'},headers:{origin:'https://other.example'}})).status,403);
    const enabled = await request(catalogMonitor,{data:{...catalogForm,mode:'enable'}});
    assert.equal(enabled.status,200);
    assert.match(await enabled.text(),/data-catalog-monitor="on"/);
    await DB.prepare('UPDATE openrouter_catalog_refresh SET next_at=0 WHERE id=1').run();
    await runLocalSchedule();
    const monitored = await (await request(catalogPath)).text();
    assert.match(monitored,/data-catalog-change="prompt" data-amount="0\.01"/);
    await runLocalSchedule();
    assert.match(await (await request(catalogPath)).text(),/data-catalog-change="prompt" data-amount="0\.01"/);
    const disabled = await request(catalogMonitor,{data:{...catalogForm,mode:'disable'}});
    assert.equal(disabled.status,200);
    assert.match(await disabled.text(),/data-catalog-monitor="off"/);
    const modelCosts = {baselineModel:catalogForm.model,baselinePrompt:'2000000',baselineCompletion:'12345',
      scenarioModel:catalogForm.model,scenarioPrompt:'1000000',scenarioCompletion:'99999'};
    assert.match(await (await request(catalogScenario)).text(),/pattern="0\|\[1-9\]\[0-9\]\{0,29\}"/);
    const estimated = await request(catalogScenario,{data:modelCosts});
    assert.equal(estimated.status,200);
    const estimatedHtml = await estimated.text();
    assert.match(estimatedHtml,/data-catalog-scenario-total="0\.044691357802469"/);
    assert.match(estimatedHtml,/data-catalog-scenario-difference="-0\.0223456789012345"/);
    assert.equal((await request(catalogScenario,{data:{...modelCosts,scenarioModel:'other/unknown'}})).status,400);
    assert.equal((await request(catalogScenario,{data:{...modelCosts,scenarioPrompt:'1.1'}})).status,400);
    await DB.batch([DB.prepare('DELETE FROM openrouter_catalog_prices'),
      DB.prepare('UPDATE openrouter_catalog_refresh SET next_at=0,next_monitor_at=0,lease=NULL WHERE id=1')]);

    const upstashAccount = 'e9000000-0000-4000-8000-000000000008';
    await DB.batch([
      DB.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
        VALUES (?,'upstash','Upstash product test','connected',?,?)`).bind(upstashAccount,observedAt,Date.now()+3600000),
      DB.prepare('INSERT INTO credentials (connection_id,encrypted) VALUES (?,?)')
        .bind(upstashAccount,await encryptCredentials(encryptionKey,upstashAccount,upstashFixture)),
      DB.prepare(`INSERT INTO metric_current (connection_id,resource_id,metric_id,value,kind,unit,source,quality,
        coverage,completeness,observed_at)
        VALUES (?,?,'upstash.search_resource_daily_query_limit','17','limit','requests','api','actual','resource','complete',?)`)
        .bind(upstashAccount,'search/database/'+indexResources[1].id,new Date(Date.now()-3600000).toISOString())
    ]);
    const collectUpstash = await request('/connections?/collect',{data:{connectionId:upstashAccount}});
    assert.equal(collectUpstash.status,200);
    const readyUpstash = DB.prepare('SELECT status,last_error AS error,last_collected_at AS collected FROM connections WHERE id=?').bind(upstashAccount);
    for (let attempt=0;attempt<100 && !(await readyUpstash.first()).collected;attempt++) await delay(100);
    const {status:upstashStatus,error:upstashError,collected:upstashCollected} = await readyUpstash.first();
    assert.equal(upstashStatus,'connected');
    assert.equal(upstashError,null);
    assert.ok(upstashCollected);
    const productCosts = await DB.prepare(`SELECT resource_id AS resourceId,metric_id AS metricId,value,currency,coverage,
      period_start AS periodStart,period_end AS periodEnd FROM metric_current
      WHERE connection_id=? AND kind='cost' AND coverage='account' ORDER BY resource_id`).bind(upstashAccount).all();
    assert.deepEqual(productCosts.results,[
      {resourceId:'search/account',metricId:'upstash.search_reported_cost',value:'0',currency:'USD',coverage:'account',periodStart:null,periodEnd:null},
      {resourceId:'vector/account',metricId:'upstash.vector_reported_cost',value:'7.25',currency:'USD',coverage:'account',periodStart:null,periodEnd:null}
    ]);
    const upstashLedger = await DB.prepare(`SELECT resource_id AS resourceId,reported_cost AS amount,billed_cost AS billed
      FROM cost_records WHERE connection_id=? ORDER BY resource_id`).bind(upstashAccount).all();
    assert.deepEqual(upstashLedger.results,[
      ...qstashRegions.map(({id},index)=>({resourceId:'qstash/'+id,amount:index===0?'1.75':'0',billed:null})),
      ...['one','two'].map(id=>({resourceId:'redis/'+id,amount:'1.25',billed:null}))
    ]);
    const searchAllowance=await DB.prepare(`SELECT used,quota_limit AS quota,limit_kind AS kind,reset_at AS resetAt
      FROM quota_windows WHERE connection_id=? AND metric_key='upstash.search_resource_queries_today'`).bind(upstashAccount).first();
    assert.deepEqual(searchAllowance,{used:'2',quota:null,kind:'unlimited',resetAt:null});
    assert.equal(await DB.prepare(`SELECT value FROM metric_current
      WHERE connection_id=? AND metric_id='upstash.search_resource_daily_query_limit'`).bind(upstashAccount).first(),null);
    const currentQstash = priorQstashDate.startsWith(fxDate.slice(0,7));
    for (const [product,label] of [['vector','Vector'],['search','Search']]) {
      const dashboard = await request('/dashboards/upstash?connection='+upstashAccount+'&section='+product);
      assert.equal(dashboard.status,200);
      const markup = await dashboard.text();
      assert.ok(markup.includes('data-metric-id="upstash.'+product+'_reported_cost"'));
      assert.match(markup,/rel="next"/);
      assert.ok(markup.includes(label+' · 報告料金（対象期間不明）'));
      assert.ok(markup.includes(formatMoney('ja','USD',currentQstash?'4.25':'2.50')));
      const resourcePage = await request('/dashboards/upstash?connection='+upstashAccount+'&section='+product+'&page=2');
      assert.equal(resourcePage.status,200);
      const resourceMarkup = await resourcePage.text();
      assert.ok(resourceMarkup.includes('data-metric-id="upstash.'+product+'_resource_monthly_reported_cost"'));
      assert.ok(resourceMarkup.includes(label+' fixture'));
      assert.doesNotMatch(resourceMarkup,/synthetic-index-secret/);
    }
    const qstashDashboard = await request('/dashboards/upstash?connection='+upstashAccount+'&section=qstash');
    assert.equal(qstashDashboard.status,200);
    const qstashMarkup = await qstashDashboard.text();
    assert.match(qstashMarkup,/data-metric-id="upstash.qstash_daily_cost"/);
    assert.match(qstashMarkup,/us-east-1|eu-central-1/);
    assert.doesNotMatch(qstashMarkup,/synthetic-qstash-secret/);
    assert.match(qstashMarkup,/href="\/costs\/upstash-review\?connectionId=/);

    const upstashReview = '/costs/upstash-review?connectionId='+upstashAccount;
    const idleResource = 'vector/index/'+indexResources[0].id;
    const latestIndex = await DB.prepare(`SELECT observed_at AS observedAt FROM metric_current
      WHERE connection_id=? AND resource_id=? AND metric_id='upstash.vector_resource_monthly_reported_cost'`)
      .bind(upstashAccount,idleResource).first();
    assert.ok(latestIndex?.observedAt);
    const idleActivity = [];
    for (let daysAgo=7;daysAgo>=1;daysAgo--) {
      const start = new Date(Date.parse(fxDate)-daysAgo*86_400_000).toISOString();
      const end = new Date(Date.parse(start)+86_400_000).toISOString();
      const receipt = daysAgo===1 ? latestIndex.observedAt : new Date(Date.parse(end)+3_600_000).toISOString();
      for (const name of ['daily_queries','daily_updates','daily_reranks']) {
        idleActivity.push(DB.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,unit,value,currency,
          source,quality,coverage,completeness,observed_at,period_start,period_end)
          VALUES (?,?,?,'period_total','requests','0','','api','actual','resource','complete',?,?,?)`)
          .bind(upstashAccount,idleResource,'upstash.vector_resource_'+name,receipt,start,end));
      }
    }
    await DB.batch(idleActivity);
    assert.equal((await request(upstashReview,{authenticated:false})).status,303);
    const review = await request(upstashReview);
    assert.equal(review.status,200);
    const reviewMarkup = await review.text();
    assert.match(reviewMarkup,/確認候補/);
    assert.ok(reviewMarkup.includes('data-upstash-review-resource="'+idleResource+'"'));
    assert.ok(reviewMarkup.includes(formatMoney('ja','USD','7.25')));
    assert.doesNotMatch(reviewMarkup,/data-upstash-review-resource="search\//);
    const otherReview = await request('/costs/upstash-review?connectionId=d1-fixture');
    assert.doesNotMatch(await otherReview.text(),/data-upstash-review-resource=/);
    await DB.prepare('DELETE FROM connections WHERE id=?').bind(upstashAccount).run();

    const restrictedHistory = await request('/connections/neon-fixture?/history', {data:{from:fxDate,to:fxDate}});
    assert.equal(restrictedHistory.status,409);
    assert.doesNotMatch(dashboardList, /data-dashboard-provider="openrouter"/);
    const catalog = await (await request('/providers')).text();
    assert.match(catalog, /href="\/connections\/new\/openrouter"/);
    assert.doesNotMatch(catalog, /href="\/(?:dashboards|providers)\/(?:cloudflare|openrouter)[?"/]/);
    const legacyDashboard = await request('/providers/cloudflare?connection=d1-fixture&section=d1');
    assert.equal(legacyDashboard.status, 308);
    assert.equal(legacyDashboard.headers.get('location'), '/dashboards/cloudflare?connection=d1-fixture&section=d1');

    const chartsPath = '/dashboards/cloudflare?connection=d1-fixture';
    assert.ok(connectionMarkup.includes(chartsPath));
    const chartResponse = await request(chartsPath);
    assert.equal(chartResponse.status, 200);
    const charts = await chartResponse.text();
    assert.match(charts, /data-metric-id="cloudflare\.workers_analytics_cpu_ms"/);
    const dailyChart = charts.match(/data-metric-id="cloudflare\.daily_r2_billed_usage_cost"[^>]*>([\s\S]*?)<\/article>/)?.[1];
    assert.ok(dailyChart);
    for (const date of dailyChargeDates.slice(0,2).map(value => value.slice(0,10))) {
      assert.ok(dailyChart.includes(`datetime="${date}"`), date);
    }
    assert.match(charts, /data-resource-spend="d1\/a0000000-0000-0000-0000-000000000001"/);
    assert.doesNotMatch(charts, /data-metric-id="cloudflare\.d1_storage"/);
    assert.ok(charts.indexOf('id="provider-spend-summary"') > -1);
    assert.ok(charts.indexOf('id="provider-spend-summary"') < charts.indexOf('data-resource-spend='));
    assert.ok(charts.includes('data-billing-cycle-start="' + currentCycle + '"'));
    assert.ok(!charts.includes('data-billing-cycle-start="' + previousCycle + '"'));
    assert.ok(charts.includes('data-series-period-start="' + currentCycle + '"'));
    assert.ok(charts.includes('data-series-period-start="' + previousCycle + '"'));
    assert.match(charts, /11\.75/);
    assert.match(charts, /<canvas[^>]*>/);
    const pager = charts.match(/<nav class="chart-pagination\b[^"]*"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    assert.ok(pager);
    assert.match(pager,/2ページ中 1ページ[\s\S]*?aria-current="page"/);
    const forwardHref = pager.match(/href="([^"\n]+#dashboard-charts)" rel="next"/)?.[1];
    assert.ok(forwardHref);
    const forward = new URL(forwardHref.replaceAll('&amp;','&'),base);
    assert.equal(forward.searchParams.get('connection'),'d1-fixture');
    assert.equal(forward.searchParams.get('page'),'2');
    assert.match(forward.searchParams.get('from'),/^\d{4}-\d{2}-\d{2}$/);
    assert.match(forward.searchParams.get('to'),/^\d{4}-\d{2}-\d{2}$/);
    const nextCharts = await request(forward.pathname + forward.search);
    assert.equal(nextCharts.status,200);
    const nextChartMarkup = await nextCharts.text();
    assert.match(nextChartMarkup,/2ページ中 2ページ/);
    assert.match(nextChartMarkup,/data-metric-id="cloudflare\.d1_storage"/);
    assert.doesNotMatch(nextChartMarkup,/data-metric-id="cloudflare\.workers_analytics_cpu_ms"/);
    const staleLink = await request(chartsPath + '&section=d1&page=999');
    assert.equal(staleLink.status,302);
    assert.equal(staleLink.headers.get('location'),chartsPath + '&section=d1&page=1');
    const scopedChartsPath = chartsPath + '&resource=d1%2Fa0000000-0000-0000-0000-000000000001';
    const scopedCharts = await request(scopedChartsPath);
    assert.equal(scopedCharts.status, 200);
    const scopedChartMarkup = await scopedCharts.text();
    assert.match(scopedChartMarkup, /data-metric-id="cloudflare\.d1_storage"/);
    assert.doesNotMatch(scopedChartMarkup, /data-metric-id="cloudflare\.workers_analytics_cpu_ms"/);
    assert.doesNotMatch(scopedChartMarkup, /data-metric-id="cloudflare\.daily_r2_billed_usage_cost"/);
    assert.equal((scopedChartMarkup.match(/data-dashboard-resource=/g) ?? []).length, 1);
    assert.equal((await request('/dashboards/openrouter?connection=d1-fixture')).status, 404);
    assert.equal((await request('/dashboards/cloudflare?connection=d1-fixture&resource=account')).status, 404);

    const passkeys = await request('/settings/passkeys');
    assert.equal(passkeys.status, 200);
    const challenge = await request('/settings/passkeys/ceremony', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ step: 'options', password: administrator, label: 'Worker integration passkey' })
    });
    assert.equal(challenge.status, 200);
    const options = await challenge.json();
    assert.equal(options.rp.id, '127.0.0.1');
    assert.equal(options.authenticatorSelection.userVerification, 'required');
    assert.match(options.challenge, /^[A-Za-z0-9_-]{43}$/);

    const crossOrigin = await request('/settings?/save', {
      data: { locale: 'fr', timeZone: 'UTC', displayCurrency: 'USD' },
      headers: { origin: 'https://example.test' }
    });
    assert.equal(crossOrigin.status, 403);
    const created = await request('/connections/new/fixture?/connect', { data: { label: 'Fixture smoke test' } });
    assert.equal(created.status, 200);
    await created.text();

    let balances = [];
    for (let attempt = 0; attempt < 45; attempt += 1) {
      const response = await request('/api/v1/balances');
      assert.equal(response.status, 200);
      balances = (await response.json()).data;
      if (balances.length) break;
      await delay(250);
    }
    assert.equal(balances.length, 1);
    assert.equal(balances[0].value, '42.5');
    assert.equal(balances[0].source, 'fixture');
    const diagnosticsPage = await request('/settings/diagnostics');
    assert.equal(diagnosticsPage.status, 200);
    assert.match(await diagnosticsPage.text(), /id="queue-budget"/);
    const initialHealth = (await (await request('/api/v1/health')).json()).data.queue;
    assert.equal(initialHealth.dailyLimit, 6000);
    assert.equal(initialHealth.perCollection, 12);
    assert.ok(initialHealth.reservedOperations >= 12);
    assert.equal((await request('/settings/diagnostics?/save', {
      data: { revision: String(initialHealth.revision), dailyLimit: '0' }
    })).status, 200);
    const updatedHealth = (await (await request('/api/v1/health')).json()).data.queue;
    assert.equal(updatedHealth.dailyLimit, 0);
    assert.equal(updatedHealth.budgetExhausted, true);
    assert.equal((await request('/settings/diagnostics?/save', {
      data: { revision: String(updatedHealth.revision), dailyLimit: '6000' }
    })).status, 200);
    const alertRules = await request('/alerts/rules');
    assert.equal(alertRules.status, 200);
    const rulesMarkup = await alertRules.text();
    assert.match(rulesMarkup, /id="quota-rules"/);
    assert.match(rulesMarkup, /id="budget-rules"/);
    assert.match(rulesMarkup, /name="thresholds"[^>]*value="70, 90, 100"/);
    const savedQuota = await request('/alerts/rules?/saveQuota', {
      data: { revision: 'initial', thresholds: '75,95' }
    });
    assert.equal(savedQuota.status, 200);
    assert.match(await savedQuota.text(), /name="thresholds"[^>]*value="75, 95"/);
    const staleQuota = await request('/alerts/rules?/saveQuota', {
      data: { revision: 'initial', thresholds: '80' }
    });
    assert.equal(staleQuota.status, 409);
    const alertHistory = await request('/alerts');
    assert.equal(alertHistory.status, 200);
    assert.match(await alertHistory.text(), /id="alerts-history"/);
    const alertHistoryApi = await request('/api/v1/alerts');
    assert.equal(alertHistoryApi.status, 200);
    assert.deepEqual((await alertHistoryApi.json()).data, []);
    assert.equal((await request('/projects?from=2026-01-01&to=2026-12-31')).status, 200);
    const ociConnection = 'd0000000-0000-4000-8000-000000000003';
    const relatedOciConnection = 'd0000000-0000-4000-8000-000000000004';
    const ociBillingAccount = 'b'.repeat(64);
    const longOciResource = 'resource/' + 'volume-fixture-'.repeat(45) + 'long';
    const ociAnomalyDay = dailyChargeDates[0].slice(0,10);
    const ociAnomalyRows = Array.from({length:8},(_,index) => {
      const start = new Date(Date.parse(ociAnomalyDay) - (7 - index) * 86_400_000);
      return {start:start.toISOString(),end:new Date(start.getTime() + 86_400_000).toISOString(),cost:index === 7 ? 12 : 2};
    });
    const ociAnomalyFixture = join(directory,'oci-anomaly.sql');
    await writeFile(ociAnomalyFixture,`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
        VALUES ('${ociConnection}','oci','OCI Cost Analysis fixture','paused','${fxDate}',0),
          ('${relatedOciConnection}','oci','Related OCI fixture','paused','${fxDate}',0);
      INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
        billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ${ociAnomalyRows.map(({start,end,cost}) => `('${ociConnection}','${start}','oci/1','provider_api',
          '${ociCostAnalysisRef}','${ociBillingAccount}','USD','${start}','${end}','${cost + 5}',
          'oci.daily_cost','daily','account','complete','${observedAt}')`).join(',')};
      INSERT INTO oci_cost_detail_receipts (connection_id,source_record_key,observed_at,details)
        VALUES ${ociAnomalyRows.map(({start,cost}) => `('${ociConnection}','${start}','${observedAt}',
          '${JSON.stringify([['service','service/Block%20Storage',String(cost)],['resource','resource/volume-fixture',String(cost)],
            ['resource',longOciResource,String(cost)]])}')`).join(',')};
      INSERT INTO observations (connection_id,resource_id,metric_id,kind,unit,value,currency,source,quality,coverage,completeness,
        period_start,period_end,observed_at)
        VALUES ${ociAnomalyRows.flatMap(({start,end,cost}) => ['service/Block%20Storage','resource/volume-fixture',longOciResource]
          .map(resource => `('${ociConnection}','${resource}','oci.daily_${resource.split('/')[0]}_cost','cost','money',
            '${cost}','USD','api','actual','resource','complete','${start}','${end}','${observedAt}')`)).join(',')};`);
    await executeFixtureSql(ociAnomalyFixture);
    const costs = await (await request('/costs')).text();
    const quotaPage = await (await request('/usage')).text();
    assert.match(quotaPage,/id="allowance-forecast-title"/);
    assert.match(costs, /id="forecast-title"/);
    assert.match(costs, /id="cost-anomaly-title"/);
    assert.match(costs, /費用の急増/);
    assert.ok(costs.includes(formatAlertValue('ja','12','USD','money')));
    assert.ok(costs.includes('/dashboards/anthropic?connection=' + costConnection));
    assert.match(costs, /id="anomaly-incidents-title"/);
    assert.match(costs, /href="\/costs\/changes"/);
    assert.match(costs, /name="ociConnection"/);
    const ociScopedPage = await request('/costs?ociConnection=' + ociConnection);
    assert.equal(ociScopedPage.status,200);
    const ociScopedHtml = await ociScopedPage.text();
    assert.match(ociScopedHtml,/id="oci-cost-anomaly-title"/);
    assert.match(ociScopedHtml,/Block Storage/);
    assert.ok(ociScopedHtml.includes('resource=resource%2Fvolume-fixture'));
    const ociEvidencePath = '/dashboards/oci?' + new URLSearchParams({
      connection:ociConnection,resource:'resource/volume-fixture',from:ociAnomalyRows[0].start.slice(0,10),to:ociAnomalyDay
    });
    assert.equal((await request(ociEvidencePath)).status,200);
    const changes = await request('/costs/changes?provider=anthropic&period=day');
    assert.equal(changes.status,200);
    const changeHtml = await changes.text();
    for (const amount of ['12','2','10']) assert.ok(changeHtml.includes(formatAlertValue('ja',amount,'USD','money')));
    for (const amount of ['1448','1400','48']) assert.ok(changeHtml.includes(formatAlertValue('ja',amount,'JPY','money')));
    assert.match(changeHtml, /id="cost-change-USD-fx"/);
    assert.match(changeHtml, /<time datetime="\d{4}-\d{2}-\d{2}"/);
    const reportPath = '/costs/changes/oci-reports';
    assert.ok(changeHtml.includes('href="' + reportPath + '"'));
    assert.equal((await request(reportPath,{authenticated:false})).status,303);
    assert.match(await (await request(reportPath)).text(), /multipart\/form-data/);
    const ociHeader = 'lineItem/referenceNo,lineItem/TenantId,lineItem/intervalUsageStart,lineItem/intervalUsageEnd,' +
      'product/service,product/region,product/compartmentId,product/resourceId,cost/subscriptionId,cost/productSku,cost/billingUnitReadable,' +
      'cost/overageFlag,cost/currencyCode,cost/myCost,usage/billedQuantity,cost/unitPrice,lineItem/isCorrection,lineItem/backReferenceNo';
    const ociCsv = (date,reference,amount,quantity,price) => ociHeader + '\n' + [
      reference,'ocid1.tenancy.oc1..' + 'a'.repeat(60),date+'T01:00Z',date+'T02:00Z','Compute','us-ashburn-1',
      'compartment-fixture','instance-fixture','subscription-fixture','B01234','ONE OCPU HOUR','false','USD',amount,quantity,price,'false',''
    ].join(',') + '\n';
    const previousOci = ociCsv(analyticsDates[6].slice(0,10),'previous-oci-reference',6,3,2);
    const currentOci = ociCsv(anomalyDate,'current-oci-reference',15,5,3);
    const ociUpload = (duplicate = false) => {
      const form = new FormData();
      form.append('previous',new File([previousOci],'previous.csv'));
      form.append('current',new File([gzipSync(currentOci)],'current.csv.gz'));
      if (duplicate) form.append('current',new File([currentOci],'overlap.csv'));
      return form;
    };
    const uploadedOci = await request(reportPath+'?/compare',{body:ociUpload(),headers:{accept:'text/html'}});
    assert.equal(uploadedOci.status,200);
    assert.match(uploadedOci.headers.get('cache-control'),/no-store/);
    const uploadedHtml = await uploadedOci.text();
    assert.match(uploadedHtml,/id="oci-report-USD"/);
    assert.match(uploadedHtml,/使用量の変化による影響/);
    assert.match(uploadedHtml,/単価の変化による影響/);
    for (const amount of ['6','15','9','4','5','0']) assert.ok(uploadedHtml.includes(formatAlertValue('ja',amount,'USD','money')));
    assert.doesNotMatch(uploadedHtml,/previous-oci-reference|current-oci-reference/);
    const duplicateOci = await request(reportPath+'?/compare',{body:ociUpload(true),headers:{accept:'text/html'}});
    assert.equal(duplicateOci.status,422);
    assert.match(await duplicateOci.text(),/課金参照 ID が複数/);
    assert.equal((await request(reportPath+'?/compare',{body:ociUpload(),headers:{origin:'https://example.test'}})).status,403);
    const invalidComparisonService = await request('/costs/changes?provider=anthropic&period=none');
    assert.equal(invalidComparisonService.status,200);
    assert.match(costs, /確認済みにする/);
    const acknowledged = await request('/costs?/acknowledgeAnomaly', {data:{id:incidentId}});
    assert.equal(acknowledged.status,200);
    assert.match(await acknowledged.text(), /確認済み<\/span>/);
    const missingIncident = await request('/costs?/acknowledgeAnomaly', {data:{id:'d0000000-0000-4000-8000-000000000002'}});
    assert.equal(missingIncident.status,404);
    const enableAnomaly = await request('/alerts/rules?/saveAnomaly', {data:{notify:'on'}});
    assert.equal(enableAnomaly.status,200);
    assert.match(await enableAnomaly.text(), /name="notify"[^>]*checked/);
    const invalidAnomaly = await request('/alerts/rules?/saveAnomaly', {data:{notify:'off'}});
    assert.equal(invalidAnomaly.status,400);
    const disableAnomaly = await request('/alerts/rules?/saveAnomaly', {data:{}});
    assert.equal(disableAnomaly.status,200);
    assert.doesNotMatch(await disableAnomaly.text(), /name="notify"[^>]*checked/);
    const nonOciAnomaly = await request('/alerts/rules?/saveAnomaly',{data:{ociConnection:costConnection}});
    assert.equal(nonOciAnomaly.status,400);
    const monitorOci = await request('/alerts/rules?/saveAnomaly',{data:{ociConnection:ociConnection.toUpperCase()}});
    assert.equal(monitorOci.status,200);
    const monitorHtml = await monitorOci.text();
    assert.match(monitorHtml,/name="ociConnection"/);
    assert.match(monitorHtml,new RegExp('value="' + ociConnection + '"[^>]*selected'));
    assert.doesNotMatch(monitorHtml,/name="notify"[^>]*checked/);
    assert.match(monitorHtml,/name="ociDimensionDigestField"[^>]*value="1"/);
    assert.doesNotMatch(monitorHtml,/name="ociDimensionDigest"[^>]*checked/);
    const optInDigest = await request('/alerts/rules?/saveAnomaly',{
      data:{ociDimensionDigestField:'1',ociDimensionDigest:'on'}
    });
    assert.equal(optInDigest.status,200);
    const digestHtml = await optInDigest.text();
    assert.match(digestHtml,/name="ociDimensionDigest"[^>]*checked/);
    assert.doesNotMatch(digestHtml,/name="notify"[^>]*checked/);

    const thresholdPath = '/alerts/rules?/saveAnomalyThreshold';
    const thresholdForm = {currency:'USD',revision:'',absoluteIncrease:'9.999999',relativeIncrease:'50.25'};
    assert.match(monitorHtml,/id="anomaly-thresholds"/);
    assert.equal((await request(thresholdPath,{data:thresholdForm,headers:{origin:'https://example.test'}})).status,403);
    assert.equal((await request(thresholdPath,{data:{...thresholdForm,relativeIncrease:'1000.01'}})).status,400);
    const duplicateThreshold = new URLSearchParams(thresholdForm);
    duplicateThreshold.append('relativeIncrease','25');
    assert.equal((await request(thresholdPath,{data:duplicateThreshold})).status,400);
    const savedThreshold = await request(thresholdPath,{data:thresholdForm});
    assert.equal(savedThreshold.status,200);
    const thresholdHtml = await savedThreshold.text();
    const usdThresholdRevision = thresholdHtml.match(/id="anomaly-threshold-USD"[\s\S]*?name="revision" value="([0-9a-f-]{36})"/)?.[1];
    assert.ok(usdThresholdRevision);
    assert.equal((await request(thresholdPath,{data:thresholdForm})).status,409);

    // Make an exact synthetic live marker available to the local scheduled handler.
    // The future due date keeps the scheduler from asking the provider for a new reading.
    const liveOciMarker = join(directory,'oci-live-marker.sql');
    await writeFile(liveOciMarker,`
      UPDATE connections SET status='connected',due_at=${Date.now()+3600000} WHERE id='${ociConnection}';
      INSERT INTO cost_anomaly_progress (connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
        pending_at,pending_source_record_key,pending_billing_account_key,pending_reported_cost)
      VALUES ('${ociConnection}','oci.daily_cost','USD','${ociAnomalyDay}',0,'synthetic-oci-marker','${observedAt}',
        '${ociAnomalyRows.at(-1).start}','${ociBillingAccount}','17');
    `);
    await executeFixtureSql(liveOciMarker);
    async function runLocalSchedule() {
      const response = await fetch(base + '/cdn-cgi/local/scheduled?cron=*+*+*+*+*',{signal:AbortSignal.timeout(5000)});
      const result = await response.text();
      assert.equal(response.status,200);
      assert.doesNotMatch(result,/exception|error/i);
      return result;
    }
    function ociIncidentRows(html) {
      return [...html.matchAll(/<tr\b[^>]*\bid="cost-anomaly-([a-f0-9-]+)"[^>]*>([\s\S]*?)<\/tr>/g)]
        .filter(([, ,row]) => row.includes('/dashboards/oci?connection=' + ociConnection));
    }
    const scheduledResult = await runLocalSchedule();
    let emitted = [];
    let incidentHtml = '';
    for (let attempt = 0; attempt < 10 && emitted.length < 4; attempt++) {
      incidentHtml = await (await request('/costs')).text();
      emitted = ociIncidentRows(incidentHtml);
      if (emitted.length < 4) await delay(100);
    }
    if (emitted.length !== 4) {
      const stateResult = JSON.stringify(await executeSql(
        "SELECT metric_id, pending_day, last_assessed_day FROM cost_anomaly_progress; SELECT scope_kind, opened_day FROM cost_anomaly_incident_items;"));
      const rendered = incidentHtml.match(/id="anomaly-incidents-title"[\s\S]*?<\/section>/)?.[0] ?? '';
      const tags = rendered.match(/<tr\b[^>]*>|<a\b[^>]*href="\/dashboards\/[^>]*>/g) ?? [];
      assert.fail('Expected four OCI incident rows. Found ' + emitted.length + ' after ' + scheduledResult + '. ' +
        JSON.stringify(tags) + ' ' + stateResult);
    }
    const [,ociIncidentId,ociIncidentRow] = emitted.find(([, ,row]) => !row.includes('resource=') && !row.includes('dimensionIncident='));
    const [,serviceIncidentId,serviceIncidentRow] = emitted.find(([, ,row]) => row.includes('resource=service%2FBlock%2520Storage'));
    const [,resourceIncidentId,resourceIncidentRow] = emitted.find(([, ,row]) => row.includes('resource=resource%2Fvolume-fixture'));
    const [,longIncidentId,longIncidentRow] = emitted.find(([, ,row]) => row.includes('dimensionIncident='));
    assert.ok(serviceIncidentRow.includes('Block Storage'));
    assert.ok(resourceIncidentRow.includes('volume-fixture'));
    assert.ok(longIncidentRow.includes('dimensionIncident=' + longIncidentId));
    const longEvidence = '/dashboards/oci?' + new URLSearchParams({connection:ociConnection,dimensionIncident:longIncidentId});
    const longChart = await request(longEvidence);
    assert.equal(longChart.status,200);
    assert.match(await longChart.text(),new RegExp('name="dimensionIncident" value="' + longIncidentId + '"'));
    assert.equal((await request(longEvidence.replace(ociConnection,relatedOciConnection))).status,404);
    assert.ok(ociIncidentRow.includes('from=' + new Date(Date.parse(ociAnomalyDay) - 28 * 86_400_000).toISOString().slice(0,10)));
    assert.ok(ociIncidentRow.includes(formatAlertValue('ja','17','USD','money')));
    assert.ok(ociIncidentRow.includes(formatAlertValue('ja','10','USD','money')));
    assert.ok(ociIncidentRow.includes(formatAnomalyThresholds('ja','USD','9.999999',5025)));
    await runLocalSchedule();
    assert.equal(ociIncidentRows(await (await request('/costs')).text()).length,4);
    const confirmedOci = await request('/costs?/acknowledgeAnomaly&incident='+serviceIncidentId,{data:{id:serviceIncidentId}});
    assert.equal(confirmedOci.status,200);
    const confirmedRows = new Map(ociIncidentRows(await confirmedOci.text()).map(([,id,row])=>[id,row]));
    assert.match(confirmedRows.get(serviceIncidentId),/確認済み<\/span>/);
    assert.doesNotMatch(confirmedRows.get(resourceIncidentId),/確認済み<\/span>/);
    assert.doesNotMatch(confirmedRows.get(ociIncidentId),/確認済み<\/span>/);
    const clearOciMonitor = await request('/alerts/rules?/saveAnomaly',{data:{ociConnection:'',ociDimensionDigestField:'1'}});
    assert.equal(clearOciMonitor.status,200);

    const moreIncidents = join(directory,'incident-pages.sql');
    await writeFile(moreIncidents,`INSERT INTO cost_anomaly_incidents
      (id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
        healthy_days,resolved_day,resolved_at)
      VALUES ${Array.from({length:20},(_,index) => {
        const date = new Date(Date.parse(ociAnomalyDay) - (30 + index) * 86_400_000).toISOString().slice(0,10);
        const id = 'd1000000-0000-4000-8000-' + String(index).padStart(12,'0');
        return `('${id}','${costConnection}','anthropic.daily_cost','USD','${date}','${date}T12:00:00.000Z',
          '{"kind":"spike","expected":"2","observed":"10"}','2','${date}',2,'${ociAnomalyDay}','${observedAt}')`;
      }).join(',')};`);
    await executeFixtureSql(moreIncidents);
    const firstIncidentPage = await (await request('/costs?ociConnection='+ociConnection)).text();
    const firstNextHref = firstIncidentPage.match(/<a [^>]*href="([^"]+)" rel="next"/)?.[1];
    assert.ok(firstNextHref);
    const nextIncidentUrl = new URL(firstNextHref.replaceAll('&amp;','&'), base + '/costs');
    assert.equal(nextIncidentUrl.searchParams.get('ociConnection'),ociConnection);
    assert.equal(nextIncidentUrl.searchParams.get('incidentPage'),'2');
    assert.match(nextIncidentUrl.searchParams.get('incidentCursor'),/^after:/);
    assert.equal(nextIncidentUrl.hash,'#anomaly-incidents-title');
    const secondIncidentPage = await (await request(nextIncidentUrl.pathname + nextIncidentUrl.search)).text();
    assert.match(secondIncidentPage,/id="cost-anomaly-d1000000-0000-4000-8000-000000000019"/);
    assert.match(secondIncidentPage,/<a [^>]*href="[^\"]+" rel="prev"/);
    assert.doesNotMatch(secondIncidentPage,/<a [^>]*href="[^\"]+" rel="next"/);

    assert.match(await (await request('/')).text(), /European Central Bank \(ECB\)/);
    const fx = await request('/settings/fx?/save', { data: {
      base: 'USD', quote: 'JPY', date: fxDate, rate: '150', source: 'Manual fixture rate'
    } });
    assert.equal(fx.status, 200);
    assert.match(await (await request('/')).text(), /Manual fixture rate/);
    assert.equal((await (await request('/api/v1/balances')).json()).data[0].value, '42.5');
    const exportResponse = await request('/api/v1/exports?format=csv');
    assert.match(await exportResponse.text(), /"fixture"/);

    const importPath = '/costs/imports';
    assert.equal((await request(importPath,{authenticated:false})).status,303);
    const azureImportPath = importPath + '/azure';
    const azureImportPage = await request(azureImportPath);
    assert.equal(azureImportPage.status,200);
    assert.match(await azureImportPage.text(),/id="azure-focus-upload"/);
    assert.equal((await request(importPath + '/template?format=csv',{authenticated:false})).status,303);
    const invoiceTemplate = await request(importPath + '/template?format=csv');
    assert.equal(invoiceTemplate.status,200);
    assert.match(invoiceTemplate.headers.get('content-disposition'),/attachment;.*finopsdeck-invoice-template\.csv/);
    const csvColumns = (await invoiceTemplate.text()).trimEnd();
    assert.match(csvColumns,/"issuer".*"invoiceId".*"billedAmount"/);
    const invoiceFixture = {issuer:'=Synthetic Invoice Issuer',billingAccountId:'synthetic-account',invoiceId:'synthetic-bill',
      currency:'USD',billingPeriodStart:'2026-11-01',billingPeriodEnd:'2026-12-01',issuedOn:'2026-12-01',billedAmount:'9841.0000075'};
    const invoiceCsv = csvColumns + '\r\n' + Object.values(invoiceFixture).join(',') + '\r\n';
    function invoiceUpload(format,contents) {
      const upload = new FormData();
      upload.append('format',format);
      upload.append('file',new File([contents],'synthetic-invoice.' + format));
      return upload;
    }
    assert.equal((await request(importPath + '?/preview',{body:invoiceUpload('csv',invoiceCsv),
      headers:{origin:'https://different.example'}})).status,403);
    assert.equal((await request(importPath + '?/preview',{body:invoiceUpload('csv','x'.repeat(65537))})).status,413);
    const invalidInvoice = await request(importPath + '?/preview',{
      body:invoiceUpload('json',JSON.stringify([{...invoiceFixture,billedAmount:1e21}]))
    });
    assert.equal(invalidInvoice.status,422);
    assert.match(await invalidInvoice.text(),/billedAmount/);
    const previewInvoice = await request(importPath + '?/preview',{body:invoiceUpload('csv',invoiceCsv),headers:{accept:'text/html'}});
    assert.equal(previewInvoice.status,200);
    assert.match(previewInvoice.headers.get('cache-control'),/no-store/);
    const invoicePreviewHtml = await previewInvoice.text();
    assert.match(invoicePreviewHtml,/id="invoice-preview"/);
    assert.ok(invoicePreviewHtml.includes(formatAlertValue('ja',invoiceFixture.billedAmount,'USD','money')));
    const invoiceToken = invoicePreviewHtml.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
    assert.ok(invoiceToken);
    assert.doesNotMatch(await (await request(importPath)).text(),/Synthetic Invoice Issuer/);
    const invoiceConfirmation = await request(importPath + '?/confirm',{data:{preview:invoiceToken}});
    assert.equal(invoiceConfirmation.status,303);
    const invoiceDetailUrl = new URL(invoiceConfirmation.headers.get('location'),base);
    const importedBatchId = invoiceDetailUrl.searchParams.get('batch');
    assert.match(importedBatchId,/^[a-f0-9-]{36}$/);
    const invoiceDetailPath = invoiceDetailUrl.pathname + invoiceDetailUrl.search;
    const invoiceExportPath = importPath + '/' + importedBatchId + '/export?format=';
    const replayInvoice = await request(importPath + '?/confirm',{data:{preview:invoiceToken}});
    assert.equal(replayInvoice.status,303);
    assert.equal(replayInvoice.headers.get('location'),invoiceConfirmation.headers.get('location'));
    assert.equal((await request(importPath + '?/preview',{body:invoiceUpload('json',JSON.stringify([invoiceFixture]))})).status,409);
    assert.match(await (await request(invoiceDetailPath)).text(),/Synthetic Invoice Issuer/);
    assert.doesNotMatch(await (await request('/costs')).text(),/Synthetic Invoice Issuer/);
    const originalInvoice = await request(invoiceExportPath+'json');
    assert.equal(originalInvoice.status,200);
    assert.deepEqual(await originalInvoice.json(),[invoiceFixture]);
    const safeInvoiceCsv = await (await request(invoiceExportPath+'csv')).text();
    assert.match(safeInvoiceCsv,/"issuerEscapedV1"/);
    assert.match(safeInvoiceCsv,/"'=Synthetic Invoice Issuer"/);
    assert.equal((await request(importPath + '?/preview',{body:invoiceUpload('csv',safeInvoiceCsv)})).status,409);
    assert.equal((await request(importPath+'?/undo',{data:{batchId:importedBatchId}})).status,303);
    assert.equal((await request(invoiceExportPath+'json')).status,404);
    assert.doesNotMatch(await (await request(invoiceDetailPath)).text(),/Synthetic Invoice Issuer/);
    assert.equal((await request(importPath+'?/confirm',{data:{preview:invoiceToken}})).status,409);

    const focusPath = '/costs/imports/focus';
    assert.equal((await request(focusPath,{authenticated:false})).status,303);
    const focusSample = {
      BilledCost:'12.00000075',BillingAccountId:'focus-fixture',BillingCurrency:'USD',BillingPeriodEnd:'2026-12-01T00:00:00Z',
      BillingPeriodStart:'2026-11-01T00:00:00Z',ChargeCategory:'Adjustment',InvoiceDetailCreated:'2026-12-01T01:00:00Z',
      InvoiceDetailDescription:'Synthetic hosting line',InvoiceDetailGrain:'{}',InvoiceDetailId:'line-1',InvoiceDetailLastUpdated:'2026-12-01T01:00:00Z',
      InvoiceId:'FOCUS-FIXTURE',InvoiceIssueDate:'2026-12-01T00:00:00Z',InvoiceIssuerName:'Synthetic FOCUS Issuer',InvoiceIssueStatus:'Issued',
      PaymentDueDate:'2026-12-31T00:00:00Z',PaymentTerms:'Net 30',ReferenceInvoiceId:'FOCUS-EARLIER'
    };
    const focusCsv = (first,...rows) => '\uFEFF' + Object.keys(first).join(',') + '\r\n' +
      [first,...rows].map(row => Object.values(row).map(value => '"' + value.replaceAll('"','""') + '"').join(',') + '\r\n').join('');
    const focusDelivery = new Date(Date.now()-60_000).toISOString();
    function focusUpload(csv,delivery=focusDelivery,complete=true) {
      const uploaded = new FormData();
      uploaded.append('file',new File([csv],'focus-fixture.csv'));
      uploaded.append('deliveredAt',delivery);
      if (complete) uploaded.append('complete','on');
      return uploaded;
    }
    const originalFocus = focusCsv(focusSample);
    assert.equal((await request(focusPath+'?/preview',{body:focusUpload(originalFocus,focusDelivery,false)})).status,400);
    assert.equal((await request(focusPath+'?/preview',{body:focusUpload(originalFocus),headers:{origin:'https://unrelated.example'}})).status,403);
    assert.equal((await request(focusPath+'?/preview',{body:focusUpload('BilledCost,BillingCurrency\n12,USD')})).status,422);
    async function focusPreviewToken(csv,deliveredAt) {
      const preview = await request(focusPath+'?/preview',{body:focusUpload(csv,deliveredAt),headers:{accept:'text/html'}});
      assert.equal(preview.status,200);
      const html = await preview.text();
      const token = html.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
      assert.ok(token);
      return {token,html};
    }
    const preparedFocus = await focusPreviewToken(originalFocus);
    assert.ok(preparedFocus.html.includes(formatAlertValue('ja',focusSample.BilledCost,'USD','money')));
    const confirmedFocus = await request(focusPath+'?/confirm',{data:{preview:preparedFocus.token}});
    assert.equal(confirmedFocus.status,303);
    const focusDetail = new URL(confirmedFocus.headers.get('location'),base);
    const firstFocusId = focusDetail.searchParams.get('batch');
    assert.match(firstFocusId,/^[a-f0-9-]{36}$/);
    const firstFocusExport = focusPath + '/' + firstFocusId + '/export?format=';
    const rawFocus = await request(firstFocusExport+'csv');
    assert.equal(rawFocus.status,200);
    assert.deepEqual(Buffer.from(await rawFocus.arrayBuffer()),Buffer.from(originalFocus));
    assert.equal((await request(focusPath+'?/preview',{body:focusUpload(originalFocus)})).status,409);

    // Adapt the FOCUS 1.4 correction example to synthetic records and differently ordered columns.
    // https://focus.finops.org/docs/specification/v1-4/sections/appendix/invoice-detail/#8723-scenario-3-billing-error-correction
    const earlierFocusSample = {
      ...focusSample,InvoiceId:'FOCUS-EARLIER',ReferenceInvoiceId:'FOCUS-EARLIER',InvoiceDetailId:'0007',
      BilledCost:'-00025E-8',ChargeCategory:'Credit',InvoiceDetailDescription:'Earlier, "synthetic" credit',
      BillingPeriodStart:'2026-10-01T00:00:00Z',BillingPeriodEnd:'2026-11-01T00:00:00Z',
      InvoiceDetailCreated:'2026-11-01T01:00:00Z',InvoiceDetailLastUpdated:'2026-11-01T01:00:00Z',
      InvoiceIssueDate:'2026-11-01T00:00:00Z',PaymentDueDate:'2026-12-01T00:00:00Z'
    };
    const earlierFocusCsv = focusCsv(Object.fromEntries(Object.entries(earlierFocusSample).reverse()));
    async function importFocus(csv,deliveredAt) {
      const {token} = await focusPreviewToken(csv,deliveredAt);
      const confirmed = await request(focusPath+'?/confirm',{data:{preview:token}});
      assert.equal(confirmed.status,303);
      const id = new URL(confirmed.headers.get('location'),base).searchParams.get('batch');
      assert.match(id,/^[a-f0-9-]{36}$/);
      return id;
    }
    const earlierFocusId = await importFocus(earlierFocusCsv);
    const prepareFocusExport = (ids, headers) => request(focusPath+'?/prepareExport',{
      data:new URLSearchParams(ids.map(id => ['exportBatch',id])), headers
    });
    const bundleUrl = ids => focusPath+'/export?'+new URLSearchParams(ids.map(id => ['batch',id]));
    const selectedFocusIds = [firstFocusId,earlierFocusId];
    const focusExportPage = await request(focusPath);
    assert.equal(focusExportPage.status,200);
    const focusExportPageHtml = await focusExportPage.text();
    for (const id of selectedFocusIds) {
      assert.match(focusExportPageHtml,new RegExp(`<input[^>]*name="exportBatch"[^>]*value="${id}"`));
    }
    const focusBundlePreview = await prepareFocusExport(selectedFocusIds);
    assert.equal(focusBundlePreview.status,200);
    assert.match(focusBundlePreview.headers.get('cache-control'),/no-store/);
    assert.equal(focusBundlePreview.headers.get('x-fixture-focus-export-upstream-requests'),'0');
    const focusBundleHtml = await focusBundlePreview.text();
    assert.match(focusBundleHtml,/data-focus-invoice-export-preview/);
    const focusBundleHref = focusBundleHtml.match(/href="(\/costs\/imports\/focus\/export\?[^"]+)"/)?.[1]?.replaceAll('&amp;','&');
    assert.ok(focusBundleHref);
    assert.deepEqual(new URL(focusBundleHref,base).searchParams.getAll('batch'),[earlierFocusId,firstFocusId]);
    const enhancedFocusPreview = await (await prepareFocusExport(selectedFocusIds,actionHeaders)).json();
    assert.equal(enhancedFocusPreview.type,'success');
    const {focusExport,focusExportSelection} = parseActionData(enhancedFocusPreview.data);
    assert.deepEqual([...focusExportSelection].sort(),[...selectedFocusIds].sort());
    assert.equal(focusExport.href,focusBundleHref);
    assert.deepEqual(focusExport.summary,{
      issuer:'Synthetic FOCUS Issuer',accountId:'focus-fixture',rowCount:2,
      periods:[
        {id:earlierFocusId,periodStart:'2026-10-01T00:00:00Z',periodEnd:'2026-11-01T00:00:00Z'},
        {id:firstFocusId,periodStart:'2026-11-01T00:00:00Z',periodEnd:'2026-12-01T00:00:00Z'}
      ],
      totals:[{currency:'USD',amount:'12.00000050'}]
    });
    const unauthedBundle = await request(focusBundleHref,{authenticated:false});
    assert.equal(unauthedBundle.status,303);
    assert.equal(unauthedBundle.headers.get('location'),'/login');
    const focusBundle = await request(focusBundleHref);
    assert.equal(focusBundle.status,200);
    assert.match(focusBundle.headers.get('content-type'),/^text\/csv\b/);
    assert.match(focusBundle.headers.get('content-disposition'),/^attachment;.*\.csv"$/);
    assert.match(focusBundle.headers.get('cache-control'),/no-store/);
    assert.equal(focusBundle.headers.get('x-fixture-focus-export-upstream-requests'),'0');
    const bundleBody = await focusBundle.text();
    const bundleLines = bundleBody.trimEnd().split(/\r?\n/);
    assert.equal(bundleLines.length,3);
    const [bundleHeader,earlierLine,laterLine] = bundleLines;
    assert.deepEqual(bundleHeader.split(','),[
      'BilledCost','BillingAccountId','BillingCurrency','BillingPeriodEnd','BillingPeriodStart','ChargeCategory',
      'InvoiceDetailCreated','InvoiceDetailDescription','InvoiceDetailGrain','InvoiceDetailId','InvoiceDetailLastUpdated',
      'InvoiceId','InvoiceIssueDate','InvoiceIssuerName','InvoiceIssueStatus','PaymentDueDate','PaymentTerms','ReferenceInvoiceId'
    ]);
    assert.match(earlierLine,/^"?-00025E-8"?,/);
    assert.match(earlierLine,/"Earlier, ""synthetic"" credit"/);
    assert.match(earlierLine,/,"?0007"?,/);
    assert.match(earlierLine,/,"?FOCUS-EARLIER"?,/);
    assert.match(laterLine,/^"?12\.00000075"?,/);
    assert.match(laterLine,/,"?line-1"?,/);
    assert.match(laterLine,/,"?FOCUS-FIXTURE"?,/);
    assert.match(laterLine,/,"?FOCUS-EARLIER"?$/);
    for (const invalid of [[],['invalid'],[firstFocusId,firstFocusId]]) {
      assert.equal((await request(bundleUrl(invalid))).status,400);
      assert.equal((await prepareFocusExport(invalid)).status,400);
    }
    const excessiveIds = Array.from({length:9},(_,i) => `10000000-0000-4000-8000-00000000000${i}`);
    assert.equal((await prepareFocusExport(excessiveIds)).status,413);
    assert.equal((await request(bundleUrl(excessiveIds))).status,413);
    assert.equal((await prepareFocusExport(selectedFocusIds,{origin:'https://unrelated.example'})).status,403);

    const otherAccountFocusId = await importFocus(focusCsv({...earlierFocusSample,BillingAccountId:'other-focus-account'}));
    const overlappingFocusId = await importFocus(focusCsv({...earlierFocusSample,
      BillingPeriodStart:'2026-10-15T00:00:00Z',BillingPeriodEnd:'2026-11-15T00:00:00Z'}));
    for (const incompatible of [otherAccountFocusId,overlappingFocusId]) {
      const invalidBundle = await prepareFocusExport([firstFocusId,incompatible]);
      assert.equal(invalidBundle.status,409);
      assert.match(await invalidBundle.text(),/data-focus-invoice-export-error/);
      assert.equal((await request(bundleUrl([firstFocusId,incompatible]))).status,409);
    }

    const alternateFocus = focusCsv({...focusSample,InvoiceDetailDescription:'=1+1',BilledCost:'19.000003'});
    const secondFocusId = await importFocus(alternateFocus,new Date(Date.now()-30_000).toISOString());
    assert.notEqual(secondFocusId,firstFocusId);
    const revisedExport = focusPath + '/' + secondFocusId + '/export?format=';
    assert.equal((await request(focusBundleHref)).status,409);
    const supersededFocusSource = await request(firstFocusExport+'csv');
    assert.equal(supersededFocusSource.status,200);
    assert.deepEqual(Buffer.from(await supersededFocusSource.arrayBuffer()),Buffer.from(originalFocus));
    const unsafeFocusBundle = await prepareFocusExport([earlierFocusId,secondFocusId]);
    assert.equal(unsafeFocusBundle.status,409);
    assert.match(await unsafeFocusBundle.text(),/data-focus-invoice-export-error/);
    assert.equal((await request(bundleUrl([earlierFocusId,secondFocusId]))).status,409);
    assert.equal((await request(revisedExport+'csv')).status,409);
    const revisedSource = await request(revisedExport+'source');
    assert.equal(revisedSource.status,200);
    assert.match(revisedSource.headers.get('content-disposition'),/\.txt"/);
    assert.deepEqual(Buffer.from(await revisedSource.arrayBuffer()),Buffer.from(alternateFocus));
    assert.equal((await request(focusPath+'?/undo',{data:{batchId:secondFocusId}})).status,303);
    assert.equal((await request(revisedExport+'source')).status,404);
    const restoredFocusSource = await request(firstFocusExport+'csv');
    assert.equal(restoredFocusSource.status,200);
    assert.deepEqual(Buffer.from(await restoredFocusSource.arrayBuffer()),Buffer.from(originalFocus));
    const restoredBundle = await request(focusBundleHref);
    assert.equal(restoredBundle.status,200);
    assert.equal(await restoredBundle.text(),bundleBody);

    const azureSubscription = '88888888-7777-4888-8888-999999999999';
    const azureRun = 'ba000000-0000-4000-8000-000000000001';
    const azureRow = {
      BilledCost:'19.5001',EffectiveCost:'18',ContractedCost:'20',ListCost:'25',BillingCurrency:'USD',
      BillingAccountId:'/providers/Microsoft.Billing/billingAccounts/1234567',SubAccountId:`/subscriptions/${azureSubscription}`,BillingPeriodStart:'2026-10-01T00:00:00Z',
      BillingPeriodEnd:'2026-11-01T00:00:00Z',ChargePeriodStart:'2026-10-08T00:00:00Z',ChargePeriodEnd:'2026-10-09T00:00:00Z',
      ChargeCategory:'Usage',ChargeClass:'',ServiceName:'Virtual Machines',ChargeDescription:'Synthetic compute charge',
      ResourceId:`/subscriptions/${azureSubscription}/resourceGroups/FinOpsFixture/providers/Microsoft.Compute/virtualMachines/fixture`
    };
    const azureParts = [
      {name:'part0.csv',text:focusCsv(azureRow)},
      {name:'part1.csv',text:focusCsv({...azureRow,BilledCost:'-4.25',EffectiveCost:'-4.11',ContractedCost:'0',ListCost:'0',
        ChargeCategory:'Credit',ChargeDescription:'=1+1'})}
    ];
    const azureBlobs = azureParts.map(part => ({blobName:`finopsdeck/20261001-20261031/${azureRun}/${part.name}`,
      byteCount:Buffer.byteLength(part.text),dataRowCount:1}));
    const azureManifest = JSON.stringify({manifestVersion:'2024-04-01',byteCount:azureBlobs.reduce((sum,part)=>sum+part.byteCount,0),
      blobCount:azureBlobs.length,dataRowCount:2,exportConfig:{exportName:'finopsdeck',
        resourceId:`/subscriptions/${azureSubscription}/providers/Microsoft.CostManagement/exports/finopsdeck`,
        dataVersion:'1.0r2',apiVersion:'2025-03-01',type:'FocusCost',timeFrame:'Custom',granularity:'Daily'},
      deliveryConfig:{partitionData:true,dataOverwriteBehavior:'CreateNewReport',fileFormat:'Csv',compressionMode:'None'},
      runInfo:{executionType:'OnDemand',submittedTime:focusDelivery,runId:azureRun,startDate:'2026-10-01T00:00:00',
        endDate:'2026-10-31T00:00:00Z'},blobs:azureBlobs});
    const azureUpload = (parts = azureParts, manifest = azureManifest) => {
      const upload = new FormData();
      upload.append('manifest',new File([manifest],'manifest.json'));
      for (const part of parts) upload.append('files',new File([part.text],part.name));
      upload.append('complete','on');
      return upload;
    };
    assert.equal((await request(azureImportPath,{authenticated:false})).status,303);
    assert.match(await (await request(importPath)).text(),/href="\/costs\/imports\/azure"/);
    assert.equal((await request(azureImportPath+'?/preview',{body:azureUpload(azureParts.slice(0,1))})).status,422);
    // The origin check can reject the request before Undici finishes streaming multipart data.
    const rejectedAzureBody = new Response(azureUpload());
    assert.equal((await request(azureImportPath+'?/preview',{
      body:await rejectedAzureBody.arrayBuffer(),
      headers:{'content-type':rejectedAzureBody.headers.get('content-type'),origin:'https://unrelated.example'}
    })).status,403);
    const azurePreview = await request(azureImportPath+'?/preview',{body:azureUpload(azureParts.toReversed()),headers:{accept:'text/html'}});
    assert.equal(azurePreview.status,200);
    const azurePreviewHtml = await azurePreview.text();
    assert.match(azurePreviewHtml,/data-azure-focus-preview/);
    assert.match(azurePreviewHtml,/data-azure-focus-currency="USD"/);
    assert.match(azurePreviewHtml,/data-azure-focus-billing-start="2026-10-01T00:00:00Z"/);
    assert.ok(azurePreviewHtml.includes(formatAlertValue('ja','15.2501','USD','money')));
    const azureToken = azurePreviewHtml.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
    assert.ok(azureToken);
    const azureConfirmation = await request(azureImportPath+'?/confirm',{data:{preview:azureToken}});
    assert.equal(azureConfirmation.status,303);
    const azureLocation = new URL(azureConfirmation.headers.get('location'),base);
    const azureId = azureLocation.searchParams.get('batch');
    assert.match(azureId,/^[a-f0-9-]{36}$/);
    const viewAzureBatch = await request(azureLocation.pathname + azureLocation.search);
    assert.equal(viewAzureBatch.status,200);
    const viewAzureHtml = await viewAzureBatch.text();
    assert.match(viewAzureHtml,/id="azure-focus-batch"/);
    assert.doesNotMatch(viewAzureHtml,/data-azure-focus-month-comparison(?:[\s=>])/);
    const compareAzure = azureLocation.pathname + azureLocation.search + '&compare=1';
    assert.equal((await request(compareAzure,{authenticated:false})).status,303);
    const withoutPrevious = await request(compareAzure);
    assert.equal(withoutPrevious.status,200);
    assert.match(await withoutPrevious.text(),/data-azure-focus-month-comparison-state="missing_previous"/);
    const priorAzureRow={...azureRow,BilledCost:'10.125',EffectiveCost:'9',ContractedCost:'11',ListCost:'13',
      BillingPeriodStart:'2026-09-01T00:00:00Z',BillingPeriodEnd:'2026-10-01T00:00:00Z',
      ChargePeriodStart:'2026-09-09T00:00:00Z',ChargePeriodEnd:'2026-09-10T00:00:00Z'};
    const priorAzureParts=[{name:'part0.csv',text:focusCsv(priorAzureRow,
      {...priorAzureRow,BilledCost:'0',EffectiveCost:'0',ContractedCost:'0',ListCost:'0',BillingCurrency:'JPY'})}];
    const priorAzureManifest=JSON.parse(azureManifest);
    const priorAzureRun='ba000000-0000-4000-8000-000000000002';
    priorAzureManifest.runInfo={executionType:'OnDemand',submittedTime:'2026-10-02T12:00:00.000Z',runId:priorAzureRun,
      startDate:'2026-09-01T00:00:00Z',endDate:'2026-09-30T00:00:00Z'};
    priorAzureManifest.blobCount=1;
    priorAzureManifest.byteCount=Buffer.byteLength(priorAzureParts[0].text);
    priorAzureManifest.blobs=[{blobName:`finopsdeck/20260901-20260930/${priorAzureRun}/part0.csv`,
      byteCount:priorAzureManifest.byteCount,dataRowCount:2}];
    const priorAzurePreview=await request(azureImportPath+'?/preview',{
      body:azureUpload(priorAzureParts,JSON.stringify(priorAzureManifest)),headers:{accept:'text/html'}
    });
    assert.equal(priorAzurePreview.status,200);
    const priorAzureToken=(await priorAzurePreview.text()).match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
    assert.ok(priorAzureToken);
    const priorAzureConfirmation=await request(azureImportPath+'?/confirm',{data:{preview:priorAzureToken}});
    assert.equal(priorAzureConfirmation.status,303);
    const priorAzureId=new URL(priorAzureConfirmation.headers.get('location'),base).searchParams.get('batch');
    assert.match(priorAzureId,/^[a-f0-9-]{36}$/);
    const comparedAzure=await request(compareAzure);
    assert.equal(comparedAzure.status,200);
    const comparedAzureHtml=await comparedAzure.text();
    assert.match(comparedAzureHtml,/data-azure-focus-month-comparison-state="ready"/);
    assert.match(comparedAzureHtml,/data-azure-focus-month-comparison-currency="USD"/);
    assert.doesNotMatch(comparedAzureHtml,/data-azure-focus-month-comparison-currency="JPY"/);
    assert.ok(comparedAzureHtml.includes(priorAzureId));
    assert.ok(comparedAzureHtml.includes(formatAlertValue('ja','5.1251','USD','money')));
    for (const axis of ['billed','effective','contracted','list'])
      assert.ok(comparedAzureHtml.includes(`data-azure-focus-month-comparison-axis="${axis}"`));
    assert.equal((await request(azureImportPath+'?/undo',{data:{batchId:priorAzureId}})).status,303);
    assert.match(await (await request(compareAzure)).text(),/data-azure-focus-month-comparison-state="missing_previous"/);
    const azureExport = azureImportPath + '/' + azureId + '/export';
    assert.equal((await request(azureExport,{authenticated:false})).status,303);
    const archivedManifest = await request(azureExport);
    assert.equal(archivedManifest.status,200);
    assert.match(archivedManifest.headers.get('content-disposition'),/filename="manifest\.json"/);
    assert.equal(await archivedManifest.text(),azureManifest);
    const archivedCsv = await request(azureExport+'?part=part0.csv');
    assert.equal(archivedCsv.status,200);
    assert.deepEqual(Buffer.from(await archivedCsv.arrayBuffer()),Buffer.from(azureParts[0].text));
    assert.equal((await request(azureExport+'?part=part1.csv')).status,409);
    const archivedText = await request(azureExport+'?part=part1.csv&format=text');
    assert.equal(archivedText.status,200);
    assert.match(archivedText.headers.get('content-disposition'),/\.txt"/);
    assert.deepEqual(Buffer.from(await archivedText.arrayBuffer()),Buffer.from(azureParts[1].text));
    assert.equal((await request(azureImportPath+'?/preview',{body:azureUpload()})).status,409);
    assert.equal((await request(azureImportPath+'?/undo',{data:{batchId:azureId}})).status,303);
    assert.equal((await request(azureExport)).status,404);
    assert.equal((await request(azureImportPath+'?/confirm',{data:{preview:azureToken}})).status,409);

    const azureNativePath = azureImportPath + '/cost-usage';
    const azureNativeExport = azureNativePath + '/export';
    const saveNativeAzure = async (month,submittedTime,serial,costs,description='Native Azure audit, typed') => {
      const start=month+'-01';
      const next=new Date(start+'T00:00:00Z');
      next.setUTCMonth(next.getUTCMonth()+1);
      const end=next.toISOString().slice(0,10);
      const last=new Date(next.getTime()-86_400_000).toISOString().slice(0,10);
      const run='ba000000-0000-4000-8000-'+String(serial).padStart(12,'0');
      const parts=costs.map((cost,index)=>{
        const line={
          ...azureRow,BilledCost:cost,EffectiveCost:'-0.75',ContractedCost:'2e-4',ListCost:'3.0500',
          BillingCurrency:month==='2025-08'?'JPY':'USD',BillingPeriodStart:start+'T00:00:00Z',
          BillingPeriodEnd:end+'T00:00:00Z',ChargePeriodStart:start+'T01:00:00Z',ChargePeriodEnd:start+'T02:00:00Z',
          ChargeCategory:cost.startsWith('-')?'Credit':'Usage',ChargeDescription:description,
          x_ExportEvidence:'manifest-audit-marker'
        };
        const columns=index===0 ? line : Object.fromEntries(Object.entries(line).toReversed());
        return {name:'native-'+index+'.csv',text:focusCsv(columns)};
      });
      const blobs=parts.map(part=>({blobName:'finopsdeck/'+month.replace('-','')+'/'+run+'/'+part.name,
        byteCount:Buffer.byteLength(part.text),dataRowCount:1}));
      const manifest=JSON.parse(azureManifest);
      manifest.runInfo={executionType:'OnDemand',submittedTime,runId:run,
        startDate:start+'T00:00:00Z',endDate:last+'T00:00:00Z'};
      manifest.byteCount=blobs.reduce((sum,part)=>sum+part.byteCount,0);
      manifest.blobCount=blobs.length;
      manifest.dataRowCount=blobs.length;
      manifest.blobs=blobs;
      const preview=await request(azureImportPath+'?/preview',{
        body:azureUpload(parts.toReversed(),JSON.stringify(manifest)),headers:{accept:'text/html'}
      });
      assert.equal(preview.status,200);
      const previewToken=(await preview.text()).match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
      assert.ok(previewToken);
      const confirmed=await request(azureImportPath+'?/confirm',{data:{preview:previewToken}});
      assert.equal(confirmed.status,303);
      const id=new URL(confirmed.headers.get('location'),base).searchParams.get('batch');
      assert.match(id,/^[a-f0-9-]{36}$/);
      return id;
    };
    const lateAzure=await saveNativeAzure('2025-08','2025-09-05T23:59:59Z',101,['1']);
    const savedAzure=await saveNativeAzure('2025-08','2025-09-06T00:00:00Z',102,['1.000000000000000001','1.000000000000000001']);
    const laterAzure=await saveNativeAzure('2025-09','2025-10-09T00:00:00Z',103,['-2.50000001']);
    const savedAzurePage=await request(azureImportPath+'?batch='+laterAzure);
    assert.equal(savedAzurePage.status,200);
    assert.match(await savedAzurePage.text(),/data-azure-cost-usage/);
    const nativeAzurePicker=await request(azureNativePath+'?anchor='+laterAzure);
    assert.equal(nativeAzurePicker.status,200);
    const nativeAzurePickerHtml=await nativeAzurePicker.text();
    assert.match(nativeAzurePickerHtml,/id="azure-cost-usage-download"/);
    assert.ok(nativeAzurePickerHtml.includes(savedAzure) && nativeAzurePickerHtml.includes(laterAzure));
    assert.ok(!nativeAzurePickerHtml.includes(lateAzure) && !nativeAzurePickerHtml.includes('manifest-audit-marker'));
    const [azureViewer,azureAdmin]=[token(),token()];
    const [azureViewerHash,azureAdminHash]=await Promise.all([digestToken(azureViewer),digestToken(azureAdmin)]);
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('azure-native-viewer','viewer','active','en','UTC','USD',?),
          ('azure-native-admin','admin','active','en','UTC','USD',?)`).bind(observedAt,observedAt),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        VALUES (?1,'azure-native-viewer',?3),(?2,'azure-native-admin',?3)`).bind(azureViewerHash,azureAdminHash,Date.now()+60*60_000)
    ]);
    assert.equal((await request(azureNativePath,{authenticated:false})).status,303);
    assert.equal((await asMember(azureViewer,azureNativePath)).status,403);
    assert.equal((await asMember(azureAdmin,azureNativePath)).status,200);

    const queryAzure=new URLSearchParams([['batch',laterAzure],['batch',savedAzure],['anchor',laterAzure]]);
    const combinedAzureUrl=azureNativeExport+'?'+queryAzure;
    assert.equal((await asMember(azureViewer,combinedAzureUrl)).status,403);
    assert.equal((await request(combinedAzureUrl+'&batch='+savedAzure)).status,400);
    assert.equal((await request(combinedAzureUrl+'&anchor='+savedAzure)).status,400);
    const combinedAzure=await request(combinedAzureUrl);
    assert.equal(combinedAzure.status,200);
    assert.match(combinedAzure.headers.get('content-disposition'),/attachment; filename="[^"]+\.csv"/);
    assert.match(combinedAzure.headers.get('content-type'),/^text\/csv/);
    assert.match(combinedAzure.headers.get('cache-control'),/private.*no-store/);
    assert.equal(combinedAzure.headers.get('x-content-type-options'),'nosniff');
    const combinedAzureCsv=await combinedAzure.text();
    assert.equal(combinedAzureCsv.match(/BilledCost,EffectiveCost/g)?.length,1);
    assert.equal(combinedAzureCsv.match(/1\.000000000000000001/g)?.length,2);
    assert.equal(combinedAzureCsv.match(/"1\.000000000000000001","-0\.75","2e-4","3\.0500","JPY"/g)?.length,2);
    assert.match(combinedAzureCsv,/"-2\.50000001","-0\.75","2e-4","3\.0500","USD"/);
    assert.ok(combinedAzureCsv.indexOf('1.000000000000000001')<combinedAzureCsv.indexOf('-2.50000001'));
    assert.match(combinedAzureCsv,/x_ExportEvidence/);
    assert.match(combinedAzureCsv,/"Native Azure audit, typed"/);

    const revisedAzure=await saveNativeAzure('2025-08','2025-09-08T00:00:00Z',104,['6']);
    assert.equal((await request(combinedAzureUrl)).status,409);
    assert.equal((await request(azureImportPath+'?/undo',{data:{batchId:revisedAzure}})).status,303);
    assert.equal(await (await request(combinedAzureUrl)).text(),combinedAzureCsv);
    const unsafeNative=await saveNativeAzure('2025-07','2025-08-06T00:00:00Z',105,['1'],'=synthetic marker');
    assert.equal((await request(azureNativeExport+'?batch='+unsafeNative)).status,409);
    assert.equal((await request(azureNativeExport+'?batch='+lateAzure)).status,409);

    const awsImportPath = importPath + '/aws';
    const awsExec = '0c030000-0000-4000-8000-000000000001';
    const awsLine = {
      BilledCost:'9847.00000075',EffectiveCost:'9820.0001',ContractedCost:'9850',ListCost:'9900',
      BillingPeriodStart:'2026-10-01T00:00:00Z',BillingPeriodEnd:'2026-11-01T00:00:00Z',
      ChargePeriodStart:'2026-10-01T00:00:00Z',ChargePeriodEnd:'2026-10-02T00:00:00Z',
      BillingAccountId:'123456789012',BillingAccountType:'Management Account',SubAccountId:'123456789013',
      BillingCurrency:'USD',InvoiceId:'synthetic-aws-invoice',InvoiceIssuerName:'Synthetic AWS Issuer',ChargeCategory:'Usage',ChargeClass:'',
      ServiceName:'Amazon EC2',ResourceId:'i-fixture',CapacityReservationStatus:'',x_ServiceCode:'AmazonEC2'
    };
    const zeroAws = {...awsLine,InvoiceId:'synthetic-aws-zero',BillingCurrency:'JPY',BilledCost:'0',EffectiveCost:'0',ContractedCost:'0',ListCost:'0'};
    const unknownIssuerAws = {...awsLine,InvoiceId:'synthetic-aws-issuer-unknown',InvoiceIssuerName:'',BillingCurrency:'EUR',BilledCost:'1.25'};
    const sharedInvoiceIdAws = {...unknownIssuerAws,InvoiceId:'synthetic-aws-shared-invoice-id',InvoiceIssuerName:awsLine.InvoiceIssuerName};
    const awsParts = [
      {name:'billing-00001.csv.gz',text:focusCsv(awsLine,zeroAws)},
      {name:'billing-00002.csv.gz',text:focusCsv(
        {...awsLine,BilledCost:'-4.25',EffectiveCost:'-4.11',ContractedCost:'0',ListCost:'0',
          ChargeCategory:'Credit',ResourceId:'=1+1'},
        {...awsLine,BilledCost:'1.000000000000000001',ChargeCategory:'Tax'})},
      {name:'billing-00003.csv.gz',text:focusCsv(unknownIssuerAws,sharedInvoiceIdAws,
        {...sharedInvoiceIdAws,InvoiceIssuerName:'Separate Synthetic AWS Issuer'})}
    ].map(part => ({...part,gzip:gzipSync(part.text)}));
    const namedPart = awsParts[2];
    const header = Buffer.from(namedPart.gzip.subarray(0,10));
    header[3] = 8;
    namedPart.gzip = Buffer.concat([header,Buffer.from('archived-notes.txt\0'),namedPart.gzip.subarray(10)]);
    const awsManifest = '\uFEFF' + JSON.stringify({executionId:awsExec,
      exportArn:'arn:aws:bcm-data-exports:us-east-1:111122223333:export/billing-12345678-1234-1234-1234-123456789012',
      columns:Object.keys(awsLine).map(name => ({name,type:name.endsWith('Cost') ? 'double' : name.includes('Period') ? 'timestamp_milliseconds' : 'string'})),
      dataFiles:awsParts.map(part => `s3://billing-fixture/prefix/billing/data/BILLING_PERIOD=2026-10/${part.name}`),
      additionalOutputFiles:[],additionalInfo:{rowCount:7}
    }) + '\r\n';
    function awsUpload(parts = awsParts,complete = true) {
      const upload = new FormData();
      upload.append('manifest',new File([awsManifest],'billing-Manifest.json'));
      for (const part of parts) upload.append('files',new File([part.gzip],part.name));
      if (complete) upload.append('complete','yes');
      return upload;
    }
    assert.equal((await request(awsImportPath,{authenticated:false})).status,303);
    assert.match(await (await request(awsImportPath)).text(),/id="aws-focus-upload"/);
    assert.match(await (await request(importPath)).text(),/href="\/costs\/imports\/aws"/);
    assert.equal((await request(awsImportPath+'?/preview',{body:awsUpload(awsParts,false)})).status,400);
    assert.equal((await request(awsImportPath+'?/preview',{body:awsUpload(),headers:{origin:'https://unrelated.example'}})).status,403);
    assert.equal((await request(awsImportPath+'?/preview',{body:awsUpload(awsParts.slice(0,1))})).status,422);
    const oversizedAws = {...awsParts[0],gzip:gzipSync('x'.repeat(256 * 1024 + 1))};
    assert.equal((await request(awsImportPath+'?/preview',{body:awsUpload([oversizedAws,awsParts[1]])})).status,413);
    const trailingMember = {...awsParts[0],gzip:Buffer.concat([gzipSync(''),awsParts[0].gzip])};
    assert.equal((await request(awsImportPath+'?/preview',{body:awsUpload([trailingMember,...awsParts.slice(1)])})).status,422);
    const awsPreview = await request(awsImportPath+'?/preview',{body:awsUpload(awsParts.toReversed()),headers:{accept:'text/html'}});
    assert.equal(awsPreview.status,200);
    assert.match(awsPreview.headers.get('cache-control'),/no-store/);
    const awsPreviewHtml = await awsPreview.text();
    assert.match(awsPreviewHtml,/data-aws-focus-preview/);
    assert.match(awsPreviewHtml,/data-aws-focus-currency="USD"/);
    assert.match(awsPreviewHtml,/data-aws-focus-currency="JPY"/);
    assert.match(awsPreviewHtml,/data-aws-focus-billing-account="123456789012"/);
    assert.ok(awsPreviewHtml.includes(formatNumber('ja','9843.75000075',{maximumFractionDigits:8})));
    const awsToken = awsPreviewHtml.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
    assert.ok(awsToken);
    assert.doesNotMatch(await (await request(awsImportPath)).text(),/synthetic-aws-invoice/);
    const awsConfirmation = await request(awsImportPath+'?/confirm',{data:{preview:awsToken}});
    assert.equal(awsConfirmation.status,303);
    const awsLocation = new URL(awsConfirmation.headers.get('location'),base);
    const awsId = awsLocation.searchParams.get('batch');
    assert.match(awsId,/^[a-f0-9-]{36}$/);
    const awsDetailPath = awsLocation.pathname + awsLocation.search;
    assert.match(await (await request(awsDetailPath)).text(),/data-aws-focus-batch/);
    assert.doesNotMatch(await (await request('/costs')).text(),/synthetic-aws-invoice/);
    const awsExport = awsImportPath + '/' + awsId + '/export';
    assert.equal((await request(awsExport,{authenticated:false})).status,303);
    const archivedAwsManifest = await request(awsExport);
    assert.equal(archivedAwsManifest.status,200);
    assert.deepEqual(Buffer.from(await archivedAwsManifest.arrayBuffer()),Buffer.from(awsManifest));
    const archivedAwsGzip = await request(awsExport+'?part='+awsParts[0].name);
    assert.equal(archivedAwsGzip.status,200);
    assert.equal(archivedAwsGzip.headers.get('content-type'),'application/gzip');
    assert.deepEqual(Buffer.from(await archivedAwsGzip.arrayBuffer()),awsParts[0].gzip);
    assert.equal((await request(awsExport+'?part='+awsParts[1].name)).status,409);
    assert.equal((await request(awsExport+'?part='+namedPart.name)).status,409);
    const archivedAwsText = await request(awsExport+'?part='+awsParts[1].name+'&format=text');
    assert.equal(archivedAwsText.status,200);
    assert.match(archivedAwsText.headers.get('content-disposition'),/\.txt"/);
    assert.deepEqual(Buffer.from(await archivedAwsText.arrayBuffer()),Buffer.from(awsParts[1].text));
    assert.equal((await request(awsExport+'?part='+awsParts[0].name+'&part='+awsParts[1].name)).status,400);
    assert.equal((await request(awsImportPath+'?/preview',{body:awsUpload()})).status,409);
    const awsReplay = await request(awsImportPath+'?/confirm',{data:{preview:awsToken}});
    assert.equal(awsReplay.status,303);
    assert.equal(awsReplay.headers.get('location'),awsConfirmation.headers.get('location'));

    const awsCostUsage = awsImportPath+'/cost-usage';
    const costUsageCsvPath = awsCostUsage+'/export';
    async function saveAwsCostUsage(month,nextMonth,executionId,lines,exportArn = JSON.parse(awsManifest.slice(1)).exportArn) {
      const period = {BillingPeriodStart:month+'-01T00:00:00Z',BillingPeriodEnd:nextMonth+'-01T00:00:00Z',
        ChargePeriodStart:month+'-01T00:00:00Z',ChargePeriodEnd:month+'-02T00:00:00Z'};
      const rows = lines.map(fields => ({...awsLine,...period,BillingAccountName:'Synthetic payer',
        ChargeDescription:'個別の合成明細',PricingQuantity:'2e+2',PricingUnit:'Hours',ProviderName:'AWS',PublisherName:'AWS',
        ServiceCategory:'Compute',...fields}));
      const name = 'billing-00001.csv.gz';
      const manifest = JSON.stringify({exportArn,executionId,columns:Object.keys(rows[0]).map(name=>({name,
        type:name.endsWith('Cost') || name === 'PricingQuantity' ? 'double' : name.includes('Period') ? 'timestamp_milliseconds' : 'string'})),
        dataFiles:[`s3://billing-fixture/prefix/billing/data/BILLING_PERIOD=${month}/${name}`],additionalInfo:{rowCount:rows.length}});
      const upload = new FormData();
      upload.append('manifest',new File([manifest],'billing-Manifest.json'));
      upload.append('files',new File([gzipSync(focusCsv(...rows))],name));
      upload.append('complete','yes');
      const preview = await request(awsImportPath+'?/preview',{body:upload,headers:{accept:'text/html'}});
      assert.equal(preview.status,200);
      const token = (await preview.text()).match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
      assert.ok(token);
      const confirmed = await request(awsImportPath+'?/confirm',{data:{preview:token}});
      assert.equal(confirmed.status,303);
      return new URL(confirmed.headers.get('location'),base).searchParams.get('batch');
    }
    const carriedAmount = '9007199254740993.000000000000000001';
    const augustId = await saveAwsCostUsage('2026-08','2026-09','focus-august',[
      {BilledCost:carriedAmount},{BilledCost:carriedAmount}
    ]);
    const septemberId = await saveAwsCostUsage('2026-09','2026-10','focus-september',[
      {BilledCost:'0',EffectiveCost:'0',ContractedCost:'0',ListCost:'0',BillingCurrency:'JPY',ChargeCategory:'Tax',PricingQuantity:'',PricingUnit:''},
      {BilledCost:'-1.125',ChargeCategory:'Credit',ChargeClass:'Correction',
        ChargePeriodStart:'2026-08-01T00:00:00Z',ChargePeriodEnd:'2026-08-02T00:00:00Z'}
    ]);
    const paramsForUsage = (...ids) => '?' + new URLSearchParams(ids.map(id=>['batch',id]));
    const selectedUsage = paramsForUsage(septemberId,augustId);
    const selectedUsagePreview = awsCostUsage+selectedUsage;
    assert.equal((await request(selectedUsagePreview,{authenticated:false})).status,303);
    assert.equal((await request(costUsageCsvPath+selectedUsage,{authenticated:false})).status,303);
    for (const [params,status] of [['',400],[paramsForUsage(augustId,augustId),400],[paramsForUsage(awsId),409],
      [paramsForUsage(awsId,augustId,septemberId,awsId),413]]) {
      assert.equal((await request(costUsageCsvPath+params)).status,status);
    }
    assert.match(await (await request(awsDetailPath)).text(),/\/costs\/imports\/aws\/cost-usage\?anchor=/);
    assert.doesNotMatch(await (await request(awsCostUsage+'?anchor='+augustId)).text(),/data-aws-cost-usage-export-download/);
    const usagePreview = await request(selectedUsagePreview);
    assert.equal(usagePreview.status,200);
    assert.match(usagePreview.headers.get('cache-control'),/no-store/);
    assert.equal(usagePreview.headers.get('x-fixture-aws-cost-usage-upstream-requests'),'0');
    const usageHtml = await usagePreview.text();
    assert.match(usageHtml,/data-aws-cost-usage-export-state="ready"/);
    assert.match(usageHtml,/data-aws-cost-usage-export-download/);
    assert.doesNotMatch(usageHtml,/個別の合成明細/);
    const exportedUsage = await request(costUsageCsvPath+selectedUsage);
    assert.equal(exportedUsage.status,200);
    assert.match(exportedUsage.headers.get('content-disposition'),/finopsdeck-aws-focus-1\.2-cost-and-usage\.csv/);
    assert.match(exportedUsage.headers.get('cache-control'),/no-store/);
    assert.equal(exportedUsage.headers.get('x-content-type-options'),'nosniff');
    assert.equal(exportedUsage.headers.get('x-fixture-aws-cost-usage-upstream-requests'),'0');
    const usageCsv = await exportedUsage.text();
    assert.equal(usageCsv.split('BilledCost').length,2);
    assert.equal(usageCsv.split(carriedAmount).length,3);
    assert.ok(usageCsv.indexOf('2026-08-01T00:00:00Z') < usageCsv.indexOf('2026-09-01T00:00:00Z'));
    for (const cell of ['個別の合成明細','2E2','JPY','-1.125','Correction']) assert.ok(usageCsv.includes(cell));
    assert.equal(await (await request(costUsageCsvPath+paramsForUsage(augustId,septemberId))).text(),usageCsv);
    const awsComparePath = awsCostUsage+'?/compareMonths&preview=0&batch='+septemberId+'&batch='+augustId;
    const {exportArn:comparisonArn} = JSON.parse(awsManifest.slice(1));
    const awsQuery = 'SELECT BillingAccountId, BillingCurrency, BilledCost FROM FOCUS_1_2_AWS';
    function comparisonEvidence(olderStart='2026-09-01T00:00:00Z',statement=awsQuery) {
      const args = new FormData();
      for (const id of [augustId,septemberId]) args.append('batch',id);
      for (const [id,createdAt,query] of [
        ['focus-september','2026-10-01T02:15:00+00:00',statement],['focus-august',olderStart,awsQuery]
      ]) {
        const data = {ExecutionId:id,ExecutionStatus:{
          CreatedAt:createdAt,CompletedAt:'2026-10-02T00:00:00Z',StatusCode:'DELIVERY_SUCCESS'
        },Export:{ExportArn:comparisonArn,DataQuery:{QueryStatement:query,TableConfigurations:{}}}};
        args.append('execution',new File([JSON.stringify(data)],'execution.json',{type:'application/json'}));
      }
      return args;
    }
    // Auth and origin rejection can end the connection before Undici finishes a multipart stream.
    // Send those same multipart bytes together with the headers so the rejection is observable.
    const rejectedBody = new Response(comparisonEvidence());
    const rejectedUpload = {
      body: await rejectedBody.arrayBuffer(),
      headers: { 'content-type': rejectedBody.headers.get('content-type'), accept: 'text/html' }
    };
    assert.equal((await request(awsComparePath,{...rejectedUpload,authenticated:false})).status,303);
    assert.equal((await request(awsComparePath,{
      ...rejectedUpload,headers:{...rejectedUpload.headers,origin:'https://unrelated.example'}
    })).status,403);
    const awsComparison = await request(awsComparePath,{body:comparisonEvidence(),headers:{accept:'text/html'}});
    assert.equal(awsComparison.status,200);
    assert.match(awsComparison.headers.get('cache-control'),/no-store/);
    assert.equal(awsComparison.headers.get('x-fixture-aws-cost-usage-upstream-requests'),'0');
    const awsComparisonHtml = await awsComparison.text();
    assert.match(awsComparisonHtml,/data-aws-focus-month-comparison-state="ready"/);
    assert.doesNotMatch(awsComparisonHtml,/SELECT BillingAccountId/);
    assert.ok(awsComparisonHtml.includes(formatNumber('ja','-18014398509481987.125000000000000002',{maximumFractionDigits:18})));
    const openAwsComparison = await request(awsComparePath,{
      body:comparisonEvidence('2026-08-31T23:59:59Z'),headers:{accept:'text/html'}
    });
    assert.equal(openAwsComparison.status,422);
    assert.match(await openAwsComparison.text(),/data-aws-focus-month-comparison-state="invalid"/);

    assert.equal((await request(awsImportPath+'?/undo',{data:{batchId:augustId}})).status,303);
    assert.equal((await request(costUsageCsvPath+selectedUsage)).status,409);
    assert.match(await (await request(selectedUsagePreview)).text(),/data-aws-cost-usage-export-state="invalid"/);
    assert.equal((await request(awsImportPath+'?/undo',{data:{batchId:septemberId}})).status,303);

    const awsInvoiceDetail = {
      ...earlierFocusSample,BillingAccountId:awsLine.BillingAccountId,InvoiceIssuerName:awsLine.InvoiceIssuerName,
      InvoiceId:awsLine.InvoiceId,ReferenceInvoiceId:awsLine.InvoiceId,InvoiceDetailId:'aws-usage',
      BilledCost:'9842.750000750000000002',ChargeCategory:'Usage'
    };
    const awsInvoiceLine = (line,detailId,billedCost) => ({
      ...awsInvoiceDetail,InvoiceId:line.InvoiceId,ReferenceInvoiceId:line.InvoiceId,InvoiceDetailId:detailId,
      BillingCurrency:line.BillingCurrency,BilledCost:billedCost
    });
    const invoicePaginationRows = Array.from({length:23},(_,index) => {
      const invoiceId = 'synthetic-aws-zz-' + String(index+1).padStart(2,'0');
      return {...awsInvoiceDetail,InvoiceId:invoiceId,ReferenceInvoiceId:invoiceId,BilledCost:'0'};
    });
    const awsInvoiceCsv = (usage) => focusCsv(usage,
      {...awsInvoiceDetail,InvoiceDetailId:'aws-tax',BilledCost:'1',ChargeCategory:'Tax'},
      awsInvoiceLine(zeroAws,'aws-zero','0'),
      awsInvoiceLine(unknownIssuerAws,'aws-unknown-issuer','1.25'),
      awsInvoiceLine(sharedInvoiceIdAws,'aws-shared-invoice-id','1.25'),
      ...invoicePaginationRows.toReversed());
    const awsInvoiceId = await importFocus(awsInvoiceCsv(awsInvoiceDetail));
    const differentPayerInvoiceId = await importFocus(focusCsv({...awsInvoiceDetail,BillingAccountId:awsLine.SubAccountId}));
    const differentPeriodInvoiceId = await importFocus(focusCsv({...awsInvoiceDetail,
      BillingPeriodStart:'2026-10-01T00:00:01Z'}));
    const awsReconcilePath = awsImportPath + '/' + awsId + '/reconcile';
    const reconciliationUrl = (invoiceId) => awsReconcilePath + '?invoice=' + invoiceId;
    const selectedReconciliation = reconciliationUrl(awsInvoiceId);
    const guestReconciliation = await request(selectedReconciliation,{authenticated:false});
    assert.equal(guestReconciliation.status,303);
    assert.equal(guestReconciliation.headers.get('location'),'/login');
    const absentImportId = '13000000-0000-4000-8000-000000000001';
    for (const [path,status] of [
      [awsReconcilePath,400],[reconciliationUrl('invalid'),400],[selectedReconciliation+'&invoice='+awsInvoiceId,400],
      [awsImportPath+'/invalid/reconcile?invoice='+awsInvoiceId,404],
      [awsImportPath+'/'+absentImportId+'/reconcile?invoice='+awsInvoiceId,409],[reconciliationUrl(absentImportId),409]
    ]) {
      assert.equal((await request(path)).status,status,path);
    }

    const snapshotReconciliationSources = async () => {
      const tables = await DB.batch([
        DB.prepare('SELECT * FROM aws_focus_batches ORDER BY id'),
        DB.prepare('SELECT * FROM focus_invoice_batches ORDER BY id'),
        DB.prepare('SELECT * FROM focus_invoice_scopes ORDER BY scope_key'),
        DB.prepare('SELECT * FROM cost_records ORDER BY connection_id,source_record_key')
      ]);
      return tables.map(table => table.results);
    };
    const beforeReconciliation = await snapshotReconciliationSources();
    const archiveHtml = await (await request(awsDetailPath)).text();
    const compareLink = archiveHtml.match(new RegExp(`href="(${focusPath}\\?compareAws=${awsId}(?:#[^"]*)?)"`))?.[1];
    assert.ok(compareLink);
    const pickerHtml = await (await request(compareLink)).text();
    assert.match(pickerHtml,new RegExp(`href="${awsReconcilePath}\\?invoice=${awsInvoiceId}"`));

    const reconciliationRows = html => html.match(/<tr\b[^>]*\bdata-aws-invoice-row\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
    async function checkAwsReconciliation() {
      const reconciliation = await request(selectedReconciliation);
      assert.equal(reconciliation.status,200);
      assert.match(reconciliation.headers.get('cache-control'),/no-store/);
      assert.equal(reconciliation.headers.get('x-fixture-aws-reconciliation-upstream-requests'),'0');
      const html = await reconciliation.text();
      assert.match(html,/data-aws-invoice-reconciliation/);
      const rows = reconciliationRows(html);
      assert.equal(rows.length,25);
      const invoiceRow = (invoice) => {
        const row = rows.find(entry => entry.includes(invoice));
        assert.ok(row,invoice);
        return row;
      };
      const usd = invoiceRow(awsLine.InvoiceId);
      assert.match(usd,/data-reconcile-state="different"/);
      const values = [...usd.matchAll(/<bdi>([^<]*)<\/bdi>/g)].map(match => match[1]);
      for (const amount of ['9843.750000750000000001','9843.750000750000000002','1.000000000000000001',
        '-0.000000000000000001','0.000000000000000001']) {
        assert.ok(values.includes(formatAlertValue('ja',amount,'USD','money')),amount);
      }
      assert.match(invoiceRow(zeroAws.InvoiceId),/data-reconcile-state="matched"/);
      assert.match(invoiceRow(unknownIssuerAws.InvoiceId),/data-reconcile-state="identityUnknown"/);
      assert.match(invoiceRow(sharedInvoiceIdAws.InvoiceId),/data-reconcile-state="matched"/);
      assert.match(rows.at(-1),/>synthetic-aws-zz-21</);
      return html;
    }
    const firstReconciliationPage = await checkAwsReconciliation();
    const nextReconciliationPage = [...firstReconciliationPage.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)]
      .map(([,href]) => new URL(href.replaceAll('&amp;','&'),base))
      .find(url => url.pathname === awsReconcilePath && url.searchParams.get('page') === '2');
    assert.ok(nextReconciliationPage);
    assert.deepEqual(nextReconciliationPage.searchParams.getAll('invoice'),[awsInvoiceId]);
    const secondReconciliation = await request(nextReconciliationPage.pathname + nextReconciliationPage.search);
    assert.equal(secondReconciliation.status,200);
    const lastRows = reconciliationRows(await secondReconciliation.text());
    assert.equal(lastRows.length,2);
    assert.match(lastRows[0],/>synthetic-aws-zz-22</);
    assert.match(lastRows[1],/>synthetic-aws-zz-23</);
    const clippedReconciliation = await request(selectedReconciliation+'&page=9999');
    assert.equal(clippedReconciliation.status,200);
    assert.deepEqual(reconciliationRows(await clippedReconciliation.text()),lastRows);
    for (const differentScope of [differentPayerInvoiceId,differentPeriodInvoiceId]) {
      const response = await request(reconciliationUrl(differentScope));
      assert.equal(response.status,200);
      const scopeHtml = await response.text();
      assert.match(scopeHtml,/<section\b(?=[^>]*\bdata-aws-invoice-reconciliation\b)[^>]*\bdata-reconcile-state="scope"/);
      assert.doesNotMatch(scopeHtml,/\bdata-aws-invoice-row\b/);
    }
    assert.deepEqual(await snapshotReconciliationSources(),beforeReconciliation);

    const archivedAwsReport = await DB.prepare('SELECT report FROM aws_focus_batches WHERE id=?').bind(awsId).first('report');
    const legacyAwsReport = JSON.parse(archivedAwsReport);
    delete legacyAwsReport.invoiceEvidenceVersion;
    for (const row of legacyAwsReport.rows) delete row.invoiceIssuerName;
    await DB.prepare('UPDATE aws_focus_batches SET report=? WHERE id=?').bind(JSON.stringify(legacyAwsReport),awsId).run();
    const beforeLegacyReconciliation = await snapshotReconciliationSources();
    await checkAwsReconciliation();
    assert.deepEqual(await snapshotReconciliationSources(),beforeLegacyReconciliation);

    const replacementAwsInvoiceId = await importFocus(awsInvoiceCsv({...awsInvoiceDetail,BilledCost:'9842.75'}),
      new Date(Date.now()-30_000).toISOString());
    assert.equal((await request(selectedReconciliation)).status,409);
    assert.equal((await request(reconciliationUrl(replacementAwsInvoiceId))).status,200);
    assert.equal((await request(focusPath+'?/undo',{data:{batchId:replacementAwsInvoiceId}})).status,303);
    assert.equal((await request(reconciliationUrl(replacementAwsInvoiceId))).status,409);
    assert.equal((await request(selectedReconciliation)).status,200);

    assert.equal((await request(awsImportPath+'?/undo',{data:{batchId:awsId}})).status,303);
    assert.equal((await request(selectedReconciliation)).status,409);
    assert.equal((await request(awsExport)).status,404);
    assert.doesNotMatch(await (await request(awsDetailPath)).text(),/synthetic-aws-invoice/);
    assert.equal((await request(awsImportPath+'?/confirm',{data:{preview:awsToken}})).status,409);

    const googleImportPath = importPath + '/google-cloud';
    const googleImportPage = await request(googleImportPath);
    assert.equal(googleImportPage.status,200);
    assert.match(await googleImportPage.text(),/id="gcp-billing-upload"/);
    assert.equal((await request(googleImportPath,{authenticated:false})).status,303);
    assert.match(await (await request(importPath)).text(),/href="\/costs\/imports\/google-cloud"/);
    const googleRow = {
      billing_account_id:'123456-ABCDEF-123456',invoice:{month:'202610'},currency:'USD',cost_type:'regular',
      usage_start_time:'2026-09-30 23:00:00.000001 UTC',usage_end_time:'2026-10-01T00:00:00Z',
      export_time:'2026-10-08T01:02:03.123456Z',service:{id:'SYNTHETIC',description:'Synthetic Compute'},sku:{id:'SYNTHETIC-SKU'},
      project:{id:'synthetic-project'},cost:19.5001,credits:[{amount:-4.25}]
    };
    const googleParts = [
      {name:'cost-000000000000.json',text:'\uFEFF'+JSON.stringify(googleRow)+'\r\n'},
      {name:'cost-000000000001.json',text:JSON.stringify({...googleRow,cost_type:'tax',cost:0,credits:[],project:null})+'\n'},
      {name:'cost-000000000002.json',text:''}
    ];
    const googleUpload = (parts = googleParts,account = googleRow.billing_account_id,expectedRows = '2') => {
      const upload = new FormData();
      upload.append('accountId',account);
      upload.append('invoiceMonth','2026-10');
      upload.append('expectedRows',expectedRows);
      upload.append('capturedAt','2026-11-05T00:00:00Z');
      upload.append('complete','on');
      for (const part of parts) upload.append('files',new File([part.text],part.name));
      return upload;
    };
    assert.equal((await request(googleImportPath+'?/preview',{body:googleUpload(googleParts.slice(0,1))})).status,422);
    assert.equal((await request(googleImportPath+'?/preview',{body:googleUpload(googleParts,'123456-ABCDEF-123457')})).status,422);
    assert.equal((await request(googleImportPath+'?/preview',{body:googleUpload([{name:'oversize.json',text:'x'.repeat(393217)}])})).status,413);
    assert.equal((await request(googleImportPath+'?/preview',{body:googleUpload(),headers:{origin:'https://unrelated.example'}})).status,403);
    const googlePreview = await request(googleImportPath+'?/preview',{body:googleUpload(),headers:{accept:'text/html'}});
    assert.equal(googlePreview.status,200);
    const googlePreviewHtml = await googlePreview.text();
    assert.match(googlePreviewHtml,/data-gcp-billing-preview/);
    assert.match(googlePreviewHtml,/data-gcp-billing-currency="USD"/);
    assert.ok(googlePreviewHtml.includes(formatAlertValue('ja','15.2501','USD','money')));
    const googleToken = googlePreviewHtml.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
    assert.ok(googleToken);
    const googleConfirmation = await request(googleImportPath+'?/confirm',{data:{preview:googleToken}});
    assert.equal(googleConfirmation.status,303);
    const googleLocation = new URL(googleConfirmation.headers.get('location'),base);
    const googleBatchId = googleLocation.searchParams.get('batch');
    assert.match(googleBatchId,/^[a-f0-9-]{36}$/);
    assert.match(await (await request(googleLocation.pathname + googleLocation.search)).text(),/id="gcp-billing-batch"/);
    const googleExport = googleImportPath + '/' + googleBatchId + '/export?part=' + googleParts[0].name;
    assert.equal((await request(googleExport,{authenticated:false})).status,303);
    assert.equal((await request(googleExport+'&part=another.json')).status,400);
    const googleArchivedPart = await request(googleExport);
    assert.equal(googleArchivedPart.status,200);
    assert.match(googleArchivedPart.headers.get('content-disposition'),/attachment;.*cost-000000000000\.json/);
    assert.equal(googleArchivedPart.headers.get('x-content-type-options'),'nosniff');
    assert.deepEqual(Buffer.from(await googleArchivedPart.arrayBuffer()),Buffer.from(googleParts[0].text));
    const emptyGooglePart = await request(googleExport.replace(googleParts[0].name,googleParts[2].name));
    assert.equal(emptyGooglePart.status,200);
    assert.equal((await emptyGooglePart.arrayBuffer()).byteLength,0);
    assert.equal((await request(googleExport+'-absent.json')).status,404);
    assert.equal((await request(googleImportPath+'?/preview',{body:googleUpload(googleParts.toReversed())})).status,409);
    assert.equal((await request(googleImportPath+'?/undo',{data:{batchId:googleBatchId}})).status,303);
    assert.equal((await request(googleExport)).status,404);

    const boundaryAccount = '123456-ABCDEF-123458';
    const boundaryRows = Array.from({length:1000},(_,index) => {
      const row = {...googleRow,billing_account_id:boundaryAccount,service:undefined,sku:undefined,
        project:{id:'synthetic-project-'+index},cost:index+0.25,credits:[{amount:-0.25}],labels:[{key:'fixture',value:''}]};
      row.labels[0].value = 'x'.repeat(392-JSON.stringify(row).length);
      return JSON.stringify(row);
    }).join('\n')+'\n';
    assert.equal(Buffer.byteLength(boundaryRows),393000);
    const boundaryPreview = await request(googleImportPath+'?/preview',{
      body:googleUpload([{name:'limit.ndjson',text:boundaryRows}],boundaryAccount,'1000'),headers:{accept:'text/html'}
    });
    assert.equal(boundaryPreview.status,200);
    const boundaryHtml = await boundaryPreview.text();
    assert.ok(boundaryHtml.includes(formatAlertValue('ja','499500','USD','money')));
    const boundaryToken = boundaryHtml.match(/name="preview"[^>]*value="([A-Za-z0-9_.-]+)"/)?.[1];
    assert.ok(boundaryToken);
    const boundaryConfirmation = await request(googleImportPath+'?/confirm',{data:{preview:boundaryToken}});
    assert.equal(boundaryConfirmation.status,303);
    const boundaryBatch = new URL(boundaryConfirmation.headers.get('location'),base);
    boundaryBatch.searchParams.set('page','20');
    const finalGooglePage = await request(boundaryBatch.pathname + boundaryBatch.search);
    assert.equal(finalGooglePage.status,200);
    const finalGoogleHtml = await finalGooglePage.text();
    assert.match(finalGoogleHtml,/synthetic-project-999/);
    assert.doesNotMatch(finalGoogleHtml,/synthetic-project-949/);

    const issued = await request('/settings?/createToken', {
      data: { label: 'Worker integration', days: '1' },
      headers: { 'x-sveltekit-action': 'true', accept: 'application/json' }
    });
    assert.equal(issued.status, 200);
    const actionResult = await issued.json();
    assert.equal(actionResult.type, 'success');
    const responseValues = JSON.parse(actionResult.data);
    const readToken = responseValues[responseValues[0].token];
    assert.match(readToken, /^[A-Za-z0-9_-]{43}$/);

    const bearer = { authorization: 'Bearer ' + readToken };
    const contractFixture = join(directory,'renewal-invoice.sql');
    const contractProject = 'd0000000-0000-4000-8000-000000000003';
    await writeFile(contractFixture,`
      INSERT INTO projects(id,name) VALUES ('${contractProject}','zz Retained contract project');
      WITH RECURSIVE position(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM position WHERE i < 250)
      INSERT INTO projects(id,name) SELECT 'contract-project-' || i,'aa Contract project ' || i FROM position;
      INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
        billing_period_start,billing_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('${costConnection}','fixture-renewal','anthropic/1','provider_api','fixture','USD','${monthStart}','${monthEnd}',
        '13.75','anthropic.contract_invoice','billing_cycle','account','complete','${observedAt}');
    `);
    await executeFixtureSql(contractFixture);
    const contractPath = '/costs/contracts';
    assert.equal((await request(contractPath,{authenticated:false})).status,303);
    assert.match(await (await request(contractPath)).text(),/id="create-contract"/);
    const contractInput = {name:'Renewal fixture',amount:'13.75',currency:'USD',cadence:'monthly',
      startsOn:fxDate,endsOn:'',firstRenewalOn:fxDate,taxTreatment:'included',taxAmount:'',projectId:contractProject,
      connectionId:costConnection,url:'https://example.com/contract'};
    assert.equal((await request(contractPath+'?/create',{data:{...contractInput,url:'http://example.com'}})).status,400);
    const newContract = await request(contractPath+'?/create',{data:contractInput});
    assert.equal(newContract.status,303);
    const contractDetail = newContract.headers.get('location');
    assert.match(contractDetail,/^\/costs\/contracts\/[a-f0-9-]{36}$/);
    const matchPage = await (await request(contractDetail)).text();
    assert.match(matchPage,/name="revision" value="1"/);
    assert.ok(matchPage.includes('zz Retained contract project'));
    const choice = matchPage.match(/<option value="([^"]*)">[^<]*fixture-renewal<\/option>/)?.[1];
    assert.ok(choice);
    const match = choice.replaceAll('&quot;','"').replaceAll('&#34;','"').replaceAll('&amp;','&');
    assert.equal(JSON.parse(match)[0],'fixture-renewal');
    const beforeLink = (await (await request('/api/v1/fixed-costs')).json()).data;
    assert.equal(beforeLink.rows[0].state,'scheduled');
    assert.equal(beforeLink.totals[0].scheduled.amount,'13.75');
    const submittedLink = {revision:'1',renewalOn:fxDate,match};
    assert.equal((await request(contractDetail+'?/link',{data:{...submittedLink,match:JSON.stringify(['fixture-renewal','A'.repeat(43)])}})).status,409);
    const linked = await request(contractDetail+'?/link',{data:submittedLink});
    assert.equal(linked.status,200);
    const fixedPath = '/api/v1/fixed-costs';
    assert.equal((await request(fixedPath,{authenticated:false})).status,401);
    const fixed = (await (await request(fixedPath,{authenticated:false,headers:bearer})).json()).data;
    assert.equal(fixed.rows[0].state,'billed');
    assert.equal(fixed.totals[0].billed.amount,'13.75');
    assert.equal(fixed.totals[0].scheduled.amount,'0');
    assert.equal(JSON.stringify(fixed).includes(contractInput.url),false);
    const fixedMcp = await request('/mcp',{authenticated:false,
      headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:19,method:'tools/call',params:{name:'get_fixed_costs',arguments:{}}})});
    assert.equal(fixedMcp.status,200);
    assert.deepEqual((await fixedMcp.json()).result.structuredContent.data,fixed);
    const archived = await request(contractDetail+'?/archive',{data:{revision:'2'}});
    assert.equal(archived.status,200);
    assert.match(await archived.text(),/action="\?\/unlink/);
    assert.deepEqual((await (await request(fixedPath)).json()).data,fixed);
    const changesPath = '/api/v1/cost-changes?provider=anthropic&period=day';
    const comparisonApi = await request(changesPath,{authenticated:false,headers:bearer});
    assert.equal(comparisonApi.status,200);
    const comparisonData = (await comparisonApi.json()).data;
    assert.equal(comparisonData.state,'ready');
    assert.deepEqual(comparisonData.comparisons.map(({currency,current,previous,delta}) => ({currency,current,previous,delta})),
      [{currency:'USD',current:'12',previous:'2',delta:'10'}]);
    assert.equal((await request(changesPath,{authenticated:false})).status,401);
    const cloudflarePath = '/api/v1/cost-changes?provider=cloudflare&period=day';
    const unselectedCloudflare = await request(cloudflarePath,{authenticated:false,headers:bearer});
    assert.equal(unselectedCloudflare.status,200);
    assert.equal((await unselectedCloudflare.json()).data.state,'ambiguous_scope');
    const cfComparisonId = 'cf000000-0000-4000-8000-000000000007';
    const cfComparisonFixture = join(directory,'cloudflare-comparison.sql');
    const cfWorker = 'cloudflare.daily_workers_billed_usage_cost';
    const cfCharges = [
      [['USD',cfWorker,'0',currentCycle,false]],
      [['USD',cfWorker,'8.000000000000000001',currentCycle,false],
        ['USD','cloudflare.daily_other_billed_usage_cost','-2',currentCycle,true]]
    ];
    const cfAnomalyDate = analyticsDates[5].slice(0,10);
    const cfAnomalyDays = Array.from({length:9},(_,index) => {
      const chargeDate = new Date(Date.parse(cfAnomalyDate) - (8-index)*86_400_000).toISOString().slice(0,10);
      const charges = [['USD',cfWorker,index===8 ? '15.125' : '0',currentCycle,false],
        ['USD','cloudflare.daily_r2_billed_usage_cost','1',currentCycle,false]];
      return [chargeDate,charges];
    });
    await writeFile(cfComparisonFixture,`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('${cfComparisonId}','cloudflare','Cloudflare comparison fixture','paused','${observedAt}',0);
      INSERT INTO cloudflare_daily_billing_receipts (connection_id,charge_date,observed_at,billing_account_key,charges)
      VALUES ${[...cfAnomalyDays,...cfCharges.map((charges,i)=>[analyticsDates[6+i].slice(0,10),charges])]
        .map(([date,charges]) => `('${cfComparisonId}','${date}','${observedAt}',
        'fixture-counting-account','${JSON.stringify(charges)}')`).join(',')};
    `);
    await executeFixtureSql(cfComparisonFixture);
    const cfScopedPath = cloudflarePath + '&connectionId=' + cfComparisonId;
    const cfResponse = await request(cfScopedPath,{authenticated:false,headers:bearer});
    assert.equal(cfResponse.status,200);
    const cfReport = (await cfResponse.json()).data;
    assert.equal(cfReport.state,'ready');
    assert.equal(cfReport.connection.id,cfComparisonId);
    assert.deepEqual(cfReport.comparisons.map(({currency,current,previous,delta}) => ({currency,current,previous,delta})),
      [{currency:'USD',current:'6.000000000000000001',previous:'0',delta:'6.000000000000000001'}]);
    assert.equal(cfReport.comparisons[0].services.items[0].id,cfWorker);
    assert.deepEqual(cfReport.comparisons[0].services.residual,{current:'-2',previous:'0',delta:'-2'});
    const r2SpendFilter=new URLSearchParams({connection:cfComparisonId,from:cfAnomalyDate,to:cfAnomalyDate,section:'r2',currency:'USD'});
    const r2Spend=await (await request('/?'+r2SpendFilter)).text();
    assert.match(r2Spend,/id="overview-scoped-spend"[^>]*data-overview-spend-state="ready"/);
    assert.match(r2Spend,/data-overview-spend-total="1"/);
    assert.doesNotMatch(r2Spend,/data-overview-spend-total="16\.125"/);
    const aggregateCfSpend=new URLSearchParams(r2SpendFilter);
    aggregateCfSpend.set('section','billing');
    assert.match(await (await request('/?'+aggregateCfSpend)).text(),/data-overview-spend-total="16\.125"/);
    const unreportedR2=new URLSearchParams(r2SpendFilter);
    for (const field of ['from','to']) unreportedR2.set(field,analyticsDates[6].slice(0,10));
    const unreportedR2Html=await (await request('/?'+unreportedR2)).text();
    assert.match(unreportedR2Html,/id="overview-scoped-spend"[^>]*data-overview-spend-state="unavailable"/);
    assert.doesNotMatch(unreportedR2Html,/data-overview-spend-total=/);
    unreportedR2.set('section','workers');
    assert.match(await (await request('/?'+unreportedR2)).text(),/data-overview-spend-total="0"/);
    const standaloneProductDay=analyticsDates[6].slice(0,10);
    const guardProduct=DB.prepare('UPDATE cloudflare_daily_billing_receipts SET charges=? WHERE connection_id=? AND charge_date=?');
    await guardProduct.bind(JSON.stringify([...cfCharges[0],
      ['USD','cloudflare.daily_r2_billed_usage_cost',null,currentCycle,false,'3.125']]),cfComparisonId,standaloneProductDay).run();
    try {
      unreportedR2.set('section','r2');
      assert.match(await (await request('/?'+unreportedR2)).text(),/data-overview-spend-total="3\.125"/);
      unreportedR2.set('section','billing');
      const incompleteAccount=await (await request('/?'+unreportedR2)).text();
      assert.match(incompleteAccount,/data-overview-spend-state="unavailable"/);
      assert.doesNotMatch(incompleteAccount,/data-overview-spend-total=/);
    } finally {
      await guardProduct.bind(JSON.stringify(cfCharges[0]),cfComparisonId,standaloneProductDay).run();
    }

    for (const invalidPath of [cfScopedPath+'&connectionId='+cfComparisonId,cloudflarePath+'&connectionId=invalid',
      changesPath+'&connectionId='+cfComparisonId]) {
      assert.equal((await request(invalidPath,{authenticated:false,headers:bearer})).status,400);
    }
    const cfMcp = await request('/mcp',{authenticated:false,
      headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:21,method:'tools/call',
        params:{name:'get_cost_changes',arguments:{provider:'cloudflare',period:'day',connectionId:cfComparisonId.toUpperCase()}}})});
    assert.equal(cfMcp.status,200);
    assert.deepEqual((await cfMcp.json()).result.structuredContent.data,cfReport);
    const cfPage = await request('/costs/changes?provider=cloudflare&period=day&connectionId='+cfComparisonId);
    assert.equal(cfPage.status,200);
    const cfHtml = await cfPage.text();
    assert.match(cfHtml,/id="cost-change-USD-services"/);
    assert.match(cfHtml,/Cloudflare comparison fixture/);
    assert.match(cfHtml,/BilledCost/);
    assert.match(cfHtml,new RegExp('/dashboards/cloudflare\\?connection='+cfComparisonId));
    const cfAnomalyPath = '/api/v1/cost-anomalies?provider=cloudflare';
    const configuredAnomaly = path => request(path,{authenticated:false,headers:bearer});
    assert.equal((await request(cfAnomalyPath,{authenticated:false})).status,401);
    const cfAmbiguous = await configuredAnomaly(cfAnomalyPath);
    assert.equal(cfAmbiguous.status,200);
    assert.equal((await cfAmbiguous.json()).data.state,'ambiguous_scope');
    const cfAnomalyScope = cfAnomalyPath+'&connectionId='+cfComparisonId.toUpperCase();
    const defaultCfAnomaly = await configuredAnomaly(cfAnomalyScope);
    assert.equal(defaultCfAnomaly.status,200);
    const latestCf = (await defaultCfAnomaly.json()).data;
    assert.equal(latestCf.date,analyticsDates[7].slice(0,10));
    assert.equal(latestCf.series[0].assessment.reason,'excluded_adjustment');
    assert.equal(latestCf.series[0].receiptState,'adjustment');
    const cfAnomalyResponse = await configuredAnomaly(cfAnomalyScope+'&date='+cfAnomalyDate);
    assert.equal(cfAnomalyResponse.status,200);
    const cfAnomaly = (await cfAnomalyResponse.json()).data;
    assert.equal(cfAnomaly.state,'assessed');
    assert.equal(cfAnomaly.connection.id,cfComparisonId);
    assert.equal(cfAnomaly.date,cfAnomalyDate);
    assert.equal(cfAnomaly.sourceRef,'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/');
    const [chargeAnomaly] = cfAnomaly.series;
    assert.equal(chargeAnomaly.billingPeriodStart,currentCycle);
    assert.equal(chargeAnomaly.observedAt,observedAt);
    assert.equal(chargeAnomaly.receiptState,'comparable');
    assert.deepEqual([chargeAnomaly.assessment.kind,chargeAnomaly.assessment.expected,
      chargeAnomaly.assessment.observed,chargeAnomaly.assessment.delta],['spike','1','16.125','15.125']);
    assert.deepEqual(chargeAnomaly.details.products.findings.map(({id,assessment})=>[id,assessment.kind,assessment.observed]),
      [[cfWorker,'new_spend','15.125']]);
    for (const path of [cfAnomalyScope+'&date='+fxDate,cfAnomalyScope+'&date=2026-02-30',
      cfAnomalyScope+'&date='+cfAnomalyDate+'&date='+cfAnomalyDate,
      '/api/v1/cost-anomalies?provider=oci&date='+cfAnomalyDate]) {
      assert.equal((await configuredAnomaly(path)).status,400);
    }
    const cfAnomalyMcp = async date => request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:26,method:'tools/call',
        params:{name:'get_cost_anomalies',arguments:{provider:'cloudflare',connectionId:cfComparisonId,date}}})
    });
    const historicalCfMcp = await cfAnomalyMcp(cfAnomalyDate);
    assert.equal(historicalCfMcp.status,200);
    assert.deepEqual((await historicalCfMcp.json()).result.structuredContent.data,cfAnomaly);
    assert.equal((await (await cfAnomalyMcp(fxDate)).json()).result.isError,true);
    const anomalyRoute = '/costs?cloudflareAnomaly=1&cloudflareConnection='+cfComparisonId+'&cloudflareDate=';
    const anomalyPage = await request(anomalyRoute+cfAnomalyDate);
    assert.equal(anomalyPage.status,200);
    const anomalyHtml = await anomalyPage.text();
    assert.match(anomalyHtml,/data-cloudflare-anomaly-state="assessed"/);
    assert.match(anomalyHtml,/15\.125/);
    assert.match(anomalyHtml,/name="cloudflareDate"/);
    const invalidCfPage = await request(anomalyRoute+fxDate);
    assert.equal(invalidCfPage.status,200);
    assert.doesNotMatch(await invalidCfPage.text(),/data-cloudflare-anomaly-state="assessed"/);
    await writeFile(cfComparisonFixture,`UPDATE cloudflare_daily_billing_receipts
      SET charges = '[["USD","${cfWorker}","15.125","${currentCycle}"]]'
      WHERE connection_id = '${cfComparisonId}' AND charge_date = '${cfAnomalyDate}';`);
    await executeFixtureSql(cfComparisonFixture);
    const legacyCf = (await (await configuredAnomaly(cfAnomalyScope+'&date='+cfAnomalyDate)).json()).data.series[0];
    assert.equal(legacyCf.receiptState,'unverified');
    assert.equal(legacyCf.assessment.kind,'unavailable');
    assert.equal(legacyCf.assessment.observed,'15.125');
    await writeFile(cfComparisonFixture,`UPDATE cloudflare_daily_billing_receipts SET charges = '[]', billing_account_key = NULL
      WHERE connection_id = '${cfComparisonId}' AND charge_date = '${cfAnomalyDate}';`);
    await executeFixtureSql(cfComparisonFixture);
    const removedCfCandidate = await configuredAnomaly(cfAnomalyScope+'&date='+cfAnomalyDate);
    assert.equal((await removedCfCandidate.json()).data.series[0].assessment.reason,'missing_candidate');
    await writeFile(cfComparisonFixture,`DELETE FROM connections WHERE id = '${cfComparisonId}';`);
    await executeFixtureSql(cfComparisonFixture);
    const comparisonMcp = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:14,method:'tools/call',
        params:{name:'get_cost_changes',arguments:{provider:'anthropic',period:'day'}}})
    });
    assert.equal(comparisonMcp.status,200);
    assert.deepEqual((await comparisonMcp.json()).result.structuredContent.data,comparisonData);
    const fxPath = changesPath + '&displayCurrency=JPY';
    const comparisonWithFxResponse = await request(fxPath,{authenticated:false,headers:bearer});
    assert.equal(comparisonWithFxResponse.status,200);
    const comparisonWithFx = (await comparisonWithFxResponse.json()).data;
    const {fx:exchange,...native} = comparisonWithFx;
    assert.deepEqual(native,comparisonData);
    assert.equal(exchange.currency,'JPY');
    assert.deepEqual(exchange.comparisons.map(({delta,constantRateDelta,fxEffect}) => ({delta,constantRateDelta,fxEffect})),
      [{delta:'1448',constantRateDelta:'1400',fxEffect:'48'}]);
    assert.equal((await request(fxPath + '&displayCurrency=EUR',{authenticated:false,headers:bearer})).status,400);
    assert.equal((await request(changesPath + '&displayCurrency=ZZZ',{authenticated:false,headers:bearer})).status,400);
    const fxMcp = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:20,method:'tools/call',
        params:{name:'get_cost_changes',arguments:{provider:'anthropic',period:'day',displayCurrency:'JPY'}}})
    });
    assert.equal(fxMcp.status,200);
    assert.deepEqual((await fxMcp.json()).result.structuredContent.data,comparisonWithFx);
    const anomalyPath = '/api/v1/cost-anomalies';
    assert.equal((await request(anomalyPath,{authenticated:false})).status,401);
    const ambiguousOci = await request(anomalyPath,{authenticated:false,headers:bearer});
    assert.equal(ambiguousOci.status,200);
    assert.equal((await ambiguousOci.json()).data.state,'ambiguous_scope');
    const scopedOci = await request(anomalyPath+'?connectionId='+ociConnection.toUpperCase(),{authenticated:false,headers:bearer});
    assert.equal(scopedOci.status,200);
    const ociReport = (await scopedOci.json()).data;
    assert.equal(ociReport.date,ociAnomalyDay);
    assert.equal(ociReport.connection.id,ociConnection);
    assert.equal(ociReport.series[0].assessment.observed,'17');
    assert.equal(ociReport.series[0].assessment.delta,'10');
    const expectedThresholds = {minimumAbsoluteIncrease:'9.999999',minimumRelativeIncreaseBps:5025};
    assert.deepEqual(ociReport.series[0].assessment.thresholds,expectedThresholds);
    assert.deepEqual(ociReport.series[0].details.services.findings[0].assessment.thresholds,expectedThresholds);
    assert.deepEqual(ociReport.series[0].details.services.findings.map(({id,assessment})=>[id,assessment.delta]),
      [['service/Block%20Storage','10']]);
    assert.equal(ociReport.series[0].details.resources.comparable,2);
    const anthAnomaly = await request(anomalyPath + '?provider=anthropic',{authenticated:false,headers:bearer});
    assert.equal(anthAnomaly.status,200);
    const anthropicAssessment = (await anthAnomaly.json()).data.assessment;
    assert.equal(anthropicAssessment.kind,'spike');
    assert.deepEqual(anthropicAssessment.thresholds,expectedThresholds);
    assert.equal((await request(anomalyPath+'?provider=anthropic&connectionId='+ociConnection,{authenticated:false,headers:bearer})).status,400);
    const ociMcp = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:21,method:'tools/call',
        params:{name:'get_cost_anomalies',arguments:{connectionId:ociConnection}}})
    });
    assert.equal(ociMcp.status,200);
    assert.deepEqual((await ociMcp.json()).result.structuredContent.data,ociReport);
    const deletedThreshold = await request('/alerts/rules?/removeAnomalyThreshold',{
      data:{currency:'USD',revision:usdThresholdRevision}
    });
    assert.equal(deletedThreshold.status,200);
    const restoredThresholds = await request(anomalyPath+'?connectionId='+ociConnection,{authenticated:false,headers:bearer});
    assert.equal(restoredThresholds.status,200);
    assert.deepEqual((await restoredThresholds.json()).data.series[0].assessment.thresholds,
      {minimumAbsoluteIncrease:'1',minimumRelativeIncreaseBps:5000});
    assert.ok(ociIncidentRows(await (await request('/costs')).text()).every(([, ,row]) =>
      row.includes(formatAnomalyThresholds('ja','USD','9.999999',5025))));
    const api = await request('/api/v1/balances', { authenticated: false, headers: bearer });
    assert.equal(api.status, 200);
    const forecast = await request('/api/v1/forecast', { authenticated: false, headers: bearer });
    assert.equal(forecast.status, 200);
    const forecastResult = await forecast.json();
    const monthReadings = analyticsReadings.filter(row => row.start >= monthStart);
    assert.equal(forecastResult.meta.periodStart, monthStart.slice(0,10));
    assert.deepEqual(forecastResult.meta.ociCoverage,{state:'ambiguous_scope',connection:null,expectedThrough:null,unavailableCurrencies:[]});
    assert.equal(forecastResult.data.length, monthReadings.length ? 1 : 0);
    if (monthReadings.length) {
      const [row] = forecastResult.data;
      assert.equal(row.connectionId,costConnection);
      assert.deepEqual(row.fixedCosts.billed,{amount:'13.75',currency:'USD'});
      assert.deepEqual(row.fixedCosts.scheduled,{amount:'0',currency:'USD'});
      assert.equal(row.sourceRef,anthropicAnalyticsCostRef);
      assert.equal(row.observedDays,monthReadings.length);
      assert.equal(row.observedThrough,fxDate);
      assert.equal(row.lastObservedAt,observedAt);
    }
    const mcp = await request('/mcp', {
      authenticated: false,
      headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    assert.equal(mcp.status, 200);
    const tools = (await mcp.json()).result.tools;
    for (const name of ['get_balances', 'get_forecast', 'get_project_costs', 'get_cost_anomalies']) {
      assert.ok(tools.some(tool => tool.name === name && tool.annotations.readOnlyHint));
    }
    const mcpForecast = await request('/mcp', {
      authenticated: false,
      headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_forecast', arguments: {} } })
    });
    assert.equal(mcpForecast.status, 200);
    const forecastTool = (await mcpForecast.json()).result.structuredContent.data;
    assert.equal(forecastTool.periodStart, forecastResult.meta.periodStart);
    assert.deepEqual(forecastTool.rows, forecastResult.data);
    assert.deepEqual(forecastTool.ociCoverage,forecastResult.meta.ociCoverage);

    const ociForecastId = '0c100000-0000-4000-8000-000000000007';
    const ociForecastFixture = join(directory,'oci-forecast.sql');
    const dayMilliseconds = 86_400_000;
    const thisMonthStart = Date.parse(monthStart);
    const matureThrough = Math.max(thisMonthStart,Date.parse(fxDate)-2*dayMilliseconds);
    const matureDays = (matureThrough-thisMonthStart)/dayMilliseconds;
    const ociForecastPayer = await accountKey('oci','synthetic-overview-forecast-tenancy');
    const entries = Array.from({length:matureDays},(_,index) => {
      const start = thisMonthStart + index * dayMilliseconds;
      const dates = [0,1,3].map(days=>new Date(start + days * dayMilliseconds).toISOString());
      return [['EUR','0'],['USD','2.25']].map(([currency,amount]) =>
        `('${ociForecastId}','${JSON.stringify(['oci.daily_cost','account',currency,dates[0],dates[1]])}',
          'oci/1','provider_api','${ociCostAnalysisRef}','${ociForecastPayer}',
          '${currency}','${dates[0]}','${dates[1]}','${amount}','oci.daily_cost','daily','account','complete','${dates[2]}')`);
    }).flat();
    await writeFile(ociForecastFixture,`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('${ociForecastId}','oci','OCI forecast fixture','paused','${observedAt}',0);
      ${entries.length ? `INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
        billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ${entries.join(',')};` : ''}
    `);
    await executeFixtureSql(ociForecastFixture);
    const forecastPath = '/api/v1/forecast?connectionId=' + ociForecastId;
    assert.equal((await request(forecastPath,{authenticated:false})).status,401);
    const ociForecastResponse = await request(forecastPath,{authenticated:false,headers:bearer});
    assert.equal(ociForecastResponse.status,200);
    const ociForecast = await ociForecastResponse.json();
    const expectedCoverage = {state:matureDays ? 'ready' : 'waiting_for_period',
      connection:{id:ociForecastId,label:'OCI forecast fixture'},
      expectedThrough:matureDays ? new Date(matureThrough).toISOString().slice(0,10) : null,unavailableCurrencies:[]};
    assert.deepEqual(ociForecast.meta.ociCoverage,expectedCoverage);
    assert.deepEqual(ociForecast.data.map(({currency})=>currency),matureDays ? ['EUR','USD'] : []);
    const monthDays = (Date.parse(monthEnd) - thisMonthStart)/dayMilliseconds;
    for (const row of ociForecast.data) {
      assert.equal(row.method,'utc_daily_reported_cost_run_rate');
      assert.equal(row.sourceRef,ociCostAnalysisRef);
      assert.equal(row.fixedCosts,null);
      assert.equal(row.observedDays,matureDays);
      assert.equal(row.observedThrough,expectedCoverage.expectedThrough);
      assert.deepEqual(row.forecast,matureDays >= 3 ? {
        currency:row.currency,amount:row.currency === 'EUR' ? '0' : multiplyDecimal('2.25',String(monthDays))
      } : null);
    }
    const scopedForecastTool = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:22,method:'tools/call',
        params:{name:'get_forecast',arguments:{connectionId:ociForecastId}}})
    });
    assert.equal(scopedForecastTool.status,200);
    const scopedToolData = (await scopedForecastTool.json()).result.structuredContent.data;
    assert.deepEqual(scopedToolData.ociCoverage,expectedCoverage);
    assert.deepEqual(scopedToolData.rows,ociForecast.data);
    const ociForecastPage = await request('/costs?forecastConnection='+ociForecastId);
    assert.equal(ociForecastPage.status,200);
    const ociForecastHtml = await ociForecastPage.text();
    assert.ok(ociForecastHtml.includes('data-oci-forecast-state="'+expectedCoverage.state+'"'));
    assert.match(ociForecastHtml,/name="forecastConnection"/);
    if (matureDays) assert.match(ociForecastHtml,/data-forecast-method="utc_daily_reported_cost_run_rate"/);
    const ociOverview = await request('/?'+new URLSearchParams({connection:ociForecastId,section:'billing',currency:'EUR'}));
    assert.equal(ociOverview.status,200);
    const ociScopedForecast = (await ociOverview.text()).match(/<section\b[^>]*id="overview-scoped-forecast"[^>]*>[\s\S]*?<\/section>/)?.[0];
    assert.ok(ociScopedForecast);
    assert.match(ociScopedForecast,/data-overview-forecast-time-zone="UTC"/);
    const ociOverviewState = matureDays>=3 ? 'ready' : matureDays ? 'unavailable' : 'waiting_for_period';
    assert.ok(ociScopedForecast.includes('data-overview-forecast-state="'+ociOverviewState+'"'));
    if (matureDays) assert.match(ociScopedForecast,/data-overview-forecast-actual="0"/);
    if (matureDays>=3) {
      assert.match(ociScopedForecast,/data-overview-forecast-remaining="0"/);
      assert.match(ociScopedForecast,/data-overview-forecast-estimate="0"/);
    } else {
      assert.doesNotMatch(ociScopedForecast,/data-overview-forecast-estimate=/);
    }
    assert.doesNotMatch(ociScopedForecast,/data-overview-forecast-currency="USD"|data-overview-forecast-combined=/);
    const conflictingForecastHtml = await (await request('/costs?forecastConnection='+ociForecastId+
      '&forecastConnection='+ociConnection)).text();
    assert.match(conflictingForecastHtml,/data-oci-forecast-state="no_connection"/);
    await writeFile(ociForecastFixture,`DELETE FROM connections WHERE id = '${ociForecastId}';`);
    await executeFixtureSql(ociForecastFixture);

    const walletFixture = join(directory,'wallet.sql');
    const walletSources = JSON.stringify([
      {id:'matmul-billing',status:'available'}, {id:'matmul-ledger',status:'available'}
    ]);
    await writeFile(walletFixture,`
      INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at,collection_sources)
      VALUES ('matmul-fixture','matmul_cloud','MatMul wallet fixture','connected','${fxDate}',${Date.now()+3600000},
        '${observedAt}','${walletSources}');
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES ('matmul-fixture','account','matmul_cloud.credit_balance','balance','14','money','USD','api','actual','account','complete','${observedAt}'),
        ('matmul-fixture','account','matmul_cloud.account_frozen','gauge','0','count','','api','actual','account','complete','${observedAt}');
      INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,reported_date,
        reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ${analyticsReadings.slice(-7).map(({start}) => `('matmul-fixture',
        json_array('matmul_cloud.daily_posted_usage_cost','account','${start.slice(0,10)}'),'matmul_cloud/1','provider_api',
        'https://matmul.cloud/docs/api#billing','USD','${start.slice(0,10)}','2','matmul_cloud.daily_posted_usage_cost',
        'daily','account','complete','${observedAt}')`).join(',')};
    `);
    await executeFixtureSql(walletFixture);
    assert.match(await (await request('/costs')).text(),/id="balance-forecast-title"/);

    const resendAllowance = 'a1100000-0000-4000-8000-000000000001';
    const reachAllowance = 'a1100000-0000-4000-8000-000000000002';
    const previousAllowanceAt = new Date(Date.parse(observedAt) - 86_400_000).toISOString();
    const reachHistoryStart = previousAllowanceAt >= monthStart ? previousAllowanceAt : observedAt;
    await executeSql(`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('${resendAllowance}','resend','Resend allowance fixture','connected','${observedAt}',${Date.now()+3600000}),
        ('${reachAllowance}','hostinger','Reach allowance fixture','connected','${observedAt}',${Date.now()+3600000});
      INSERT INTO collection_resources (connection_id,resource_id,name,seen_at)
      VALUES ('${reachAllowance}','reach-order/31','Reach newsletter fixture','${observedAt}');
      INSERT INTO quota_windows (connection_id,scope,scope_id,metric_key,kind,unit,window_type,window_cadence,origin,window_id,
        used,quota_limit,limit_kind,window_start,window_end,reset_at,timezone,observed_at,quality,coverage,source_ref)
      VALUES ('${resendAllowance}','account','account','resend.monthly_emails','included','emails','calendar','month','provider',
        'start:${monthStart}','51','300','finite','${monthStart}','${monthEnd}','${monthEnd}','UTC','${observedAt}',
        'actual','complete','resend.team.usage'),
        ('${reachAllowance}','resource','reach-order/31','hostinger.reach_emails_used','included','emails','calendar','month','provider',
        'start:${monthStart}','25','100','finite','${monthStart}','${monthEnd}','${monthEnd}','UTC','${observedAt}',
        'actual','complete','hostinger.reach.limits'),
        ('${reachAllowance}','resource','reach-order/32','hostinger.reach_emails_used','included','emails','calendar','month','provider',
        'start:${monthStart}','200','200','finite','${monthStart}','${monthEnd}','${monthEnd}','UTC','${observedAt}',
        'actual','complete','hostinger.reach.limits'),
        ('turso-fixture','account','account','turso.organization_bytes_synced','included','bytes','calendar','month','provider',
        'start:${monthStart}','1048576','4194304','finite','${monthStart}','${monthEnd}','${monthEnd}','UTC','${observedAt}',
        'actual','complete','turso.organization.subscription-limits');
      INSERT INTO scoped_allowance_forecast_samples
        (connection_id,metric_id,scope_id,sample_day,observed_at,plan_signature,generation,window_start,sequence_start,used)
      VALUES ('${resendAllowance}','resend.monthly_emails','account','${fxDate}','${observedAt}',
        '["account","300"]',0,'${monthStart}','${observedAt}','51'),
        ('${reachAllowance}','hostinger.reach_emails_used','reach-order/31','${fxDate}','${observedAt}',
        '["reach-order/31","100"]',0,'${monthStart}','${observedAt}','25'),
        ('${reachAllowance}','hostinger.reach_emails_used','reach-order/32','${fxDate}','${observedAt}',
        '["reach-order/32","200"]',0,'${monthStart}','${reachHistoryStart}','200')
        ${reachHistoryStart === observedAt ? '' : `,('${reachAllowance}','hostinger.reach_emails_used','reach-order/32',
          '${previousAllowanceAt.slice(0,10)}','${previousAllowanceAt}','["reach-order/32","200"]',0,
          '${monthStart}','${reachHistoryStart}','180')`};
    `);
    for (const [collection, tool] of [
      ['allowance-forecasts','get_allowance_forecasts'], ['balance-forecasts','get_balance_forecasts']
    ]) {
      const path = '/api/v1/' + collection;
      assert.equal((await request(path,{authenticated:false})).status,401);
      assert.equal((await request(path + '?unexpected=1',{authenticated:false,headers:bearer})).status,400);
      const rest = await request(path,{authenticated:false,headers:bearer});
      assert.equal(rest.status,200);
      const { data } = await rest.json();
      if (collection === 'allowance-forecasts') {
        assert.equal(data.truncated,false);
        assert.deepEqual(data.rows.map(row => [row.providerId,row.metricId,row.scopeId,row.scopeLabel,row.unit,row.used,row.reason]),[
          ['resend','resend.monthly_emails','account',null,'emails','51','insufficient_history'],
          ['hostinger','hostinger.reach_emails_used','reach-order/31','Reach newsletter fixture','emails','25','insufficient_history'],
          ['hostinger','hostinger.reach_emails_used','reach-order/32',null,'emails','200','at_limit'],
          ['turso','turso.organization_bytes_synced','account',null,'bytes','1048576','insufficient_history'],
          ['turso','turso.organization_rows_read','account',null,'rows','100','at_limit']
        ]);
        assert.ok(data.rows.every(row => row.resetAt === monthEnd && row.projectedOverageCost === null));
        assert.deepEqual(data.rows.map(row => row.sampleStart),[observedAt,observedAt,reachHistoryStart,null,observedAt]);
        const scoped = await request(`${path}?connectionId=${reachAllowance}`,{authenticated:false,headers:bearer});
        assert.equal(scoped.status,200);
        assert.deepEqual((await scoped.json()).data.rows,data.rows.filter(row => row.connectionId === reachAllowance));
      } else {
        assert.equal(data.rows.length,1);
        assert.equal(data.rows[0].reason,'projected');
        assert.equal(data.rows[0].sampleTimeZone,'UTC');
        assert.deepEqual(data.rows[0].balance,{amount:'14',currency:'USD'});
        assert.equal(data.rows[0].exhaustionAt,new Date(Date.parse(observedAt) + 7 * 86_400_000).toISOString());
      }
      const response = await request('/mcp',{
        authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body: JSON.stringify({jsonrpc:'2.0',id:17,method:'tools/call',params:{name:tool,arguments:{}}})
      });
      assert.equal(response.status,200);
      assert.deepEqual((await response.json()).result.structuredContent.data,data);
    }
    const workersAllowance = 'a1100000-0000-4000-8000-000000000005';
    const workersMetric = 'cloudflare.workers_standard_metered_requests';
    const workersReadAt = new Date().toISOString();
    const workersThrough = Date.parse(workersReadAt.slice(0,10) + 'T00:00:00.000Z');
    const workersDay = days => new Date(workersThrough + days * dayMilliseconds).toISOString();
    const workersWindowStart = workersDay(-26.5);
    const workersReset = workersDay(3.5);
    const workersHistory = JSON.stringify(['9600000','8600000','7600000','6600000'].map((used,index) => [workersDay(-index),used]));
    await executeSql(`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at,last_collected_at)
      VALUES ('${workersAllowance}','cloudflare','Workers allowance fixture','connected','${workersReadAt}',${Date.now()+3600000},'${workersReadAt}');
      INSERT INTO quota_windows (connection_id,scope,scope_id,metric_key,kind,unit,window_type,window_cadence,origin,window_id,
        used,quota_limit,limit_kind,window_start,window_end,reset_at,observed_at,quality,coverage,source_ref)
      VALUES ('${workersAllowance}','account','account','${workersMetric}','included','requests','billing','month','provider',
        'start:${workersWindowStart}','9600000','10000000','finite','${workersWindowStart}','${workersReset}','${workersReset}',
        '${workersReadAt}','actual','complete','cloudflare.workers-paid.requests');
      INSERT INTO cloudflare_workers_allowance_forecasts
        (connection_id,metric_key,generation,window_start,window_end,observed_at,usage_through,used,quota_limit,history,usd_prices)
      VALUES ('${workersAllowance}','${workersMetric}',0,'${workersWindowStart}','${workersReset}','${workersReadAt}','${workersDay(0)}',
        '9600000','10000000','${workersHistory}',1);
    `);
    const workersPath = '/api/v1/allowance-forecasts?connectionId=' + workersAllowance;
    const workersRest = await request(workersPath,{authenticated:false,headers:bearer});
    assert.equal(workersRest.status,200);
    const workersReport = (await workersRest.json()).data;
    assert.equal(workersReport.rows.length,1);
    assert.equal(workersReport.truncated,false);
    const [workersProjection] = workersReport.rows;
    assert.deepEqual(
      [workersProjection.providerId,workersProjection.metricId,workersProjection.used,workersProjection.dailyUsage,
        workersProjection.observedAt,workersProjection.usageThrough,workersProjection.windowStart,workersProjection.resetAt,
        workersProjection.projectedLimitAt,workersProjection.reason],
      ['cloudflare',workersMetric,'9600000','1000000',workersReadAt,workersDay(0),workersWindowStart,workersReset,
        workersDay(0.4),'projected']
    );
    assert.deepEqual(workersProjection.projectedOverageCost,{
      amount:'0.93',currency:'USD',unitPrice:'0.0000003',priceSource:'https://developers.cloudflare.com/workers/platform/pricing/'
    });
    const workersMcp = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:19,method:'tools/call',params:{
        name:'get_allowance_forecasts',arguments:{connectionId:workersAllowance}
      }})
    });
    assert.equal(workersMcp.status,200);
    assert.deepEqual((await workersMcp.json()).result.structuredContent.data,workersReport);
    const workersOverview = await request('/');
    assert.equal(workersOverview.status,200);
    const workersOutlook = (await workersOverview.text()).match(
      /<section\b[^>]*aria-labelledby="dashboard-allowance-title"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(workersOutlook,/Workers allowance fixture/);
    assert.ok(workersOutlook.includes(formatAlertValue('ja','0.93','USD','money')));

    const d1KvAccount = 'a1100000-0000-4000-8000-000000000006';
    const paidMeters = [
      ['d1_metered_rows_read','d1_included_rows_read','rows','0','25000000000','cloudflare.workers-paid.d1.rows_read'],
      ['kv_metered_keys_read','kv_included_keys_read','count','413','10000000','cloudflare.workers-paid.kv.keys_read']
    ];
    await executeSql(`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at,last_collected_at)
        VALUES ('${d1KvAccount}','cloudflare','D1 and KV paid meter fixture','connected','${workersReadAt}',${Date.now()+3600000},'${workersReadAt}');
      INSERT INTO quota_windows (connection_id,scope,scope_id,metric_key,kind,unit,window_type,window_cadence,origin,window_id,
        used,quota_limit,limit_kind,window_start,window_end,reset_at,observed_at,quality,coverage,source_ref)
        VALUES ${paidMeters.map(([meter,,unit,used,maximum,source])=>`('${d1KvAccount}','account','account','cloudflare.${meter}','included','${unit}',
          'billing','month','provider','start:${workersWindowStart}','${used}','${maximum}','finite','${workersWindowStart}',
          '${workersReset}','${workersReset}','${workersReadAt}','actual','complete','${source}')`).join(',')};
      INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
        observed_at,period_start,period_end,reset_at)
        VALUES ${paidMeters.map(([,limit,unit,,maximum])=>`('${d1KvAccount}','account/billing-period/${workersWindowStart}','cloudflare.${limit}',
          'limit','${maximum}','${unit}','api','actual','account','complete','${workersReadAt}','${workersWindowStart}',
          '${workersReset}','${workersReset}')`).join(',')};
      INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
        observed_at,period_start,period_end,reported_date)
        VALUES ${paidMeters.map(([meter,,unit,used])=>`('${d1KvAccount}','account','cloudflare.daily_${meter}','period_total','${used}',
          '${unit}','api','actual','account','complete','${workersReadAt}','${workersDay(-1)}','${workersDay(0)}',
          '${workersDay(-1).slice(0,10)}')`).join(',')};
    `);
    const paidLimitPath = '/api/v1/quotas?connectionId=' + d1KvAccount;
    const paidLimitsResponse = await request(paidLimitPath,{authenticated:false,headers:bearer});
    assert.equal(paidLimitsResponse.status,200);
    const paidLimits = (await paidLimitsResponse.json()).data;
    assert.deepEqual(paidLimits.map(row=>[row.metricId,row.unit,row.value,row.resetAt]).sort(),paidMeters.map(([,limit,unit,,maximum])=>
      ['cloudflare.' + limit,unit,maximum,workersReset]).sort());
    const paidLimitsMcp = await request('/mcp',{
      authenticated:false, headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:20,method:'tools/call',params:{
        name:'get_quotas',arguments:{connectionId:d1KvAccount}
      }})
    });
    assert.equal(paidLimitsMcp.status,200);
    assert.deepEqual((await paidLimitsMcp.json()).result.structuredContent.data,paidLimits);
    const dkDashboard = await request('/dashboards/cloudflare?connection=' + d1KvAccount);
    assert.equal(dkDashboard.status,200);
    const dkDashboardHtml = await dkDashboard.text();
    for (const [meter] of paidMeters) {
      assert.ok(dkDashboardHtml.includes(providerText('ja','cloudflare','cloudflare.daily_' + meter)));
    }
    await executeSql(`INSERT INTO cloudflare_daily_meter_blocks (connection_id,metric_id,reported_date,observed_at)
      VALUES ('${d1KvAccount}','cloudflare.daily_d1_metered_rows_read','${workersDay(-1).slice(0,10)}','${workersReadAt}');`);
    const meterWindow = new URLSearchParams({connectionId:d1KvAccount,from:workersDay(-1),to:workersDay(1)});
    const dkUsage = await request('/api/v1/usage?' + meterWindow,{authenticated:false,headers:bearer});
    assert.equal(dkUsage.status,200);
    assert.deepEqual((await dkUsage.json()).data.map(row=>row.metricId),['cloudflare.daily_kv_metered_keys_read']);
    const dkRaw = await request('/api/v1/exports?' + meterWindow,{authenticated:false,headers:bearer});
    assert.equal(dkRaw.status,200);
    assert.ok((await dkRaw.json()).data.some(row=>row.metricId==='cloudflare.daily_d1_metered_rows_read' && row.value==='0'));
    const revisedDashboard = await request('/dashboards/cloudflare?connection=' + d1KvAccount);
    assert.equal(revisedDashboard.status,200);
    const revisedDashboardHtml = await revisedDashboard.text();
    assert.ok(!revisedDashboardHtml.includes(providerText('ja','cloudflare','cloudflare.daily_d1_metered_rows_read')));
    assert.ok(revisedDashboardHtml.includes(providerText('ja','cloudflare','cloudflare.daily_kv_metered_keys_read')));

    const storageMetric = 'cloudflare.r2_storage_standard_published_payload_bytes';
    const bandwidthMetric = 'cloudflare.r2_bandwidth_analytics_download_bytes';
    const r2Sources = JSON.stringify([{id:'r2-storage',status:'available'},{id:'r2-bandwidth',status:'available'}]);
    await executeSql(`
      UPDATE connections SET collection_sources='${r2Sources}' WHERE id='${d1KvAccount}';
      INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at)
        VALUES ('${d1KvAccount}','account','${storageMetric}','gauge','1048576','bytes','api','actual','account','unknown','${workersReadAt}');
      INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
        observed_at,period_start,period_end,reported_date)
        VALUES ('${d1KvAccount}','account','${bandwidthMetric}','period_total','0','bytes','api','estimated','account','partial',
          '${workersReadAt}','${workersDay(-1)}','${workersDay(0)}','${workersDay(-1).slice(0,10)}');
    `);
    const r2Connection = await request('/connections/' + d1KvAccount);
    assert.equal(r2Connection.status,200);
    const r2ConnectionHtml = await r2Connection.text();
    assert.match(r2ConnectionHtml,/R2 アカウントのストレージ/);
    assert.match(r2ConnectionHtml,/R2 帯域幅分析/);
    const r2Dashboard = await request('/dashboards/cloudflare?connection=' + d1KvAccount);
    assert.equal(r2Dashboard.status,200);
    const r2DashboardHtml = await r2Dashboard.text();
    for (const metric of [storageMetric,bandwidthMetric]) assert.ok(r2DashboardHtml.includes(providerText('ja','cloudflare',metric)));
    const r2Usage = await request('/api/v1/usage?' + meterWindow,{authenticated:false,headers:bearer});
    assert.equal(r2Usage.status,200);
    const r2History = (await r2Usage.json()).data.find(row=>row.metricId===bandwidthMetric);
    assert.equal(r2History?.value,'0');
    assert.equal(r2History?.reportedDate,workersDay(-1).slice(0,10));
    assert.equal(r2History?.completeness,'partial');
    const r2Mcp = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:47,method:'tools/call',params:{name:'get_usage',arguments:{
        ...Object.fromEntries(meterWindow),metricId:bandwidthMetric
      }}})
    });
    assert.equal(r2Mcp.status,200);
    assert.deepEqual((await r2Mcp.json()).result.structuredContent.data,[r2History]);

    const moonshotWalletId = 'a1100000-0000-4000-8000-000000000003';
    const moonshotInferenceId = 'a1100000-0000-4000-8000-000000000004';
    const moonshotPayer = 'a'.repeat(64);
    const moonshotSources = JSON.stringify(['organization','account','daily-bills'].map(source =>
      ({id:'moonshot-admin-' + source,status:'available'})));
    const moonshotSourceRef = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
    const moonshotBillMetric = 'moonshot.daily_billed_fee';
    const hourMilliseconds = 3_600_000;
    // At 23:00 UTC the next Shanghai day reaches 07:00 and the previous bill becomes eligible.
    const sampleEnd = new Date(Date.parse(observedAt) + hourMilliseconds).toISOString().slice(0,10);
    const nativeDates = Array.from({length:7},(_,index) => {
      const date = Date.parse(sampleEnd) - (7 - index) * dayMilliseconds;
      const iso = hours => new Date(date + hours * hourMilliseconds).toISOString();
      return {day:iso(0).slice(0,10),start:iso(-8),end:iso(16)};
    });
    await executeSql(`
      INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at,collection_sources)
      VALUES ('${moonshotWalletId}','moonshot','Moonshot China wallet fixture','connected','${observedAt}',${Date.now()+hourMilliseconds},
        '${observedAt}','${moonshotSources}'),
        ('${moonshotInferenceId}','moonshot','Moonshot inference wallet fixture','connected','${observedAt}',${Date.now()+hourMilliseconds},
        '${observedAt}','[{"id":"moonshot-inference-balance","status":"available"}]');
      INSERT INTO moonshot_wallet_receipts(connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day)
      VALUES ('${moonshotWalletId}',0,'${moonshotPayer}','CNY','${observedAt}','${nativeDates.at(-1).day}');
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES ('${moonshotWalletId}','account','moonshot.admin_available_balance','balance','7.00007','money','CNY','api','actual',
        'account','complete','${observedAt}'),
        ('${moonshotInferenceId}','account','moonshot.available_balance','balance','20','money','CNY','api','actual',
        'account','complete','${observedAt}');
      INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
        billing_currency,charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ${nativeDates.map(({day,start,end}) => `('${moonshotWalletId}',json_array('${moonshotBillMetric}','${moonshotPayer}','${day}'),
        'moonshot/1','provider_api','${moonshotSourceRef}','${moonshotPayer}','CNY','${start}','${end}','${day}','1.00001',
        '${moonshotBillMetric}','daily','account','complete','${observedAt}')`).join(',')};
    `);
    const moonshotWalletPath = '/api/v1/balance-forecasts?connectionId=' + moonshotWalletId;
    const moonshotWalletResponse = await request(moonshotWalletPath,{authenticated:false,headers:bearer});
    assert.equal(moonshotWalletResponse.status,200);
    const moonshotReport = (await moonshotWalletResponse.json()).data;
    const expectedExhaustion = new Date(Date.parse(observedAt) + 7 * dayMilliseconds).toISOString();
    assert.deepEqual(moonshotReport,{
      rows:[{
        connectionId:moonshotWalletId, connectionLabel:'Moonshot China wallet fixture', providerId:'moonshot',
        resourceId:'account', metricId:'moonshot.admin_available_balance', currency:'CNY', sourceRef:moonshotSourceRef,
        method:'daily_bill_usage_no_funding', sampleTimeZone:'Asia/Shanghai', reason:'projected',
        balance:{amount:'7.00007',currency:'CNY'}, observedAt, sampleStart:nativeDates[0].day, sampleEnd, observedDays:7,
        averageDailyDebit:{amount:'1.00001',currency:'CNY'}, exhaustionAt:expectedExhaustion,
        scenarioRange:{earliestAt:expectedExhaustion,latestAt:expectedExhaustion}, backtest:null
      }],
      truncated:false
    });
    const mcpMoonshotWallet = await request('/mcp',{
      authenticated:false,headers:{...bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:18,method:'tools/call',params:{
        name:'get_balance_forecasts',arguments:{connectionId:moonshotWalletId}
      }})
    });
    assert.equal(mcpMoonshotWallet.status,200);
    assert.deepEqual((await mcpMoonshotWallet.json()).result.structuredContent.data,moonshotReport);
    const unscopedWallets = await request('/api/v1/balance-forecasts',{authenticated:false,headers:bearer});
    assert.equal(unscopedWallets.status,200);
    assert.deepEqual((await unscopedWallets.json()).data.rows.map(row => row.providerId).sort(),['matmul_cloud','moonshot']);
    const costsWithMoonshot = await request('/costs');
    assert.equal(costsWithMoonshot.status,200);
    const walletPanel = (await costsWithMoonshot.text()).match(
      /<section\b[^>]*aria-labelledby="balance-forecast-title"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(walletPanel,/Moonshot China wallet fixture/);
    assert.match(walletPanel,/MatMul wallet fixture/);
    assert.ok(walletPanel.includes(formatAlertValue('ja','7.00007','CNY','money')));
    assert.match(walletPanel,/Asia\/Shanghai/);
    await executeSql(`
      UPDATE cost_records SET mapping_version = 'moonshot/empty_daily_bill', completeness = 'unknown', reported_cost = NULL
      WHERE connection_id = '${moonshotWalletId}' AND reported_date = '${nativeDates[3].day}';
    `);
    const withdrawnReport = await request(moonshotWalletPath,{authenticated:false,headers:bearer});
    assert.equal(withdrawnReport.status,200);
    assert.deepEqual((await withdrawnReport.json()).data,{
      rows:[{...moonshotReport.rows[0],reason:'incomplete_history',observedDays:6,
        averageDailyDebit:null,exhaustionAt:null,scenarioRange:null}],
      truncated:false
    });
    await executeSql(`DELETE FROM connections WHERE id IN ('${moonshotWalletId}','${moonshotInferenceId}');`);

    const scopedUsage = await request('/usage');
    assert.equal(scopedUsage.status,200);
    const scopedUsageHtml = await scopedUsage.text();
    const allowancePanel = scopedUsageHtml.match(
      /<section\b[^>]*aria-labelledby="allowance-forecast-title"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(allowancePanel,/Resend allowance fixture/);
    assert.match(allowancePanel,/Reach newsletter fixture/);
    assert.match(allowancePanel,/reach-order\/32/);
    assert.match(allowancePanel,/Workers allowance fixture/);
    assert.ok(allowancePanel.includes(formatAlertValue('ja','0.93','USD','money')));
    for (const timestamp of [workersDay(0),workersReadAt,workersReset]) {
      assert.ok(allowancePanel.includes('datetime="' + timestamp + '"'));
    }
    assert.ok(allowancePanel.includes('https://developers.cloudflare.com/workers/platform/pricing/'));
    assert.ok(allowancePanel.includes(formatQuantity('ja','1048576','bytes')));
    for (const [meter] of paidMeters) {
      assert.ok(scopedUsageHtml.includes(providerText('ja','cloudflare','cloudflare.' + meter)));
    }
    await executeSql(`
      DELETE FROM connections WHERE id IN ('${resendAllowance}','${reachAllowance}','${workersAllowance}','${d1KvAccount}');
      DELETE FROM quota_windows WHERE connection_id = 'turso-fixture' AND metric_key = 'turso.organization_bytes_synced';
    `);

    const project = { projectId: '0e984e8d-e2a8-40f4-8256-f0f2cacacc16', from: '2026-02-01', to: '2026-03-01' };
    const projectCosts = await request('/api/v1/costs?' + new URLSearchParams(project), { authenticated: false, headers: bearer });
    assert.equal(projectCosts.status, 200);
    const projectTool = await request('/mcp', {
      authenticated: false,
      headers: { ...bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_project_costs', arguments: project } })
    });
    assert.equal(projectTool.status, 200);
    assert.deepEqual((await projectTool.json()).result.structuredContent.data.costs, (await projectCosts.json()).data);

    const settings = await (await request('/settings')).text();
    const tokenId = settings.match(/name="tokenId" value="([0-9a-f-]{36})"/i)?.[1];
    assert.ok(tokenId);
    const revoked = await request('/settings?/revokeToken', { data: { tokenId } });
    assert.equal(revoked.status, 200);
    assert.equal((await request('/api/v1/balances', { authenticated: false, headers: bearer })).status, 401);

    const channelsPath = '/alerts/channels';
    const saveScheduledReportPath = channelsPath + '?/saveScheduledReport';
    const dailyReport = {cadence:'daily',revision:'',mode:'active',severity:'critical',timeZone:'UTC'};
    assert.equal((await request(channelsPath,{authenticated:false})).status,303);
    assert.match(await (await request(channelsPath)).text(),/id="scheduled-reports"/);
    const duplicateReportZone = new URLSearchParams(dailyReport);
    duplicateReportZone.append('timeZone','Asia/Tokyo');
    assert.equal((await request(saveScheduledReportPath,{data:duplicateReportZone})).status,400);
    assert.equal((await request(saveScheduledReportPath,{data:dailyReport,headers:{origin:'https://unrelated.example'}})).status,403);
    assert.equal((await request(saveScheduledReportPath,{data:dailyReport})).status,200);
    assert.equal((await request(saveScheduledReportPath,{data:dailyReport})).status,409);

    const reportEnd = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const reportEvent = new Date(reportEnd - 43_200_000).toISOString();
    const reportFixture = join(directory,'scheduled-report.sql');
    await writeFile(reportFixture,`
      UPDATE scheduled_report_settings SET next_run_at=${reportEnd} WHERE cadence='daily';
      INSERT INTO alerts(id,connection_id,kind,created_at,resolved_at)
        VALUES ('scheduled-report-fixture','d1-fixture','connection_failed','${reportEvent}','${observedAt}');
      INSERT INTO notification_channels(kind,revision,encrypted,enabled)
        VALUES ('slack','local-fixture','invalid-local-fixture-ciphertext',1);
    `);
    await executeFixtureSql(reportFixture);
    const readReportState = () => DB.prepare(
      "SELECT o.attempts, o.state, o.scheduled_report_payload AS payload, s.revision, s.last_period_end AS periodEnd, n.last_test_at AS lastTest FROM scheduled_report_settings s CROSS JOIN notification_channels n LEFT JOIN notification_outbox o ON o.channel=n.kind AND o.scheduled_report_cadence=s.cadence WHERE s.cadence='daily'").first();
    await runLocalSchedule();
    const reportJob = await readReportState();
    assert.equal(reportJob.state,'pending');
    assert.equal(reportJob.attempts,0);
    assert.equal(reportJob.lastTest,null);
    assert.equal(reportJob.periodEnd,new Date(reportEnd).toISOString().slice(0,10));
    assert.ok(JSON.parse(reportJob.payload).counts.failures.count >= 1);
    assert.equal((await request(saveScheduledReportPath,{data:{...dailyReport,revision:reportJob.revision,mode:'muted'}})).status,200);
    assert.equal((await readReportState()).payload,null);

    const budgetEventId = 'd0000000-0000-4000-8000-000000000021';
    const upcomingRenewalId = 'd0000000-0000-4000-8000-000000000022';
    const nextDay = new Date(Date.parse(fxDate) + 86_400_000).toISOString().slice(0,10);
    const staleSince = new Date(Date.parse(observedAt) - 4 * 3_600_000).toISOString();
    const attentionFixture = join(directory,'dashboard-attention.sql');
    await writeFile(attentionFixture,`
      UPDATE connections SET last_error='invalid_credentials',last_collected_at='${staleSince}' WHERE id='d1-fixture';
      UPDATE connections SET status='connected',last_error=NULL,last_collected_at='${staleSince}' WHERE id='neon-fixture';
      UPDATE connections SET status='connected',last_collected_at='${observedAt}' WHERE id='redis-fixture';
      INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,threshold,period_start,period_end,created_at)
        VALUES ('${budgetEventId}','redis-fixture','budget_threshold','redis/example','upstash.monthly_cost','USD','money','13','10','10',
          '${fxDate}T00:00:00.000Z','${nextDay}T00:00:00.000Z','${observedAt}');
      INSERT INTO fixed_contracts(id,name,billing_mode,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        VALUES ('${upcomingRenewalId}','Priority renewal fixture','manual','monthly','${fxDate}','${nextDay}','13.02','USD','included');
      WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM x WHERE i<9)
      INSERT INTO fixed_contracts(id,name,billing_mode,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        SELECT printf('d1000000-0000-4000-8000-%012d',i),'Renewal preview fixture ' || i,'manual','monthly',
          '${fxDate}','${nextDay}','1','USD','included' FROM x;
    `);
    await executeFixtureSql(attentionFixture);
    const failedSetup = await (await request('/connections/new/cloudflare')).text();
    const savedResult = failedSetup.match(/<li data-existing-connection="d1-fixture">([\s\S]*?)<\/li>/)?.[1];
    assert.ok(savedResult);
    assert.ok(savedResult.includes('datetime="'+staleSince+'"'));
    assert.match(savedResult,/data-collection-error/);
    assert.doesNotMatch(savedResult,/invalid_credentials/);
    assert.equal((await request('/',{authenticated:false})).status,303);
    const attentionDashboard = await request('/');
    assert.equal(attentionDashboard.status,200);
    assert.match(attentionDashboard.headers.get('cache-control'),/no-store/);
    const attentionPanel = html => html.match(/<section\b[^>]*id="dashboard-attention"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    const top = attentionPanel(await attentionDashboard.text());
    assert.ok(top);
    const categories = panel => [...panel.matchAll(/data-attention-category="([^"]+)"/g)].map(match=>match[1]);
    assert.equal(categories(top).length,8);
    assert.equal(categories(top)[0],'collection');
    assert.ok(categories(top).includes('budget'));
    assert.ok(categories(top).includes('quota'));
    assert.match(top,/href="\/connections\/d1-fixture#collection-state-title"/);
    assert.match(top,/href="\/\?attention=all#dashboard-attention"/);
    const more = attentionPanel(await (await request('/?attention=all')).text());
    assert.ok(categories(more).length > categories(top).length);
    assert.ok(categories(more).includes('stale'));
    assert.ok(categories(more).includes('renewal'));
    assert.match(more,new RegExp(`href="/costs/contracts/${upcomingRenewalId}"`));
    const preciseAlert = '/alerts?alert=' + budgetEventId;
    assert.ok(top.includes('href="' + preciseAlert + '#alert-' + budgetEventId + '"'));
    assert.match(await (await request(preciseAlert)).text(),new RegExp(`id="alert-${budgetEventId}"`));

    const comparisonNow = new Date();
    const comparisonReceived = comparisonNow.toISOString();
    const comparisonToday = comparisonReceived.slice(0,10);
    const {periodStart: budgetMonthStart, periodEnd: budgetMonthEnd} = utcCalendarMonth(comparisonReceived);
    const monthComparison = getCostChangeWindows('monthToDate',comparisonNow);
    const monthlyEvidence = [];
    for (const amountSide of ['previous','current']) {
      const window = monthComparison?.[amountSide];
      if (!window) continue;
      for (let start = Date.parse(window.start); start < Date.parse(window.end); start += 86_400_000) {
        const from = new Date(start).toISOString();
        const through = new Date(start + 86_400_000).toISOString();
        const amount = amountSide === 'previous' ? '1.005' : '2.017';
        monthlyEvidence.push(`('${costConnection}','overview:${from}','${comparisonReceived}','anthropic/1','provider_api',
          '${anthropicAnalyticsCostRef}','USD','${from}','${through}','${amount}','anthropic.daily_cost',
          'daily','account','complete','${comparisonReceived}')`);
      }
    }
    const monthlyFixture = join(directory,'dashboard-monthly-insight.sql');
    const snapshotRows = monthlyEvidence.length ? `INSERT INTO cost_records(connection_id,source_record_key,source_revision,mapping_version,
      source_type,source_ref,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ${monthlyEvidence.join(',')};` : '';
    await writeFile(monthlyFixture,`${snapshotRows}
      INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
        VALUES ('${costConnection}','overview-project','Overview allocation fixture',5000,'2025-01-01T00:00:00.000Z');
      INSERT INTO fixed_contracts(id,name,billing_mode,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment)
        VALUES ('d0000000-0000-4000-8000-000000000023','Independent EUR fixed fee','manual','monthly',
          '${comparisonToday}','${comparisonToday}','29.123456','EUR','included');
      UPDATE connections SET status='connected',last_collected_at='${comparisonReceived}' WHERE id='redis-fixture';
      UPDATE connections SET status='partial',last_attempt_at=${comparisonNow.getTime()} WHERE id='d1-fixture';
      INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision)
        VALUES ('redis-fixture','redis/example','upstash.monthly_cost','USD','resource','monthly','10',0,'fixture'),
          ('paused-fixture','account','cloudflare.daily_billed_usage_cost','USD','account','daily','20',0,'fixture'),
          ('d1-fixture','account','cloudflare.daily_billed_usage_cost','USD','account','daily','30',0,'fixture');
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,
        completeness,observed_at,period_start,period_end,provider_updated_at)
        VALUES ('redis-fixture','redis/example','upstash.monthly_cost','cost','13.005','money','USD','api','actual','resource',
          'complete','${comparisonReceived}','${budgetMonthStart}','${budgetMonthEnd}','${comparisonReceived}');
      INSERT INTO budget_observations(connection_id,resource_id,metric_id,currency,generation,coverage,measurement,
        period_start,period_end,amount,observed_at,point_value,point_period_start,point_period_end,point_provider_updated_at)
        VALUES ('redis-fixture','redis/example','upstash.monthly_cost','USD',0,'resource','monthly',
          '${budgetMonthStart}','${budgetMonthEnd}','13.005','${comparisonReceived}','13.005','${budgetMonthStart}',
          '${budgetMonthEnd}','${comparisonReceived}');
      INSERT INTO quota_windows(connection_id,scope,scope_id,metric_key,kind,unit,window_type,window_cadence,origin,window_id,
        used,quota_limit,limit_kind,window_start,window_end,reset_at,observed_at,quality,coverage,source_ref)
        VALUES ('d1-fixture','account','account','cloudflare.workers_standard_metered_cpu_ms',
          'included','ms','billing','month','provider','start:${budgetMonthStart}','1024','30000000','finite','${budgetMonthStart}',
          '${budgetMonthEnd}','${budgetMonthEnd}','${comparisonReceived}','actual','complete','cloudflare.workers-paid.cpu_ms'),
          ('paused-fixture','account','account/billing-period/${currentCycle}','cloudflare.r2_standard_metered_class_a',
          'free_tier','requests','billing','','provider','start:${currentCycle}','5','1000000','finite','${currentCycle}',
          NULL,NULL,'${comparisonReceived}','actual','complete','cloudflare.billable-usage.r2-standard-class_a');
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
        observed_at,period_start)
        VALUES ('paused-fixture','account/billing-period/${currentCycle}','cloudflare.r2_standard_included_class_a',
          'limit','1000000','requests','api','actual','account','complete','${comparisonReceived}','${currentCycle}');
      INSERT INTO observations(connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,
        observed_at,period_start)
        SELECT connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at,period_start
        FROM metric_current WHERE connection_id='paused-fixture' AND metric_id='cloudflare.r2_standard_included_class_a';
      INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at)
        VALUES ('twilio-balance-usd','twilio','USD wallet fixture','connected','${comparisonReceived}',${comparisonNow.getTime()+3600_000},'${comparisonReceived}'),
          ('twilio-balance-eur','twilio','EUR wallet fixture','connected','${comparisonReceived}',${comparisonNow.getTime()+3600_000},'${comparisonReceived}');
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
        VALUES ('twilio-balance-usd','account','twilio.account_balance','balance','0','money','USD','api','actual','account','complete','${comparisonReceived}'),
          ('twilio-balance-eur','account','twilio.account_balance','balance','987654321012345.0123456789','money','EUR','api','actual','account','complete','${comparisonReceived}');`);
    await executeFixtureSql(monthlyFixture);
    const legacyQuotas = await request('/api/v1/quotas?connectionId=paused-fixture');
    assert.equal(legacyQuotas.status,200);
    assert.deepEqual((await legacyQuotas.json()).data,[]);
    const legacyExport = await request('/api/v1/exports?connectionId=paused-fixture');
    assert.equal(legacyExport.status,200);
    assert.ok((await legacyExport.json()).data.some(point => point.metricId === 'cloudflare.r2_standard_included_class_a'));
    const monthlyOverview = await request('/');
    assert.equal(monthlyOverview.status,200);
    const monthlyHtml = await monthlyOverview.text();
    assert.match(monthlyHtml,/id="dashboard-month-comparison"/);
    assert.match(monthlyHtml,/id="dashboard-month-forecast"/);
    const budgetPanel = monthlyHtml.match(/<section\b[^>]*id="dashboard-budget-progress"[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.ok(budgetPanel);
    const readyBudget = budgetPanel.match(/<li\b(?=[^>]*data-budget-connection="redis-fixture")[^>]*>[\s\S]*?<\/li>/)?.[0] ?? '';
    assert.match(readyBudget,/data-budget-state="ready"/);
    assert.match(readyBudget,/data-budget-currency="USD"/);
    assert.match(readyBudget,/data-budget-amount="13\.005"/);
    assert.match(readyBudget,/data-budget-difference="-3\.005"/);
    assert.ok(readyBudget.includes(formatAlertValue('ja','3.005','USD','money')));
    const pausedBudget = budgetPanel.match(/<li\b(?=[^>]*data-budget-connection="paused-fixture")[^>]*>[\s\S]*?<\/li>/)?.[0] ?? '';
    assert.match(pausedBudget,/data-budget-state="paused"/);
    assert.doesNotMatch(pausedBudget,/data-budget-(amount|difference)=/);
    const failedBudget = budgetPanel.match(/<li\b(?=[^>]*data-budget-connection="d1-fixture")[^>]*>[\s\S]*?<\/li>/)?.[0] ?? '';
    assert.match(failedBudget,/data-budget-state="collection_error"/);
    assert.doesNotMatch(failedBudget,/data-budget-(amount|difference)=/);
    assert.match(budgetPanel,/href="\/alerts\/rules#budget-rules"/);
    assert.match(monthlyHtml,/id="dashboard-resource-outlook"/);
    assert.match(monthlyHtml,/<li\b(?=[^>]*data-resource-connection="matmul-fixture")(?=[^>]*data-resource-state="projected")[^>]*>/);
    assert.match(monthlyHtml,/<li\b(?=[^>]*data-resource-connection="turso-fixture")(?=[^>]*data-resource-state="at_limit")[^>]*>/);
    assert.equal([...monthlyHtml.matchAll(/data-resource-connection="turso-fixture"/g)].length,1);
    const includedQuota = monthlyHtml.match(/<li\b(?=[^>]*data-resource-connection="d1-fixture")(?=[^>]*data-resource-state="available")[^>]*>[\s\S]*?<\/li>/)?.[0] ?? '';
    assert.ok(includedQuota.includes(formatQuantity('ja','1024','ms')));
    for (const [currency, amount] of [['USD','0'],['EUR','987654321012345.0123456789']]) {
      const connection = 'twilio-balance-' + currency.toLowerCase();
      const balance = monthlyHtml.match(new RegExp(`<li\\b(?=[^>]*data-overview-balance-connection="${connection}")[^>]*>[\\s\\S]*?<\\/li>`))?.[0] ?? '';
      assert.ok(balance.includes(`data-overview-balance-currency="${currency}"`));
      assert.ok(balance.includes(`data-overview-balance-amount="${amount}"`));
      assert.ok(balance.includes(formatAlertValue('ja',amount,currency,'money')));
      assert.ok(balance.includes(`href="/connections/${connection}"`));
    }
    assert.doesNotMatch(monthlyHtml,/data-overview-balance-connection="matmul-fixture"/);
    assert.match(monthlyHtml,/data-forecast-fixed-currency="EUR"/);
    assert.ok(monthlyHtml.includes(formatAlertValue('ja','29.123456','EUR','money')));
    if (monthComparison) {
      const days = String((Date.parse(monthComparison.current.end) - Date.parse(monthComparison.current.start)) / 86_400_000);
      assert.ok(monthlyHtml.includes('data-comparison-delta="' + multiplyDecimal(days,'1.012') + '"'));
      assert.match(monthlyHtml,/data-comparison-currency="USD"/);
      assert.match(monthlyHtml,/href="\/costs\/changes\?provider=anthropic&amp;period=monthToDate"/);
      assert.match(monthlyHtml,/href="\/\?breakdown=all#dashboard-month-comparison"/);
      assert.match(monthlyHtml,/<a\b(?=[^>]*data-overview-breakdown-toggle)(?=[^>]*data-sveltekit-preload-data="false")[^>]*>/);
      assert.doesNotMatch(monthlyHtml,/data-overview-breakdown="projects"/);
      const expandedBreakdown = await request('/?breakdown=all&attention=all');
      assert.equal(expandedBreakdown.status,200);
      const breakdownHtml = await expandedBreakdown.text();
      assert.match(breakdownHtml,/<[a-z]+\b(?=[^>]*data-overview-breakdown="projects")(?=[^>]*data-overview-breakdown-state="ready")[^>]*>/);
      assert.match(breakdownHtml,/<[a-z]+\b(?=[^>]*data-overview-breakdown="services")(?=[^>]*data-overview-breakdown-state="unsupported")[^>]*>/);
      assert.ok(breakdownHtml.includes('Overview allocation fixture'));
      assert.ok(breakdownHtml.includes('data-overview-breakdown-delta="' + multiplyDecimal(days,'0.506') + '"'));
      assert.match(breakdownHtml,/href="\/\?attention=all#dashboard-month-comparison"/);
      assert.match(breakdownHtml,/href="\/\?breakdown=all#dashboard-attention"/);
      assert.match(breakdownHtml,/href="\/costs\/changes\?provider=anthropic&amp;period=monthToDate&amp;dimension=projects&amp;currency=USD#cost-change-USD-projects"/);
      const detailedBreakdown = await request('/costs/changes?provider=anthropic&period=monthToDate&dimension=projects&currency=USD');
      assert.equal(detailedBreakdown.status,200);
      const focusedHtml = await detailedBreakdown.text();
      assert.match(focusedHtml,/id="cost-change-USD-projects"/);
      assert.match(focusedHtml,/data-cost-change-focus="projects"/);
      assert.ok(focusedHtml.includes('Overview allocation fixture'));
      const missingBreakdown = await request('/costs/changes?provider=anthropic&period=monthToDate&dimension=projects&currency=JPY');
      const missingHtml = await missingBreakdown.text();
      assert.equal(missingBreakdown.status,200);
      assert.match(missingHtml,/id="cost-change-JPY-projects"/);
      assert.match(missingHtml,/data-cost-change-focus-state="unavailable"/);
    } else {
      assert.match(monthlyHtml,/data-comparison-state="waiting_for_period"/);
    }

    const overviewDefaults = ['attention','financialSummary','monthOutlook','budgets','resourceOutlook','billingCycles',
      'overviewFacts','trendAndSources','observations','connectionHealth'];
    const providerDefaults = ['providerSpend','resourceSpend','providerCharts'];
    const widgetIds = html => Array.from(html.matchAll(/data-dashboard-widget="([a-zA-Z]+)"/g),match=>match[1]);
    function widgetsForm(revision,ordered,visible, intent='save') {
      const form = new URLSearchParams({revision:String(revision),intent});
      for (const id of ordered) form.append('widget',id);
      for (const id of visible) form.append('visible',id);
      return form;
    }
    assert.match(monthlyHtml,/id="dashboard-layout-editor"/);
    assert.deepEqual(widgetIds(monthlyHtml),overviewDefaults);
    const overviewAction = '/?/saveLayout&attention=all&breakdown=all';
    const overviewOrder = ['connectionHealth',...overviewDefaults.slice(0,-1)];
    const overviewVisible = overviewOrder.filter(id=>!['resourceOutlook','observations'].includes(id));
    const draftOverview = widgetsForm(0,overviewOrder,overviewVisible);
    assert.equal((await request(overviewAction,{data:draftOverview,authenticated:false})).status,303);
    assert.equal((await request(overviewAction,{data:draftOverview,headers:{origin:'https://other.example'}})).status,403);
    assert.equal((await request(overviewAction,{data:widgetsForm(0,overviewOrder.slice(0,-1),overviewVisible)})).status,400);
    const savedOverview = await request(overviewAction,{data:draftOverview});
    assert.equal(savedOverview.status,303);
    const savedOverviewUrl = new URL(savedOverview.headers.get('location'),base);
    assert.equal(savedOverviewUrl.searchParams.get('attention'),'all');
    assert.equal(savedOverviewUrl.searchParams.get('breakdown'),'all');
    assert.equal(savedOverviewUrl.hash,'#dashboard-layout-editor');
    const savedOverviewHtml = await (await request(savedOverviewUrl.pathname+savedOverviewUrl.search)).text();
    assert.deepEqual(widgetIds(savedOverviewHtml),overviewVisible);
    assert.doesNotMatch(savedOverviewHtml,/id="dashboard-resource-outlook"/);
    assert.match(savedOverviewHtml,/data-overview-balance-connection="matmul-fixture"/);
    assert.deepEqual(widgetIds(await (await request('/')).text()),overviewVisible);
    assert.equal((await request(overviewAction,{data:draftOverview})).status,409);

    const providerDashboardPath = '/dashboards/cloudflare';
    const providerScope = 'connection=d1-fixture';
    const providerAction = providerDashboardPath+'?/saveLayout&'+providerScope+'&from=2026-11-01&to=2026-11-11';
    const defaultCharts = await request(providerDashboardPath+'?'+providerScope);
    assert.deepEqual(widgetIds(await defaultCharts.text()),providerDefaults);
    const customizedCharts = await request(providerAction,{
      data:widgetsForm(0,['resourceSpend','providerCharts','providerSpend'],['resourceSpend','providerSpend'])
    });
    assert.equal(customizedCharts.status,303);
    const providerLayoutUrl = new URL(customizedCharts.headers.get('location'),base);
    assert.equal(providerLayoutUrl.searchParams.get('connection'),'d1-fixture');
    assert.equal(providerLayoutUrl.searchParams.get('from'),'2026-11-01');
    assert.equal(providerLayoutUrl.searchParams.get('to'),'2026-11-11');
    const customizedProvider = await request(providerLayoutUrl.pathname+providerLayoutUrl.search);
    const customizedProviderHtml = await customizedProvider.text();
    assert.deepEqual(widgetIds(customizedProviderHtml),['resourceSpend','providerSpend']);
    assert.match(customizedProviderHtml,/id="dashboard-charts"/);
    assert.match(customizedProviderHtml,/name="connection"/);
    assert.doesNotMatch(customizedProviderHtml,/data-metric-id=/);
    assert.equal((await request(providerDashboardPath+'?/saveLayout&connection=removed-connection',{
      data:widgetsForm(1,[],[],'reset')
    })).status,404);
    const focusedResourceId = 'd1/e9000000-0000-4000-8000-000000000007';
    const focusedResourceFixture = join(directory,'layout-resource-detail.sql');
    await writeFile(focusedResourceFixture,`
      INSERT INTO collection_resources(connection_id,resource_id,name,seen_at)
      VALUES ('d1-fixture','${focusedResourceId}','Layout evidence fixture','${observedAt}');
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,source,quality,coverage,completeness,observed_at)
      VALUES ('d1-fixture','${focusedResourceId}','cloudflare.d1_storage','gauge','1024','bytes','api','actual','resource','complete','${observedAt}');`);
    await executeFixtureSql(focusedResourceFixture);
    const resourceScope = providerScope+'&'+new URLSearchParams({resource:focusedResourceId});
    const unchangedDetail = await request(providerDashboardPath+'?'+resourceScope);
    assert.equal(unchangedDetail.status,200);
    const unchangedDetailHtml = await unchangedDetail.text();
    assert.doesNotMatch(unchangedDetailHtml,/id="dashboard-layout-editor"/);
    assert.deepEqual(widgetIds(unchangedDetailHtml),providerDefaults);
    assert.match(unchangedDetailHtml,/data-metric-id="cloudflare\.d1_storage"/);
    assert.equal((await request(providerDashboardPath+'?/saveLayout&'+resourceScope,{
      data:widgetsForm(1,[],[],'reset')
    })).status,400);
    assert.deepEqual(widgetIds(await (await request('/dashboards/upstash')).text()),providerDefaults);
    assert.equal((await request(providerAction,{data:widgetsForm(1,[],[],'reset')})).status,303);
    assert.deepEqual(widgetIds(await (await request(providerDashboardPath+'?'+providerScope)).text()),providerDefaults);
    assert.equal((await request(providerAction,{
      data:widgetsForm(2,providerDefaults,['providerCharts'])
    })).status,303);
    const focusedBillingUrl = providerDashboardPath+'?'+providerScope+'&evidence=spend';
    const focusedBillingHtml = await (await request(focusedBillingUrl)).text();
    assert.deepEqual(widgetIds(focusedBillingHtml),['providerSpend']);
    assert.match(focusedBillingHtml,/id="provider-spend-summary"/);
    assert.doesNotMatch(focusedBillingHtml,/id="dashboard-layout-editor"/);
    assert.deepEqual(widgetIds(await (await request(providerDashboardPath+'?'+providerScope)).text()),['providerCharts']);
    assert.equal((await request(providerAction,{data:widgetsForm(3,[],[],'reset')})).status,303);

    const pagerFixture = join(directory,'layout-resource-page.sql');
    await writeFile(pagerFixture,`
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('layout-runpod','runpod','Resource pager fixture','paused','${observedAt}',${Date.now()+3600000});
      INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES ('layout-runpod','account','runpod.account_balance','balance','1','money','USD','api','actual','account','complete','${observedAt}'),
        ${Array.from({length:25},(_,index)=>
          `('layout-runpod','pod/${String(index+1).padStart(2,'0')}','runpod.daily_pod_gpu_cost','gauge','2','money','USD','api','actual','resource','complete','${observedAt}')`
        ).join(',')};`);
    await executeFixtureSql(pagerFixture);
    const runpod = '/dashboards/runpod';
    assert.equal((await request(runpod+'?/saveLayout',{
      data:widgetsForm(0,providerDefaults,['resourceSpend'])
    })).status,303);
    const firstResources = await (await request(runpod)).text();
    assert.deepEqual(widgetIds(firstResources),['resourceSpend']);
    assert.equal([...firstResources.matchAll(/data-resource-spend=/g)].length,24);
    assert.doesNotMatch(firstResources,/data-metric-id=/);
    assert.match(firstResources,/name="from"/);
    const nextResourceLink = firstResources.match(/<a [^>]*href="([^"]+)" rel="next"/)?.[1];
    assert.ok(nextResourceLink);
    const resourcePage = new URL(nextResourceLink.replaceAll('&amp;','&'),base);
    assert.equal(resourcePage.searchParams.get('page'),'2');
    assert.equal(resourcePage.hash,'#resource-spend-title');
    const secondResources = await (await request(resourcePage.pathname+resourcePage.search)).text();
    assert.equal([...secondResources.matchAll(/data-resource-spend=/g)].length,1);
    assert.match(secondResources,/data-resource-spend="pod\/25"/);
    await executeSql("DELETE FROM connections WHERE id='layout-runpod'");

    const emptyLayout = await request(overviewAction,{data:widgetsForm(1,overviewDefaults,[])});
    assert.equal(emptyLayout.status,303);
    const emptyLayoutHtml = await (await request('/')).text();
    assert.deepEqual(widgetIds(emptyLayoutHtml),[]);
    assert.match(emptyLayoutHtml,/id="dashboard-layout-editor"/);
    assert.equal(attentionPanel(emptyLayoutHtml),'');
    const hiddenScopedForecast = await (await request('/?'+new URLSearchParams({connection:costConnection,currency:'USD'}))).text();
    assert.doesNotMatch(hiddenScopedForecast,/id="overview-scoped-forecast"/);
    const hiddenScopedAttention = await (await request('/?connection=d1-fixture')).text();
    assert.equal(attentionPanel(hiddenScopedAttention),'');
    assert.equal((await request(overviewAction,{data:widgetsForm(2,[],[],'reset')})).status,303);
    assert.deepEqual(widgetIds(await (await request('/')).text()),overviewDefaults);

    const scopeConnection = 'scope-connection';
    const scopeProject = 'scope-project';
    const scopeDate = new Date(Date.parse(observedAt.slice(0,10)) - 5*86_400_000);
    const scopeStart = scopeDate.toISOString();
    const scopeEnd = new Date(scopeDate.getTime()+86_400_000).toISOString();
    const scopeFixture = join(directory,'dashboard-filters.sql');
    const readings = [
      `('${scopeConnection}','account','anthropic.daily_cost','cost','42.123456','money','USD','api','actual','account','complete','${observedAt}','${scopeStart}','${scopeEnd}')`,
      `('${scopeConnection}','account','anthropic.daily_cost','cost','987654.321','money','EUR','api','actual','account','complete','${observedAt}','${scopeStart}','${scopeEnd}')`
    ];
    await writeFile(scopeFixture,`
      INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
        VALUES ('${scopeConnection}','anthropic','Scope verification fixture','paused','${observedAt}',${Date.now()+3600000});
      INSERT INTO projects(id,name) VALUES ('${scopeProject}','Scoped project fixture');
      INSERT INTO project_allocation_history(connection_id,project_id,project_name,weight_bps,effective_from)
        VALUES ('${scopeConnection}','${scopeProject}','Scoped project fixture',2500,'2025-01-01T00:00:00.000Z');
      ${['observations','metric_current'].map(table=>`INSERT INTO ${table}(connection_id,resource_id,metric_id,kind,value,unit,currency,
        source,quality,coverage,completeness,observed_at,period_start,period_end) VALUES ${readings.join(',')};`).join('\n')}
      INSERT INTO cost_records(connection_id,source_record_key,source_revision,mapping_version,
        source_type,source_ref,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ('${scopeConnection}','scoped-receipt','${observedAt}','anthropic/1','provider_api','${anthropicAnalyticsCostRef}',
          'USD','${scopeStart}','${scopeEnd}','42.123456','anthropic.daily_cost','daily','account','complete','${observedAt}');`);
    await executeFixtureSql(scopeFixture);
    const filters = new URLSearchParams({from:scopeStart.slice(0,10),to:scopeEnd.slice(0,10),connection:scopeConnection,section:'billing',currency:'USD'});
    const scopedOverview = await request('/?'+filters);
    assert.equal(scopedOverview.status,200);
    const scopedOverviewHtml = await scopedOverview.text();
    assert.match(scopedOverviewHtml,/data-filtered-observations/);
    assert.doesNotMatch(scopedOverviewHtml,/data-calendar-month-costs|987.?654/);
    assert.match(scopedOverviewHtml,/42\.123456/);
    assert.ok(scopedOverviewHtml.includes('href="/costs?' + (filters+'&provider=anthropic').replaceAll('&','&amp;') + '"'));
    assert.match(scopedOverviewHtml,/id="overview-scoped-spend"[^>]*data-overview-spend-state="partial"/);
    assert.match(scopedOverviewHtml,/data-overview-spend-observed-total="42\.123456"/);
    assert.doesNotMatch(scopedOverviewHtml,/data-overview-spend-total=/);

    const closedSpend=new URLSearchParams(filters);
    closedSpend.set('to',scopeStart.slice(0,10));
    const closedSpendPath='/?'+closedSpend;
    const closedSpendHtml=await (await request(closedSpendPath)).text();
    assert.match(closedSpendHtml,/id="overview-scoped-spend"[^>]*data-overview-spend-state="ready"/);
    assert.match(closedSpendHtml,/data-overview-spend-currency="USD"/);
    assert.match(closedSpendHtml,/data-overview-spend-total="42\.123456"/);
    assert.doesNotMatch(closedSpendHtml,/data-overview-spend-observed-total=|scoped-receipt|987.?654/);
    const firstCurrentDate = monthStart.slice(0,10);
    const firstPreviousDate = utcCalendarMonth(new Date(Date.parse(monthStart)-86_400_000).toISOString()).periodStart.slice(0,10);
    const monthlyScope = new URLSearchParams({connection:scopeConnection,section:'billing',
      currency:'USD',from:firstCurrentDate,to:firstCurrentDate});
    if (firstCurrentDate < observedAt.slice(0,10)) {
      const comparisonConnection = 'overview-period-connection';
      monthlyScope.set('connection',comparisonConnection);
      const insertMonthlyReceipt = DB.prepare(`INSERT INTO cost_records(connection_id,source_record_key,source_revision,mapping_version,
        source_type,source_ref,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES (?, ?, ?,'anthropic/1','provider_api',?,'USD',?, ?, ?,'anthropic.daily_cost','daily','account','complete',?)`);
      const monthlyReceipt = (date,amount) => {
        const start = date+'T00:00:00.000Z';
        return insertMonthlyReceipt.bind(comparisonConnection,'overview-period-'+date,observedAt,anthropicAnalyticsCostRef,
          start,new Date(Date.parse(start)+86_400_000).toISOString(),amount,observedAt);
      };
      const historicalAllocation = DB.prepare(`INSERT INTO project_allocation_history
        (connection_id,project_id,project_name,weight_bps,effective_from,effective_until)
        VALUES (?,?,'Scoped project fixture',?,?,?)`);
      await DB.batch([DB.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
        VALUES (?,'anthropic','Period comparison fixture','paused',?,0)`).bind(comparisonConnection,observedAt),
      monthlyReceipt(firstCurrentDate,'8.125'),monthlyReceipt(firstPreviousDate,'6.5'),
      historicalAllocation.bind(comparisonConnection,scopeProject,2500,firstPreviousDate+'T00:00:00.000Z',monthStart),
      historicalAllocation.bind(comparisonConnection,scopeProject,5000,monthStart,null)]);
      try {
        const monthly = await request('/?'+monthlyScope);
        assert.equal(monthly.status,200);
        const monthlyHtml = await monthly.text();
        assert.match(monthlyHtml,/id="overview-spend-comparison"[^>]*data-overview-spend-comparison-state="ready"/);
        assert.match(monthlyHtml,/data-overview-spend-total="8\.125"/);
        assert.match(monthlyHtml,/data-overview-spend-comparison-current="8\.125"/);
        assert.match(monthlyHtml,/data-overview-spend-comparison-previous="6\.5"/);
        assert.match(monthlyHtml,/data-overview-spend-comparison-delta="1\.625"/);
        assert.match(monthlyHtml,/data-overview-spend-comparison-relative="0\.25"/);
        const allocatedHtml = await (await request('/?'+monthlyScope+'&project='+scopeProject)).text();
        assert.match(allocatedHtml,/data-overview-spend-total="4\.0625"/);
        assert.match(allocatedHtml,/data-overview-spend-comparison-previous="1\.625"/);
        assert.match(allocatedHtml,/data-overview-spend-comparison-delta="2\.4375"/);
        await DB.prepare('DELETE FROM cost_records WHERE connection_id=? AND source_record_key=?')
          .bind(comparisonConnection,'overview-period-'+firstPreviousDate).run();
        const incomplete = await (await request('/?'+monthlyScope)).text();
        assert.match(incomplete,/data-overview-spend-total="8\.125"/);
        assert.match(incomplete,/data-overview-spend-comparison-state="unavailable"/);
        assert.match(incomplete,/data-overview-spend-comparison-reason="missing_days"/);
        assert.doesNotMatch(incomplete,/data-overview-spend-comparison-delta=/);
      } finally {
        await DB.prepare('DELETE FROM connections WHERE id=?').bind(comparisonConnection).run();
      }
    } else {
      const unsettledMonth = await (await request('/?'+monthlyScope)).text();
      assert.doesNotMatch(unsettledMonth,/id="overview-spend-comparison"/);
      assert.match(unsettledMonth,/data-overview-spend-state="no_complete_days"/);
    }
    const noReceiptCurrency=new URLSearchParams(closedSpend);
    noReceiptCurrency.set('currency','EUR');
    const noReceiptHtml=await (await request('/?'+noReceiptCurrency)).text();
    assert.match(noReceiptHtml,/id="overview-scoped-spend"[^>]*data-overview-spend-state="missing_currency"/);
    assert.doesNotMatch(noReceiptHtml,/data-overview-spend-total=/);
    const assignedSpend=new URLSearchParams(closedSpend);
    assignedSpend.set('project',scopeProject);
    const assignedSpendHtml=await (await request('/?'+assignedSpend)).text();
    assert.match(assignedSpendHtml,/data-overview-spend-total="10\.530864"/);
    assert.match(assignedSpendHtml,/id="dashboard-project-costs"/);
    const pagedScopeParams=new URLSearchParams({connection:scopeConnection,project:scopeProject,currency:'USD',projectPage:'2'});
    const pagedScope=await request('/?'+pagedScopeParams);
    assert.equal(pagedScope.status,200);
    const pagedScopeHtml=await pagedScope.text();
    const previousProjectLink=[...pagedScopeHtml.matchAll(/href="([^"]+#dashboard-project-costs)"/g)]
      .map(([,href])=>new URL(href.replaceAll('&amp;','&'),base))
      .find(url=>url.searchParams.get('project')===scopeProject);
    assert.ok(previousProjectLink);
    assert.equal(previousProjectLink.searchParams.has('from'),false);
    assert.equal(previousProjectLink.searchParams.has('to'),false);

    const unallocatedProject='scope-unassigned';
    await DB.prepare('INSERT INTO projects(id,name) VALUES (?,?)').bind(unallocatedProject,'Project without matching allocation').run();
    try {
      assignedSpend.set('project',unallocatedProject);
      const unallocatedSpend=await (await request('/?'+assignedSpend)).text();
      assert.match(unallocatedSpend,/data-overview-spend-state="unavailable"/);
      assert.doesNotMatch(unallocatedSpend,/data-overview-spend-total=/);
    } finally {
      await DB.prepare('DELETE FROM projects WHERE id=?').bind(unallocatedProject).run();
    }

    const waitingSpend=new URLSearchParams(closedSpend);
    for (const boundary of ['from','to']) waitingSpend.set(boundary,observedAt.slice(0,10));
    const waitingSpendHtml=await (await request('/?'+waitingSpend)).text();
    assert.match(waitingSpendHtml,/data-overview-spend-state="no_complete_days"/);
    assert.doesNotMatch(waitingSpendHtml,/data-overview-spend-total=/);

    const chooseScopeHtml=await (await request('/?currency=USD')).text();
    assert.match(chooseScopeHtml,/id="overview-scoped-spend"[^>]*data-overview-spend-state="choose_connection"/);
    const scopedCostHtml = await (await request('/costs?'+filters)).text();
    assert.match(scopedCostHtml,/42\.123456/);
    assert.doesNotMatch(scopedCostHtml,/987.?654|id="anomaly-incidents-title"/);
    const scopedProvider = await (await request('/dashboards/anthropic?'+filters)).text();
    assert.match(scopedProvider,/data-metric-id="anthropic\.daily_cost" data-currency="USD"/);
    assert.doesNotMatch(scopedProvider,/data-currency="EUR"/);
    const oneSided = new URLSearchParams(filters);
    oneSided.delete('from');
    oneSided.set('to',scopeStart.slice(0,10));
    const oneSidedProvider = await (await request('/dashboards/anthropic?'+oneSided)).text();
    assert.match(oneSidedProvider,/data-metric-id="anthropic\.daily_cost" data-currency="USD"/);
    assert.ok(oneSidedProvider.includes('href="/costs?' + (oneSided+'&provider=anthropic').replaceAll('&','&amp;') + '"'));
    const indexHtml = await (await request('/dashboards?'+filters)).text();
    assert.equal([...indexHtml.matchAll(/data-dashboard-provider=/g)].length,1);
    assert.match(indexHtml,/data-dashboard-provider="anthropic"/);
    assert.ok(indexHtml.includes('href="/dashboards/anthropic?'+filters.toString().replaceAll('&','&amp;')+'"'));
    filters.set('project',scopeProject);
    for (const route of ['/','/costs','/dashboards/anthropic']) {
      const result = await request(route+'?'+filters);
      assert.equal(result.status,200,route);
      const html = await result.text();
      assert.match(html,/id="dashboard-project-costs"/);
      assert.match(html,/10\.530864/);
      assert.doesNotMatch(html,/data-calendar-month-costs|id="provider-spend-summary"|987.?654/);
    }
    oneSided.set('project',scopeProject);
    const oneSidedProject = await (await request('/dashboards/anthropic?'+oneSided)).text();
    assert.match(oneSidedProject,/id="dashboard-project-costs"/);
    assert.match(oneSidedProject,/10\.530864/);
    const invalidScope = await (await request('/?'+filters+'&currency=EUR')).text();
    assert.match(invalidScope,/data-dashboard-filters/);
    assert.doesNotMatch(invalidScope,/data-calendar-month-costs|data-filtered-observations|id="dashboard-project-costs"|id="overview-scoped-spend"/);
    await executeSql(`DELETE FROM connections WHERE id='${scopeConnection}'; DELETE FROM projects WHERE id='${scopeProject}'`);

    const attentionRows = panel => [...panel.matchAll(
      /<li\b[^>]*data-attention-id="([^"]+)"[^>]*data-attention-category="([^"]+)"[^>]*>[\s\S]*?<\/li>/g
    )].map(([html,id,category])=>({html,id,category}));
    const loadAttentionPanel = async filters => {
      const response = await request('/?'+new URLSearchParams(filters));
      assert.equal(response.status,200);
      const panel = attentionPanel(await response.text());
      assert.ok(panel,'Expected the authenticated Overview to render scoped Attention');
      return panel;
    };
    const scopedAttentionProject = 'attention-direct-project';
    const scopedAttentionOtherProject = 'attention-other-project';
    const attentionFixtureConnection = 'scoped-attention-oci';
    const attentionStaleConnection = 'scoped-attention-stale';
    const attentionSyntheticConnection = 'scoped-attention-synthetic';
    const attentionFailedConnection = 'scoped-attention-failed';
    const attentionPausedConnection = 'scoped-attention-paused';
    const attentionDay = days => new Date(Date.parse(fxDate)+days*dayMilliseconds).toISOString().slice(0,10);
    const attentionDueAt = Date.now()+3_600_000;
    await executeSql(`
      INSERT INTO projects(id,name) VALUES ('${scopedAttentionProject}','Direct Attention project'),
        ('${scopedAttentionOtherProject}','Other Attention project');
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at,last_collected_at,last_error)
      VALUES ('${attentionFixtureConnection}','oci','Scoped OCI evidence','connected','${attentionDay(-14)}',${attentionDueAt},'${observedAt}',NULL),
        ('${attentionFailedConnection}','oci','Scoped collection failure','partial','${attentionDay(-14)}',${attentionDueAt},'${staleSince}','invalid_credentials'),
        ('${attentionStaleConnection}','oci','Scoped stale collection','connected','${attentionDay(-14)}',${attentionDueAt},'${staleSince}',NULL),
        ('${attentionPausedConnection}','oci','Scoped paused collection','paused','${attentionDay(-14)}',${attentionDueAt},'${staleSince}','upstream_error'),
        ('${attentionSyntheticConnection}','fixture','Scoped synthetic collection','connected','${attentionDay(-14)}',${attentionDueAt},NULL,'upstream_error');
    `);

    await t.test('Overview scopes collection health to the selected connection and available evidence',async () => {
      const healthCategories = ['collection','stale','no_data'];
      const health = panel => attentionRows(panel).filter(({category})=>healthCategories.includes(category));
      const filters = {provider:'oci',connection:attentionFailedConnection};
      const failure = health(await loadAttentionPanel(filters));
      assert.deepEqual(failure.map(({id})=>id),['collection:'+attentionFailedConnection]);
      assert.ok(failure[0].html.includes(`href="/connections/${attentionFailedConnection}#collection-state-title"`));
      for (const filter of [{currency:'USD'},{section:'billing'},{project:scopedAttentionProject},{from:attentionDay(-2)}]) {
        assert.deepEqual(health(await loadAttentionPanel({...filters,...filter})),[],JSON.stringify(filter));
      }
      const staleFilters = {provider:'oci',connection:attentionStaleConnection};
      const staleDay = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(new Date(staleSince));
      const stale = health(await loadAttentionPanel({...staleFilters,from:staleDay,to:staleDay}));
      assert.deepEqual(stale.map(({id})=>id),['stale:'+attentionStaleConnection]);
      assert.ok(stale[0].html.includes(`href="/connections/${attentionStaleConnection}#collection-state-title"`));
      assert.deepEqual(health(await loadAttentionPanel({...staleFilters,to:attentionDay(-4)})),[]);
      assert.deepEqual(health(await loadAttentionPanel({provider:'oci',connection:attentionPausedConnection})),[]);
      assert.deepEqual(health(await loadAttentionPanel({provider:'oci'})),[]);
      const synthetic = await request('/?connection='+attentionSyntheticConnection);
      assert.equal(synthetic.status,200);
      assert.equal(attentionPanel(await synthetic.text()),'');
    });

    await t.test('Overview filters OCI anomaly and budget candidates before the Attention limits',async () => {
      const targetDay = attentionDay(-2);
      const laterDay = attentionDay(-1);
      const targetAt = targetDay+'T12:00:00.000Z';
      const laterAt = laterDay+'T12:00:00.000Z';
      const opening = JSON.stringify({kind:'spike',expected:'5',observed:'20'});
      const payer = 'scoped-attention-oci-payer';
      await executeSql(`
        INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,
          opening_assessment,recovery_threshold,last_anomaly_day,billing_account_key)
        VALUES ('scoped-account','${attentionFixtureConnection}','oci.daily_cost','USD','${targetDay}','${targetAt}','${opening}','5','${targetDay}','${payer}'),
          ('wrong-currency-account','${attentionFixtureConnection}','oci.daily_cost','EUR','${targetDay}','${targetDay}T13:00:00.000Z','${opening}','5','${targetDay}','${payer}');
        INSERT INTO oci_cost_dimension_incidents(id,connection_id,billing_account_key,currency,scope_kind,resource_id,resource_label,
          source_record_key,receipt_observed_at,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
          last_assessed_day,last_assessed_connection_id,last_assessed_generation,acknowledged_at,healthy_days,resolved_day,resolved_at)
        VALUES ${[
          ['scoped-dimension','Scoped OCI service',targetDay,targetAt,null,null],
          ['outside-dimension','Outside date',laterDay,laterAt,null,null],
          ['acknowledged-dimension','Acknowledged service',targetDay,targetDay+'T13:00:00.000Z',laterAt,null],
          ['resolved-dimension','Resolved service',targetDay,targetDay+'T14:00:00.000Z',null,laterAt]
        ].map(([id,label,day,at,acknowledged,resolved])=>`('${id}','${attentionFixtureConnection}','${payer}','USD','service',
          'service/${id}','${label}','fixture:${id}','${at}','${day}','${at}','${opening}','5','${day}',
          '${resolved ? laterDay : day}','${attentionFixtureConnection}',0,${acknowledged ? `'${acknowledged}'` : 'NULL'},
          ${resolved ? `2,'${laterDay}','${resolved}'` : '0,NULL,NULL'})`).join(',')};
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30)
        INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,currency,unit,amount,limit_value,threshold,period_start,period_end,created_at)
        SELECT printf('scoped-budget-%02d',i),'${attentionFixtureConnection}','budget_threshold','service/' || i,
          'oci.daily_service_cost','USD','money','20','10','10','${targetDay}T00:00:00.000Z','${laterDay}T00:00:00.000Z','${targetAt}'
        FROM n WHERE i<=9
        UNION ALL
        SELECT printf('outside-budget-%02d',i),'${attentionFixtureConnection}','budget_threshold','outside/' || i,
          'oci.daily_service_cost','USD','money','21','10','10','${laterDay}T00:00:00.000Z','${attentionDay(0)}T00:00:00.000Z','${laterAt}' FROM n;
      `);
      const filters = {provider:'oci',connection:attentionFixtureConnection,section:'billing',currency:'USD',from:targetDay,to:targetDay,breakdown:'all'};
      const budgets = Array.from({length:9},(_,index)=>'budget:scoped-budget-0'+(index+1));
      const preview = await loadAttentionPanel(filters);
      assert.deepEqual(attentionRows(preview).map(({id})=>id),budgets.slice(0,8));
      const toggle = (panel, expanded) => {
        const href = [...panel.matchAll(/href="([^"]+#dashboard-attention)"/g)].map(match=>match[1])[0];
        assert.ok(href);
        const url = new URL(href.replaceAll('&amp;','&'),base);
        assert.deepEqual(Object.fromEntries(url.searchParams),expanded ? {...filters,attention:'all'} : filters);
        assert.equal(url.hash,'#dashboard-attention');
        return url.searchParams;
      };
      const expanded = await loadAttentionPanel(toggle(preview,true));
      const rows = attentionRows(expanded);
      assert.deepEqual(rows.map(({id})=>id),[...budgets,'anomaly:scoped-account','anomaly:scoped-dimension']);
      assert.ok(rows.at(-1).html.includes('Scoped OCI service'));
      assert.ok(rows.at(-1).html.includes('/costs?incident=scoped-dimension#cost-anomaly-scoped-dimension'));
      toggle(expanded,false);
    });

    await t.test('Overview shows only current scoped quota and balance evidence',async () => {
      // Pick an IANA offset whose midnight was less than an hour ago. Both observations remain fresh
      // even when the test runs far from midnight in the administrator's usual time zone.
      const hourStart = new Date();
      const utcHour = hourStart.getUTCHours();
      hourStart.setUTCMinutes(0,0,0);
      const offset = utcHour <= 12 ? -utcHour : 24-utcHour;
      const timeZone = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
      const oldAt = new Date(hourStart.getTime()-60_000).toISOString();
      const latestAt = hourStart.toISOString();
      const through = new Date(hourStart.getTime()+dayMilliseconds).toISOString();
      const oldDay = new Intl.DateTimeFormat('sv-SE',{timeZone}).format(new Date(oldAt));
      const balanceId = 'd0000000-0000-4000-8000-000000000031';
      const connection = 'scoped-quota-balance';
      const updateTimeZone = async timeZone => {
        assert.equal((await request('/settings?/save',{data:{locale:'ja',timeZone,displayCurrency:'JPY'}})).status,200);
      };
      await updateTimeZone(timeZone);
      try {
        await executeSql(`
          INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at)
          VALUES ('${connection}','oci','Scoped quota and balance','connected','${attentionDay(-14)}',${attentionDueAt},'${latestAt}');
          INSERT INTO collection_resources(connection_id,resource_id,name,seen_at)
          VALUES ('${connection}','service/keep','Scoped monetary quota','${oldAt}');
          INSERT INTO quota_windows(connection_id,scope,scope_id,metric_key,kind,unit,currency,window_type,window_cadence,
            origin,window_id,used,quota_limit,limit_kind,window_start,window_end,observed_at,quality,coverage,source_ref)
          VALUES ${[
            ['keep','money','USD','valid',oldAt,'complete'],
            ['wrong-currency','money','EUR','valid',oldAt,'complete'],
            ['no-currency','count','','valid',oldAt,'complete'],
            ['superseded-date','money','USD','old',oldAt,'complete'],
            ['superseded-date','money','USD','new',latestAt,'complete'],
            ['superseded-coverage','money','USD','old',new Date(Date.parse(oldAt)-60_000).toISOString(),'complete'],
            ['superseded-coverage','money','USD','new',oldAt,'partial']
          ].map(([scope,unit,currency,id,at,coverage])=>`('${connection}','resource','service/${scope}','oci.daily_service_cost',
            'included','${unit}','${currency}','rolling','day','provider','${id}','80','100','finite','${at}','${through}',
            '${at}','actual','${coverage}','fixture')`).join(',')};
          INSERT INTO alerts(id,connection_id,kind,created_at) VALUES ('${balanceId}','${connection}','low_balance','${oldAt}');
          INSERT INTO balance_alert_details(alert_id,resource_id,metric_id,currency,amount,threshold)
          VALUES ('${balanceId}','account','oci.daily_cost','USD','3','5');
        `);
        const filters = {connection,section:'billing',currency:'USD',from:oldDay,to:oldDay};
        const panel = await loadAttentionPanel(filters);
        const rows = attentionRows(panel);
        assert.deepEqual(rows.map(({category})=>category),['balance','quota']);
        assert.equal(rows[0].id,'balance:'+balanceId);
        assert.ok(rows[0].html.includes(`/alerts?alert=${balanceId}#alert-${balanceId}`));
        assert.ok(rows[1].html.includes('Scoped monetary quota'));
        assert.ok(rows[1].html.includes('href="/usage#quotas"'));
        await DB.prepare("UPDATE balance_alert_details SET currency='EUR' WHERE alert_id=?").bind(balanceId).run();
        assert.deepEqual(categories(await loadAttentionPanel(filters)),['quota']);
        await DB.prepare('DELETE FROM balance_alert_details WHERE alert_id=?').bind(balanceId).run();
        assert.deepEqual(categories(await loadAttentionPanel(filters)),['quota']);
        assert.deepEqual(categories(await loadAttentionPanel({connection,from:oldDay,to:oldDay})),
          ['balance','quota','quota','quota']);
      } finally {
        await DB.prepare('DELETE FROM connections WHERE id=?').bind(connection).run();
        await updateTimeZone('Asia/Tokyo');
      }
    });

    await t.test('Overview uses direct renewal scope and reopens renewals when the source charge is corrected',async () => {
      const paidId = 'd0000000-0000-4000-8000-000000000032';
      const unknownTaxId = 'd0000000-0000-4000-8000-000000000033';
      const manualId = 'd0000000-0000-4000-8000-000000000034';
      const pausedId = 'd0000000-0000-4000-8000-000000000035';
      const renewalDate = new Date().toISOString().slice(0,10);
      const invoiceEnd = new Date(Date.parse(renewalDate)+dayMilliseconds).toISOString();
      const contractDetail = '/costs/contracts/'+paidId;
      const chargeKey = 'scoped-attention-invoice';
      const contracts = [
        [paidId,'Scoped paid renewal',costConnection,scopedAttentionProject,'USD',renewalDate,'included',false],
        [unknownTaxId,'Scoped renewal tax unknown',costConnection,scopedAttentionProject,'USD',renewalDate,'unknown',false],
        [manualId,'Scoped direct manual renewal',null,scopedAttentionProject,'USD',renewalDate,'included',false],
        [pausedId,'Scoped renewal on paused account',attentionPausedConnection,scopedAttentionProject,'USD',renewalDate,'included',false],
        ['scoped-other-project','Other project renewal',costConnection,scopedAttentionOtherProject,'USD',renewalDate,'included',false],
        ['scoped-other-currency','Other currency renewal',costConnection,scopedAttentionProject,'EUR',renewalDate,'included',false],
        ['scoped-archived','Archived scoped renewal',costConnection,scopedAttentionProject,'USD',renewalDate,'included',true],
        ['scoped-outside-dates','Later scoped renewal',costConnection,scopedAttentionProject,'USD',invoiceEnd.slice(0,10),'included',false]
      ];
      await executeSql(`
        INSERT INTO fixed_contracts (id,name,billing_mode,connection_id,project_id,cadence,starts_on,first_renewal_on,
          amount,currency,tax_treatment,archived_at)
        VALUES ${contracts.map(([id,name,connection,project,currency,renewal,tax,archived])=>`('${id}','${name}',
          ${connection ? `'connection','${connection}'` : "'manual',NULL"},'${project}','monthly','${renewalDate}','${renewal}',
          '17.53','${currency}','${tax}',${archived ? `'${observedAt}'` : 'NULL'})`).join(',')};
        INSERT INTO cost_records(connection_id,resource_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,
          billing_period_start,billing_period_end,billed_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES ('${costConnection}','invoice/scope','${chargeKey}','anthropic/1','provider_api','fixture','USD','${renewalDate}T00:00:00.000Z',
          '${invoiceEnd}','17.53','anthropic.contract_invoice','billing_cycle','account','complete','${observedAt}');
      `);
      try {
        const renewalRows = panel => attentionRows(panel).filter(({category})=>category==='renewal');
        const ids = panel => renewalRows(panel).map(({id})=>id);
        const dates = {from:renewalDate,to:renewalDate};
        const filters = {...dates,connection:costConnection,provider:'anthropic',currency:'USD',section:'billing',project:scopedAttentionProject};
        const manualPanel = await loadAttentionPanel({project:scopedAttentionProject});
        assert.ok(manualPanel.includes('data-attention-id="renewal:'+manualId+'"'));
        const scopedPanel = await loadAttentionPanel(filters);
        assert.deepEqual(ids(scopedPanel),['renewal:'+paidId,'renewal:'+unknownTaxId]);
        const unknownTax = renewalRows(scopedPanel)[1].html;
        assert.ok(unknownTax.includes('Scoped renewal tax unknown'));
        assert.ok(unknownTax.includes(`datetime="${renewalDate}"`));
        assert.ok(!unknownTax.includes(formatAlertValue('ja','17.53','USD','money')));
        assert.deepEqual(ids(await loadAttentionPanel({...dates,connection:attentionPausedConnection,provider:'oci',
          currency:'USD',section:'billing',project:scopedAttentionProject})),['renewal:'+pausedId]);

        const matchPage = await (await request(contractDetail)).text();
        const choice = matchPage.match(/<option value="([^"]*)">[^<]*scoped-attention-invoice<\/option>/)?.[1];
        assert.ok(choice);
        const match = choice.replaceAll('&quot;','"').replaceAll('&#34;','"').replaceAll('&amp;','&');
        const linked = await request(contractDetail+'?/link',{data:{revision:'1',renewalOn:renewalDate,match}});
        assert.equal(linked.status,200);
        assert.deepEqual(ids(await loadAttentionPanel(filters)),['renewal:'+unknownTaxId]);
        await DB.prepare('UPDATE cost_records SET billed_cost=? WHERE connection_id=? AND source_record_key=?')
          .bind('19.53',costConnection,chargeKey).run();
        const corrected = await loadAttentionPanel(filters);
        assert.deepEqual(ids(corrected),['renewal:'+paidId,'renewal:'+unknownTaxId]);
        assert.ok(renewalRows(corrected)[0].html.includes(`href="${contractDetail}"`));
      } finally {
        await DB.batch([
          DB.prepare('DELETE FROM contract_charge_links WHERE contract_id=?').bind(paidId),
          DB.prepare('DELETE FROM fixed_contracts WHERE project_id IN (?,?)').bind(scopedAttentionProject,scopedAttentionOtherProject),
          DB.prepare('DELETE FROM cost_records WHERE connection_id=? AND source_record_key=?').bind(costConnection,chargeKey)
        ]);
      }
    });
    await DB.batch([
      DB.prepare('DELETE FROM connections WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify([
        attentionFixtureConnection,attentionFailedConnection,attentionStaleConnection,attentionPausedConnection,attentionSyntheticConnection
      ])),
      DB.prepare('DELETE FROM projects WHERE id IN (?,?)').bind(scopedAttentionProject,scopedAttentionOtherProject)
    ]);

    // Keep the demonstration record and reserve a target for one additional account.
    const capacityFixture = join(directory,'connection-capacity.sql');
    const namedConnections = providerCatalog.filter(({synthetic})=>!synthetic).slice(0,96);
    await writeFile(capacityFixture,namedConnections.map(({id}) => `
      INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES ('capacity-${id}','${id}','Capacity fixture','paused','${observedAt}',${Date.now()+3600000});
    `).join('\n'));
    await executeFixtureSql(capacityFixture);
    const additional = await request('/connections/new/fixture?/connect',{data:{label:'Beyond 100 connections'}});
    assert.equal(additional.status,200);
    const firstConnections = await (await request('/api/v1/connections?limit=100')).json();
    assert.equal(firstConnections.meta.nextCursor,'100');
    const secondConnections = await (await request('/api/v1/connections?limit=100&cursor=100')).json();
    // The two OCI connections and two balance connections join the other 105 fixtures.
    assert.equal(secondConnections.data.length,9);
    assert.equal(secondConnections.meta.nextCursor,null);
    const listedIds = new Set([...firstConnections.data,...secondConnections.data].map(({id}) => id));
    assert.equal(listedIds.size,109);
    assert.ok(listedIds.has(ociConnection) && listedIds.has(relatedOciConnection));
    const connectionsList = await (await request('/connections')).text();
    assert.match(connectionsList,/Beyond 100 connections/);
    assert.match(connectionsList,/Capacity fixture/);
  } catch (error) {
    let safe = diagnostics;
    for (const secret of [setupToken, administrator, encryptionKey]) safe = safe.replaceAll(secret, '(redacted)');
    if (safe) console.error(safe);
    throw error;
  } finally {
    if (worker && worker.exitCode === null) {
      const exited = new Promise((done) => worker.once('exit', done));
      worker.kill();
      await Promise.race([exited, delay(2000)]);
    }
    await fixturePlatform?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
