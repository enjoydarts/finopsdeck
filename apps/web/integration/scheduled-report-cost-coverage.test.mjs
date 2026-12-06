import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { digestToken, encryptCredentials } from '../../../packages/core/src/security.ts';
import { accountKey, aimlapiWalletCharge, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletTransactionsSourceRef } from '../src/lib/server/aimlapi-wallet-receipts.ts';
import { githubOrganizationSummaryUrl } from '../../../packages/providers/github/billing.ts';

const built = new URL('../.svelte-kit/cloudflare/worker/wrangler.json', import.meta.url);
const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const setupAt = '2026-03-02T12:00:00.000Z';
const boundary = '2026-03-09T07:00:00.000Z';
const deliveryAt = '2026-03-09T07:05:00.000Z';
const openRouterSource = 'https://openrouter.ai/docs/api/api-reference/analytics/get-user-activity-grouped-by-endpoint';
const vercelSource = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';
const vercelScope = 'team/team_scheduled_fixture';
const cloudflareSource = 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/';
const cloudflareMetric = 'cloudflare.daily_billed_usage_cost';
const cloudflareAccount = 'c54580a701d646be83a3f19940a0b8f1';
const githubMetric = 'github.daily_metered_cost';
const githubOrganization = '739460271';
const kimiSource = 'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
const kimiMetric = 'moonshot.daily_billed_fee';
const kimiOrganization = 'synthetic-kimi-organization';
const connections = {
  openai: 'c0110000-0000-4000-8000-000000000001',
  openrouter: 'c0110000-0000-4000-8000-000000000002',
  vercel: 'c0110000-0000-4000-8000-000000000003',
  cloudflare: 'c0110000-0000-4000-8000-000000000004',
  github: 'c0110000-0000-4000-8000-000000000005',
  moonshot: 'c0110000-0000-4000-8000-000000000006',
  oci: 'c0110000-0000-4000-8000-000000000007',
  aimlapi: 'c0110000-0000-4000-8000-000000000008'
};
const webhooks = {
  slack: 'https://hooks.slack.com/services/TFIXTURE/BFIXTURE/synthetic-slack-test-token',
  discord: 'https://discord.com/api/webhooks/10000000000000001/synthetic-discord-test-token'
};
const dayMs = 86_400_000;
const token = () => randomBytes(32).toString('base64url');
const privateLabel = provider => `Synthetic private ${provider} account`;
const privateKey = provider => `synthetic-${provider}-private-key`;

function offlineWorker(entrypoint, httpTime) {
  return `
    import worker from ${JSON.stringify('./' + basename(entrypoint))};
    import { AsyncLocalStorage } from 'node:async_hooks';
    const context = new AsyncLocalStorage();
    const ActualDate = Date;
    globalThis.Date = class extends ActualDate {
      constructor(...args) { super(...(args.length ? args : [Date.now()])); }
      static now() { return context.getStore()?.now ?? ActualDate.now(); }
    };
    const clocked = handler => (event, env, ctx) => context.run({
      DB: env.DB,
      now: handler === 'scheduled' ? event.scheduledTime : ActualDate.parse(${JSON.stringify(httpTime)})
    }, () => worker[handler](event, handler === 'scheduled' ? {
      ...env, COLLECT_QUEUE: { async send() {
        await env.DB.prepare('INSERT INTO fixture_failed_enqueues DEFAULT VALUES').run();
        throw new Error('Synthetic queue enqueue failure');
      } }
    } : env, ctx));
    export default { ...worker, fetch: clocked('fetch'), scheduled: clocked('scheduled'), queue: clocked('queue') };

    const destinations = new Map(${JSON.stringify([[webhooks.slack, 'slack'], [webhooks.discord + '?wait=true', 'discord']])});
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { DB } = context.getStore();
      const kind = destinations.get(request.url);
      if (!kind || request.method !== 'POST' || request.redirect !== 'manual' || request.headers.has('authorization') ||
          request.headers.get('content-type') !== 'application/json') {
        await DB.prepare('INSERT INTO fixture_unexpected_fetches DEFAULT VALUES').run();
        throw new Error('Unexpected outbound request in offline report fixture');
      }
      await DB.prepare('INSERT INTO fixture_deliveries (channel, payload) VALUES (?, ?)')
        .bind(kind, await request.text()).run();
      const limited = await DB.prepare('DELETE FROM fixture_rate_limits WHERE channel=? RETURNING channel').bind(kind).first();
      if (limited) return new Response(null,{status:429,headers:{'Retry-After':'300'}});
      return kind === 'slack' ? new Response('ok') : Response.json({ id: '10000000000000002' });
    };
  `;
}

function utcBounds(date) {
  const start = date + 'T00:00:00.000Z';
  return [start, new Date(Date.parse(start) + dayMs).toISOString()];
}

async function seedCostEvidence(db, encryptionKey) {
  const [vercelPayer, cloudflarePayer, githubPayer, kimiPayer, ociPayer, aimlapiPayer] = await Promise.all([
    accountKey('vercel', vercelScope),
    accountKey('cloudflare', cloudflareAccount),
    accountKey('github', githubOrganization),
    accountKey('moonshot', kimiOrganization),
    accountKey('oci', 'synthetic-oci-tenancy'),
    accountKey('aimlapi', 'synthetic-aimlapi-wallet')
  ]);
  const connectionRows = [];
  for (const [provider, id] of Object.entries(connections)) {
    connectionRows.push(
      db.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
        VALUES (?,?,?,'connected',?,?)`).bind(id, provider, privateLabel(provider), setupAt, Date.parse('2026-04-01')),
      db.prepare('INSERT INTO credentials (connection_id,encrypted) VALUES (?,?)')
        .bind(id, await encryptCredentials(encryptionKey, id, { apiKey: privateKey(provider) }))
    );
  }

  const openaiDay = (date, amount, observedAt) => db.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,
     charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'openai/1','provider_api',?,'EUR',?,?,?,'openai.daily_cost','daily','account','complete',?)`)
    .bind(connections.openai, JSON.stringify([date, observedAt]), openaiOrganizationCostRef, ...utcBounds(date), amount, observedAt);
  const openRouterDay = (date, amount, receiptAmount) => {
    const metric = 'openrouter.daily_inference_cost';
    const bounds = utcBounds(date);
    const observedAt = '2026-03-08T08:00:00.000Z';
    return [
      db.prepare(`INSERT INTO cost_records
        (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,charge_period_start,
         charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES (?,?,'openrouter/2','provider_api',?,'USD',?,?,?,?,'daily','account','complete',?)`)
        .bind(connections.openrouter, JSON.stringify([metric, 'account', 'USD', ...bounds]), openRouterSource,
          ...bounds, amount, metric, observedAt),
      db.prepare('INSERT INTO openrouter_activity_receipts (connection_id,charge_date,observed_at,credit_amount,breakdowns) VALUES (?,?,?,?,?)')
        .bind(connections.openrouter, date, observedAt, receiptAmount, JSON.stringify([[['Private inference provider', receiptAmount]], null]))
    ];
  };
  const vercelDay = (date, start, end, amount, observedAt) => db.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,source_ref,focus_input_version,billing_account_key,
     billing_currency,reported_date,charge_period_start,charge_period_end,billed_cost,effective_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,'vercel/2','native_focus',?,'1.3',?,'USD',?,?,?,?,'88.125','vercel.daily_billed_cost','daily','account','complete',?)`)
    .bind(connections.vercel, JSON.stringify(['vercel.daily_billed_cost', vercelScope, 'USD', start, end]),
      vercelSource, vercelPayer, date, start, end, amount, observedAt);
  const cloudflareDay = (date, amount, adjustment) => {
    const bounds = utcBounds(date);
    return [
      db.prepare(`INSERT INTO cloudflare_daily_billing_receipts
        (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,?,?)`)
        .bind(connections.cloudflare, date, bounds[1], cloudflarePayer,
          JSON.stringify([['EUR', cloudflareMetric, amount, '2026-03-01T00:00:00.000Z', adjustment]])),
      db.prepare(`INSERT INTO cost_records
        (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
         billing_currency,charge_period_start,charge_period_end,billed_cost,effective_cost,metric_id,grain,scope,completeness,observed_at)
        VALUES (?,?,'cloudflare/1','provider_api',?,?,'EUR',?,?,?,'500',?,'daily','account','complete',?)`)
        .bind(connections.cloudflare, JSON.stringify([cloudflareMetric, 'account', 'EUR', ...bounds]),
          cloudflareSource, cloudflarePayer, ...bounds, amount, cloudflareMetric, bounds[1])
    ];
  };
  const githubOrgResource = 'organization-id/' + githubOrganization;
  const githubDay = (date, amount) => {
    const bounds = utcBounds(date);
    return db.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
       charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'github/1','provider_api',?,?,'USD',?,?,?,?,'daily','account','complete',?)`)
      .bind(connections.github, JSON.stringify([githubMetric, githubOrgResource, 'USD', ...bounds]),
        githubOrganizationSummaryUrl, githubPayer, ...bounds, amount, githubMetric, bounds[1]);
  };
  const githubWithdrawnDay = (date, observedAt) => {
    const bounds = utcBounds(date);
    return db.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
       charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'github/organization-absence','provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',?)`)
      .bind(connections.github, JSON.stringify(['github/organization-absence', githubPayer, bounds[0]]),
        githubOrganizationSummaryUrl, githubPayer, ...bounds, githubOrgResource, githubMetric, observedAt);
  };
  const kimiDay = (date, amount, observedAt) => {
    const midnight = Date.parse(utcBounds(date)[0]);
    const start = new Date(midnight - 8 * 3_600_000).toISOString();
    const end = new Date(midnight + 16 * 3_600_000).toISOString();
    return db.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
       charge_period_start,charge_period_end,reported_date,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'moonshot/1','provider_api',?,?,'CNY',?,?,?,?,?,'daily','account','complete',?)`)
      .bind(connections.moonshot, JSON.stringify([kimiMetric, kimiPayer, date]), kimiSource,
        kimiPayer, start, end, date, amount, kimiMetric, observedAt);
  };
  const walletAt='2026-03-09T06:00:00.000Z';
  const aimlapiDay=(date,amount,proof=amount,at=utcBounds(date)[1])=>[
    db.prepare(`INSERT INTO aimlapi_model_cost_days(connection_id,generation,billing_account_key,posting_date,observed_at,amount)
      VALUES (?,0,?,?,?,?)`).bind(connections.aimlapi,aimlapiPayer,date,at,proof),
    db.prepare(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,'aimlapi/2','provider_api',?,?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .bind(connections.aimlapi,JSON.stringify([aimlapiWalletCharge,aimlapiPayer,date]),aimlapiWalletTransactionsSourceRef,
        aimlapiPayer,date,...utcBounds(date),amount,aimlapiWalletCharge,at)
  ];
  // A Phoenix week contains 7 UTC closes and 8 Pacific closes at the spring DST transition.
  await db.batch([
    ...connectionRows,
    db.prepare('UPDATE connections SET last_collected_at=?,collection_sources=? WHERE id=?')
      .bind(walletAt,JSON.stringify([{id:'aimlapi-wallet',status:'available'}]),connections.aimlapi),
    db.prepare(`INSERT INTO aimlapi_wallet_forecast_receipts(connection_id,generation,billing_account_key,observed_at,collected_at,posting_date)
      VALUES (?,0,?,?,?,'2026-03-08')`).bind(connections.aimlapi,aimlapiPayer,walletAt,walletAt),
    db.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,coverage,completeness,observed_at)
      VALUES (?,'account','aimlapi.wallet_balance','balance','987','money','USD','api','actual','account','complete',?)`)
      .bind(connections.aimlapi,walletAt),
    ...aimlapiDay('2026-03-01','900'),
    ...aimlapiDay('2026-03-02','3.125000000000000009'),
    ...aimlapiDay('2026-03-03','0'),
    ...aimlapiDay('2026-03-04','902',null),
    ...aimlapiDay('2026-03-08','903','903','2026-03-09T07:01:00.000Z'),
    db.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
       charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,'synthetic-oci-daily','oci/1','provider_api',?,?,'USD',?,?,'3.25','oci.daily_cost',
        'daily','account','complete','2026-03-06T00:00:00.000Z')`)
      .bind(connections.oci, ociCostAnalysisRef, ociPayer, ...utcBounds('2026-03-02')),
    openaiDay('2026-03-01', '900', '2026-03-04T00:00:00.000Z'),
    openaiDay('2026-03-02', '12.500000000000000003', '2026-03-04T00:00:00.000Z'),
    openaiDay('2026-03-03', '-2.25', '2026-03-05T00:00:00.000Z'),
    // Waiting to deliver cannot make a receipt taken only one hour after close eligible.
    openaiDay('2026-03-05', '600', '2026-03-06T01:00:00.000Z'),
    openaiDay('2026-03-06', '700', '2026-03-08T00:00:00.000Z'),
    db.prepare('INSERT INTO openai_daily_cost_absences VALUES (?,?,?)')
      .bind(connections.openai, '2026-03-06', '2026-03-08T01:00:00.000Z'),
    ...openRouterDay('2026-03-02', '4.125000000000000009', '4.125000000000000009'),
    ...openRouterDay('2026-03-03', '0', '0'),
    ...openRouterDay('2026-03-04', '900', '901'),
    vercelDay('2026-03-01', '2026-03-01T08:00:00.000Z', '2026-03-02T08:00:00.000Z',
      '2.125000000000000007', '2026-03-02T09:00:00.000Z'),
    vercelDay('2026-03-08', '2026-03-08T08:00:00.000Z', boundary, '-2.125000000000000007', boundary),
    ...cloudflareDay('2026-03-02', '1.125000000000000009', false),
    ...cloudflareDay('2026-03-03', '-2.25', true),
    ...cloudflareDay('2026-03-04', '0', false),
    githubDay('2026-03-02', '2.123456789012345678'),
    githubDay('2026-03-03', '0'),
    githubDay('2026-03-04', '900'),
    githubWithdrawnDay('2026-03-04', '2026-03-05T01:00:00.000Z'),
    kimiDay('2026-03-01', '900', '2026-03-01T23:00:00.000Z'),
    kimiDay('2026-03-02', '0', '2026-03-02T23:00:00.000Z'),
    kimiDay('2026-03-04', '901', '2026-03-04T22:59:59.999Z'),
    kimiDay('2026-03-08', '1.23456', '2026-03-08T23:00:00.000Z')
  ]);
  return {
    payers: [vercelPayer, cloudflarePayer, githubPayer, kimiPayer, ociPayer, aimlapiPayer],
    replaceOpenAIDay: () => openaiDay('2026-03-02', '22.5', '2026-03-09T07:01:00.000Z').run(),
    replaceAimlapiDay: () => db.batch([
      db.prepare('UPDATE aimlapi_model_cost_days SET amount=? WHERE connection_id=? AND posting_date=?')
        .bind('22.5',connections.aimlapi,'2026-03-02'),
      db.prepare('UPDATE cost_records SET reported_cost=? WHERE connection_id=? AND reported_date=?')
        .bind('22.5',connections.aimlapi,'2026-03-02')
    ])
  };
}

async function withOfflineReportWorker(httpTime, run) {
  const config = JSON.parse(await readFile(built, 'utf8'));
  const builtDir = dirname(fileURLToPath(built));
  config.assets.directory = resolve(builtDir, config.assets.directory);
  const root = await mkdtemp(join(tmpdir(), 'finopsdeck-scheduled-report-cost-'));
  const bundle = join(root, 'worker');
  const fixture = join(bundle, 'scheduled-report-fixture.mjs');
  const configPath = join(root, 'wrangler.json');
  await cp(builtDir, bundle, { recursive: true, filter: path => !basename(path).startsWith('.dev.vars') });
  await writeFile(fixture, offlineWorker(config.main,httpTime));
  config.main = fixture;
  await writeFile(configPath, JSON.stringify(config));
  const setupToken = token();
  const encryptionKey = token();
  const server = createTestHarness({ root, workers: [{ configPath, secrets: {
    SETUP_TOKEN: setupToken, DATA_ENCRYPTION_KEY_V1: encryptionKey
  } }] });
  try {
    const base = (await server.listen()).url.origin;
    const worker = server.getWorker();
    const { DB } = await worker.getEnv();
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await DB.batch(unstable_splitSqlQuery(sql).map(statement => DB.prepare(statement)));
    }
    await DB.batch([
      DB.prepare('CREATE TABLE fixture_deliveries (channel TEXT NOT NULL, payload TEXT NOT NULL)'),
      DB.prepare('CREATE TABLE fixture_rate_limits (channel TEXT PRIMARY KEY)'),
      DB.prepare('CREATE TABLE fixture_unexpected_fetches (id INTEGER PRIMARY KEY)'),
      DB.prepare('CREATE TABLE fixture_failed_enqueues (id INTEGER PRIMARY KEY)')
    ]);
    const submit = (path, fields, cookie, origin = base) => server.fetch(base + path, { method: 'POST', redirect: 'manual',
      headers: { origin, ...(cookie ? { cookie, accept: 'application/json', 'x-sveltekit-action': 'true' } : { accept: 'text/html' }) },
      body: new URLSearchParams(fields) });
    const runCron = async at => {
      const result = await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: new Date(at) });
      assert.equal(result.outcome, 'ok');
    };
    await run({DB,submit,runCron,setupToken,encryptionKey});
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('weekly reports queue and deliver immutable native cost coverage to Slack and Discord', { timeout: 45_000 }, async t => {
  await withOfflineReportWorker(setupAt, async ({DB,submit,runCron,setupToken,encryptionKey}) => {
    const setup = await submit('/setup', {
      setupToken, password: token(), locale: 'en', timeZone: 'America/Phoenix', displayCurrency: 'JPY'
    });
    assert.equal(setup.status, 303);
    const cookie = setup.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ');
    assert.match(cookie, /finopsdeck_session=/);
    const action = async (name, fields) => {
      const response = await submit('/alerts/channels?/' + name, fields, cookie);
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.type, 'success');
    };
    for (const [kind, endpoint] of Object.entries(webhooks)) {
      await action('save', { kind, revision: '', endpoint, enabled: 'on' });
    }
    await action('saveScheduledReport', {
      cadence: 'weekly', revision: '', mode: 'active', severity: 'critical', timeZone: 'America/Phoenix'
    });
    const schedule = () => DB.prepare(`SELECT next_run_at AS nextRunAt,last_period_end AS lastPeriodEnd
      FROM scheduled_report_settings WHERE cadence='weekly'`).first();
    assert.deepEqual(await schedule(), { nextRunAt: Date.parse(boundary), lastPeriodEnd: null });
    const { payers, replaceOpenAIDay, replaceAimlapiDay } = await seedCostEvidence(DB, encryptionKey);
    const rows = () => DB.prepare(`SELECT id,channel,state,attempts,scheduled_report_payload AS payload,
      scheduled_report_period_end AS periodEnd FROM notification_outbox WHERE scheduled_report_cadence='weekly'
      ORDER BY channel`).all().then(({ results }) => results);
    const deliveries = () => DB.prepare('SELECT channel,payload FROM fixture_deliveries ORDER BY channel').all()
      .then(({ results }) => results.map(row => [row.channel, JSON.parse(row.payload)]));

    await t.test('seven due collections leave the due digest unchanged', async () => {
      await DB.prepare(`WITH RECURSIVE due(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM due WHERE n<7)
        INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
        SELECT 'digest-busy-' || n,'fixture','Synthetic due collection','connected',?,? FROM due`)
        .bind(setupAt,Date.parse(boundary)).run();
      await runCron(boundary);
      assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_failed_enqueues').first('count'),7);
      assert.deepEqual(await rows(),[]);
      assert.deepEqual(await schedule(),{nextRunAt:Date.parse(boundary),lastPeriodEnd:null});
    });
    await DB.prepare("DELETE FROM connections WHERE id = 'digest-busy-7'").run();
    await runCron(boundary);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_failed_enqueues').first('count'), 13);
    await DB.prepare("DELETE FROM connections WHERE id GLOB 'digest-busy-*'").run();
    assert.deepEqual(await deliveries(), []);
    const queued = await rows();
    assert.deepEqual(queued.map(({ channel, state, attempts, periodEnd }) => [channel, state, attempts, periodEnd]), [
      ['discord', 'pending', 0, '2026-03-09'], ['slack', 'pending', 0, '2026-03-09']
    ]);
    assert.equal(queued[0].payload, queued[1].payload);
    const snapshot = JSON.parse(queued[0].payload);
    const utc = { startDate: '2026-03-02', endDate: '2026-03-09', timeZone: 'UTC', days: 7 };
    const pacific = { startDate: '2026-03-01', endDate: '2026-03-09', timeZone: 'America/Los_Angeles', days: 8 };
    const shanghai = { startDate: '2026-03-02', endDate: '2026-03-09', timeZone: 'Asia/Shanghai', days: 7 };
    const expected = [
      { provider: 'openai', currency: 'EUR', amount: '10.250000000000000003', observedDays: 2, window: utc, status: 'partial' },
      { provider: 'openrouter', currency: 'USD', amount: '4.125000000000000009', observedDays: 2, window: utc, status: 'partial' },
      { provider: 'vercel', currency: 'USD', amount: '0', observedDays: 2, window: pacific, status: 'partial' }
    ];
    assert.deepEqual(snapshot.additionalCosts ?? [], expected);
    assert.deepEqual(snapshot.costs, [
      { provider: 'anthropic', currency: null, amount: null, observedDays: 0 },
      { provider: 'oci', currency: 'USD', amount: '3.25', observedDays: 1 }
    ]);
    assert.deepEqual(snapshot.billingCosts, [
      { provider: 'cloudflare', currency: 'EUR', amount: '-1.124999999999999991', observedDays: 3, window: utc, status: 'partial' },
      { provider: 'github', currency: 'USD', amount: '2.123456789012345678', observedDays: 2, window: utc, status: 'partial' },
      { provider: 'moonshot', currency: 'CNY', amount: '1.23456', observedDays: 2, window: shanghai, status: 'partial' }
    ]);
    assert.deepEqual(snapshot.aimlapiCosts,[
      {provider:'aimlapi',currency:'USD',amount:'3.125000000000000009',observedDays:2,window:utc,status:'partial'}
    ]);
    assert.ok(Buffer.byteLength(queued[0].payload) <= 8192);
    assert.deepEqual(await schedule(), { nextRunAt: Date.parse('2026-03-16T07:00:00.000Z'), lastPeriodEnd: '2026-03-09' });

    assert.equal((await replaceOpenAIDay()).meta.changes, 1);
    assert.deepEqual((await replaceAimlapiDay()).map(result=>result.meta.changes),[1,1]);
    await runCron(deliveryAt);
    const sent = queued.map(row => ({ ...row, state: 'sent', attempts: 1 }));
    assert.deepEqual(await rows(), sent);
    const messages = await deliveries();
    assert.deepEqual(messages.map(([channel]) => channel), ['discord', 'slack']);
    const message = messages[0][1].content;
    assert.deepEqual(messages, [
      ['discord', { content: message, allowed_mentions: { parse: [] }, flags: 4 }],
      ['slack', { text: message, unfurl_links: false, unfurl_media: false }]
    ]);
    assert.ok(message.length <= 1999);
    const lines = message.split('\n');
    const sourceLine = source => lines.find(line => line.includes(source)) ?? '';
    const openai = sourceLine('OpenAI Costs API');
    const openRouter = sourceLine('OpenRouter USD credit usage');
    const vercel = sourceLine('Vercel FOCUS BilledCost');
    const cloudflare = sourceLine('Cloudflare daily metered BilledCost');
    const github = sourceLine('GitHub net metered cost');
    const kimi = sourceLine('Kimi organization usage cost');
    const aimlapi=sourceLine('AI/ML API posted model usage charges');
    for (const line of [openai, openRouter, github]) {
      assert.match(line, /Mar(?:ch)? 2\b.*Mar(?:ch)? 8\b.*UTC/u);
      assert.match(line, /2\s*(?:\/|of)\s*7/u);
      assert.match(line, /partial/iu);
    }
    assert.match(openai, /EUR\s+10\.250000000000000003(?![\d.])/u);
    assert.match(openRouter, /USD\s+4\.125000000000000009(?![\d.])/u);
    assert.match(vercel, /Mar(?:ch)? 1\b.*Mar(?:ch)? 8\b.*America\/Los_Angeles/u);
    assert.match(vercel, /2\s*(?:\/|of)\s*8/u);
    assert.match(vercel, /USD\s+0(?:\.0+)?(?![\d.])/u);
    assert.match(vercel, /partial/iu);
    assert.match(cloudflare, /Mar(?:ch)? 2\b.*Mar(?:ch)? 8\b.*UTC/u);
    assert.match(cloudflare, /3\s*(?:\/|of)\s*7/u);
    assert.match(cloudflare, /-EUR\s+1\.124999999999999991(?![\d.])/u);
    assert.match(cloudflare, /partial/iu);
    assert.match(github, /USD\s+2\.123456789012345678(?![\d.])/u);
    assert.match(kimi, /Mar(?:ch)? 2\b.*Mar(?:ch)? 8\b.*Asia\/Shanghai/u);
    assert.match(kimi, /2\s*(?:\/|of)\s*7/u);
    assert.match(kimi, /CNY\s+1\.23456(?![\d.])/u);
    assert.match(kimi, /partial/iu);
    assert.match(aimlapi,/Mar(?:ch)? 2\b.*Mar(?:ch)? 8\b.*UTC/u);
    assert.match(aimlapi,/USD\s+3\.125000000000000009(?![\d.])/u);
    assert.match(aimlapi,/2\s*(?:\/|of)\s*7/u);
    assert.match(aimlapi,/partial/iu);
    assert.match(sourceLine('OCI'), /USD\s+3\.25/u);
    for (const secret of [...payers, vercelScope, cloudflareAccount, githubOrganization, kimiOrganization, setupToken, encryptionKey, 'Private inference provider',
      ...Object.values(webhooks).map(endpoint => endpoint.split('/').at(-1)),
      ...Object.entries(connections).flatMap(([provider, id]) => [id, privateLabel(provider), privateKey(provider)])]) {
      assert.ok(!message.includes(secret) && !queued[0].payload.includes(secret), 'private source data appears in report');
    }

    await runCron(deliveryAt);
    assert.deepEqual(await rows(), sent);
    assert.deepEqual(await deliveries(), messages);

    await t.test('a pre-expansion outbox snapshot remains deliverable', async () => {
      await action('saveScheduledReport', { cadence: 'daily', revision: '', mode: 'active', severity: 'critical', timeZone: 'UTC' });
      const legacy = JSON.stringify({
        startDate: '2026-03-07', endDate: '2026-03-08', costStartDate: '2026-03-07', costEndDate: '2026-03-08',
        costDays: 1, costs: [{ provider: 'oci', currency: 'USD', amount: '3.25', observedDays: 1 }],
        moreCosts: false, counts: { failures: { count: 1, atLeast: false } }
      });
      await DB.prepare(`INSERT INTO notification_outbox (channel,scheduled_report_cadence,scheduled_report_period_end,
        scheduled_report_payload,locale,time_zone,due_at) VALUES ('slack','daily','2026-03-08',?,'en','UTC',?)`)
        .bind(legacy, Date.parse('2026-03-08')).run();
      await runCron(deliveryAt);
      const restored = await DB.prepare(`SELECT state,attempts,scheduled_report_payload AS payload
        FROM notification_outbox WHERE scheduled_report_cadence='daily'`).first();
      assert.deepEqual(restored, { state: 'sent', attempts: 1, payload: legacy });
      const { results } = await DB.prepare(`SELECT payload FROM fixture_deliveries WHERE channel='slack' ORDER BY rowid`).all();
      assert.equal(results.length, 2);
      assert.match(JSON.parse(results[1].payload).text, /OCI.*USD\s+3\.25/u);
    });
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_unexpected_fetches').first('count'), 0);
  });
});

const datedCostWindow = (startDate,endDate,days) => ({startDate,endDate,timeZone:'UTC',days});
const dailySources = snapshot => ({openai:snapshot.additionalCosts?.filter(row=>row.provider==='openai'),oci:snapshot.ociDailyCosts});

async function configureDailyReport({DB,submit,setupToken},httpTime,timeZone,{checkPermissions=false}={}) {
  const setup = await submit('/setup',{setupToken,password:token(),locale:'en',timeZone,displayCurrency:'JPY'});
  assert.equal(setup.status,303);
  const owner = setup.headers.getSetCookie().map(line=>line.split(';',1)[0]).join('; ');
  assert.match(owner,/finopsdeck_session=/);
  const path = '/alerts/channels?/saveScheduledReport';
  const schedule = {cadence:'daily',revision:'',mode:'active',severity:'critical',timeZone};
  if (checkPermissions) {
    const viewer = token();
    await DB.batch([
      DB.prepare(`INSERT INTO workspace_members(id,role,status,locale,time_zone,display_currency,created_at)
        VALUES ('daily-report-viewer','viewer','active','en','UTC','USD',?)`).bind(httpTime),
      DB.prepare(`INSERT INTO workspace_member_sessions(token_hash,member_id,expires_at)
        VALUES (?,'daily-report-viewer',?)`).bind(await digestToken(viewer),Date.parse(httpTime)+dayMs)
    ]);
    const anonymous = await submit(path,schedule);
    assert.equal(anonymous.status,303);
    assert.equal(anonymous.headers.get('location'),'/login');
    assert.equal((await submit(path,schedule,'finopsdeck_session='+viewer)).status,403);
    assert.equal((await submit(path,schedule,owner,'https://unrelated.example')).status,403);
  }
  for (const [kind,endpoint] of Object.entries(webhooks)) {
    assert.equal((await submit('/alerts/channels?/save',{kind,revision:'',endpoint,enabled:'on'},owner)).status,200);
  }
  const saved = await submit(path,schedule,owner);
  assert.equal(saved.status,200);
  assert.equal((await saved.json()).type,'success');
}

async function dailyReceiptFixture(db,httpTime) {
  const sourceRefs = {openai:openaiOrganizationCostRef,oci:ociCostAnalysisRef};
  const ociPayer = await accountKey('oci','daily-report-synthetic-tenancy');
  await db.batch(Object.keys(sourceRefs).map(provider=>db.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES (?,?,?,'connected',?,?)`).bind(connections[provider],provider,privateLabel(provider),httpTime,Date.parse('2027-01-01'))));
  return (provider,date,currency,amount,observedAt) => db.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
     charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
    VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,'daily','account','complete',?)`)
    .bind(connections[provider],JSON.stringify([date,currency,observedAt]),provider+'/1',sourceRefs[provider],
      provider==='oci' ? ociPayer : null,currency,...utcBounds(date),amount,provider+'.daily_cost',observedAt);
}

const dailyOutbox = (db,periodEnd) => db.prepare(`SELECT channel,state,attempts,due_at AS dueAt,scheduled_report_payload AS payload
  FROM notification_outbox WHERE scheduled_report_cadence='daily' AND scheduled_report_period_end=? ORDER BY channel`)
  .bind(periodEnd).all().then(({results})=>results);

test('daily UTC digests select eligible OpenAI and OCI dates and retry the saved snapshot', {timeout:45_000}, async () => {
  const httpTime = '2026-12-05T12:00:00.000Z';
  await withOfflineReportWorker(httpTime,async fixture => {
    const {DB,runCron} = fixture;
    await configureDailyReport(fixture,httpTime,'UTC',{checkPermissions:true});
    const receipt = await dailyReceiptFixture(DB,httpTime);
    const end = '2026-12-06T00:00:00.000Z';
    const cutoff = '2026-12-05T00:00:00.000Z';
    const exact = '-1.000000000000000005';
    const event = (id,at) => DB.prepare(`INSERT INTO alerts(id,kind,connection_id,created_at,resolved_at)
      VALUES (?,'connection_failed',?,?,?)`).bind(id,connections.openai,at,at);
    await DB.batch([
      event('before-daily-event','2026-12-04T23:59:59.999Z'),event('inside-daily-event',cutoff),event('next-daily-event',end),
      receipt('openai','2026-12-03','USD','9','2026-12-04T23:59:59.999Z'),
      receipt('openai','2026-12-03','USD','0',cutoff),
      receipt('openai','2026-12-03','USD','97','2026-12-06T00:00:00.001Z'),
      receipt('oci','2026-12-02','EUR','10','2026-12-04T23:59:59.999Z'),
      receipt('oci','2026-12-02','EUR',exact,'2026-12-05T00:00:00.001Z'),
      receipt('oci','2026-12-02','EUR','98','2026-12-06T00:00:00.001Z'),
      receipt('openai','2026-12-04','USD','99','2026-12-05T23:59:59.999Z'),
      receipt('oci','2026-12-03','EUR','100','2026-12-05T23:59:59.999Z')
    ]);
    await runCron('2026-12-05T23:59:59.999Z');
    assert.deepEqual(await dailyOutbox(DB,'2026-12-06'),[]);
    await runCron(end);
    const queued = await dailyOutbox(DB,'2026-12-06');
    assert.deepEqual(queued.map(({channel,state,attempts})=>[channel,state,attempts]),[['discord','pending',0],['slack','pending',0]]);
    assert.equal(queued[0].payload,queued[1].payload);
    const snapshot = JSON.parse(queued[0].payload);
    assert.deepEqual(dailySources(snapshot),{
      openai:[{provider:'openai',currency:'USD',amount:'0',observedDays:1,window:datedCostWindow('2026-12-03','2026-12-04',1),status:'complete'}],
      oci:[{provider:'oci',currency:'EUR',amount:exact,observedDays:1,window:datedCostWindow('2026-12-02','2026-12-03',1),status:'complete'}]
    });
    assert.equal(snapshot.startDate,'2026-12-05');
    assert.equal(snapshot.endDate,'2026-12-06');
    assert.deepEqual(snapshot.counts.failures,{count:1,atLeast:false});
    assert.ok(snapshot.costs.every(row=>row.provider!=='oci'));
    assert.ok(Buffer.byteLength(queued[0].payload)<=8192);

    await DB.prepare("INSERT INTO fixture_rate_limits VALUES ('slack')").run();
    await runCron(end);
    const waiting = await dailyOutbox(DB,'2026-12-06');
    assert.deepEqual(waiting.map(({channel,state,attempts})=>[channel,state,attempts]),[['discord','sent',1],['slack','pending',1]]);
    assert.equal(waiting[1].dueAt,Date.parse('2026-12-06T00:05:00.000Z'));
    await DB.batch([
      receipt('openai','2026-12-03','USD','41','2026-12-06T00:01:00.000Z'),
      receipt('oci','2026-12-02','EUR','42','2026-12-06T00:01:00.000Z')
    ]);
    await runCron('2026-12-06T00:04:59.999Z');
    assert.deepEqual(await dailyOutbox(DB,'2026-12-06'),waiting);
    await runCron('2026-12-06T00:05:00.000Z');
    const sent = await dailyOutbox(DB,'2026-12-06');
    assert.deepEqual(sent.map(({channel,state,attempts,payload})=>[channel,state,attempts,payload]),
      [['discord','sent',1,queued[0].payload],['slack','sent',2,queued[0].payload]]);
    const attempts = await DB.prepare('SELECT channel,payload FROM fixture_deliveries ORDER BY channel,rowid').all().then(({results})=>results);
    assert.deepEqual(attempts.map(({channel})=>channel),['discord','slack','slack']);
    assert.equal(attempts[1].payload,attempts[2].payload);
    const message = JSON.parse(attempts[0].payload).content;
    assert.equal(message,JSON.parse(attempts[1].payload).text);
    const openaiLine = message.split('\n').find(line=>line.includes('OpenAI Costs API')) ?? '';
    const ociLine = message.split('\n').find(line=>line.includes('OCI')) ?? '';
    assert.match(openaiLine,/Dec(?:ember)? 3\b.*UTC/u);
    assert.match(openaiLine,/USD\s+0(?:\.0+)?(?![\d.])/u);
    assert.match(ociLine,/Dec(?:ember)? 2\b.*UTC/u);
    assert.match(ociLine,/-EUR\s+1\.000000000000000005(?![\d.])/u);
    for (const line of [openaiLine,ociLine]) assert.match(line,/1\s*(?:\/|of)\s*1/u);

    await runCron('2026-12-07T00:05:00.000Z');
    const next = await dailyOutbox(DB,'2026-12-07');
    assert.equal(next.length,2);
    const nextSnapshot = JSON.parse(next[0].payload);
    assert.deepEqual(dailySources(nextSnapshot),{
      openai:[{provider:'openai',currency:'USD',amount:null,observedDays:0,window:datedCostWindow('2026-12-04','2026-12-05',1),status:'unavailable'}],
      oci:[{provider:'oci',currency:'EUR',amount:null,observedDays:0,window:datedCostWindow('2026-12-03','2026-12-04',1),status:'unavailable'}]
    });
    assert.equal(nextSnapshot.startDate,'2026-12-06');
    assert.equal(nextSnapshot.endDate,'2026-12-07');
    assert.deepEqual(nextSnapshot.counts.failures,{count:1,atLeast:false});
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_unexpected_fetches').first('count'),0);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_failed_enqueues').first('count'),0);
  });
});

test('daily London digests use zero or two UTC cost dates across DST changes', {timeout:45_000}, async () => {
  const httpTime = '2026-03-29T12:00:00.000Z';
  await withOfflineReportWorker(httpTime,async fixture => {
    const {DB,runCron} = fixture;
    await configureDailyReport(fixture,httpTime,'Europe/London');
    const receipt = await dailyReceiptFixture(DB,httpTime);
    await DB.batch([
      receipt('openai','2026-03-27','EUR','90','2026-03-29T00:00:00.000Z'),
      receipt('oci','2026-03-26','USD','91','2026-03-29T00:00:00.000Z'),
      receipt('openai','2026-10-22','EUR','2.5','2026-10-24T00:00:00.000Z'),
      receipt('oci','2026-10-21','USD','0','2026-10-24T00:00:00.000Z'),
      receipt('oci','2026-10-22','USD','3.125000000000000009','2026-10-25T00:00:00.000Z')
    ]);
    await runCron('2026-03-29T23:05:00.000Z');
    const spring = await dailyOutbox(DB,'2026-03-30');
    assert.equal(spring.length,2);
    const noDays = JSON.parse(spring[0].payload);
    assert.equal(noDays.startDate,'2026-03-29');
    assert.equal(noDays.endDate,'2026-03-30');
    assert.deepEqual(dailySources(noDays),{
      openai:[{provider:'openai',currency:null,amount:null,observedDays:0,window:datedCostWindow('2026-03-27','2026-03-27',0),status:'no_closed_days'}],
      oci:[{provider:'oci',currency:null,amount:null,observedDays:0,window:datedCostWindow('2026-03-26','2026-03-26',0),status:'no_closed_days'}]
    });
    await runCron('2026-03-29T23:10:00.000Z');
    assert.ok((await dailyOutbox(DB,'2026-03-30')).every(({state})=>state==='sent'));

    await runCron('2026-10-26T00:05:00.000Z');
    const autumn = await dailyOutbox(DB,'2026-10-26');
    assert.equal(autumn.length,2);
    const twoDays = JSON.parse(autumn[0].payload);
    assert.equal(twoDays.startDate,'2026-10-25');
    assert.equal(twoDays.endDate,'2026-10-26');
    assert.deepEqual(dailySources(twoDays),{
      openai:[{provider:'openai',currency:'EUR',amount:'2.5',observedDays:1,window:datedCostWindow('2026-10-22','2026-10-24',2),status:'partial'}],
      oci:[{provider:'oci',currency:'USD',amount:'3.125000000000000009',observedDays:2,window:datedCostWindow('2026-10-21','2026-10-23',2),status:'complete'}]
    });
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_unexpected_fetches').first('count'),0);
    assert.equal(await DB.prepare('SELECT count(*) AS count FROM fixture_failed_enqueues').first('count'),0);
  });
});
