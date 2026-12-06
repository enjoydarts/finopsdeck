import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { cloudflareWorkersAllowanceForecastWrites } from '../src/lib/server/cloudflare-workers-allowance-forecast.ts';
import { loadDashboardResourceOutlook } from '../src/lib/server/dashboard-resource-outlook.ts';
import { loadOverviewScopedResourceOutlook } from '../src/lib/server/overview-scoped-resource-outlook.ts';
import { listQuotaWindows, quotaWindowWrites, type QuotaWindowView } from '../src/lib/server/quota-windows.ts';
import type { DashboardFilterState } from '../src/lib/dashboard-filters.ts';

const observedAt = '2028-02-04T12:00:00.000Z';
const now = new Date('2028-02-04T12:10:00.000Z');
const windowStart = '2028-02-01T00:00:00.000Z';
const resetAt = '2028-03-01T00:00:00.000Z';
const empty = { rows: [], truncated: false, more: false };

const connection = (id: string, providerId = 'aws', status = 'connected') => ({ id, providerId, status });

function quota(metricKey: string, fields: Partial<QuotaWindowView> = {}): QuotaWindowView {
  return {
    connectionId: 'aws', providerId: 'aws', connectionLabel: 'AWS', resourceName: null, scope: 'account', scopeId: 'account',
    metricKey, kind: 'free_tier', unit: 'requests', currency: null, used: '60', limit: '100', limitKind: 'finite',
    windowType: 'calendar', windowCadence: 'month', windowId: 'start:' + windowStart, windowStart, windowEnd: resetAt,
    resetAt, timezone: 'UTC', observedAt, quality: 'actual', coverage: 'complete', sourceRef: 'aws.freetier.usage',
    availability: 'available', remaining: '40', utilizationPercent: '60', ...fields
  };
}

function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of ['0001_initial', '0013_collection_inventory', '0014_collection_history', '0015_cost_records', '0016_quota_windows',
    '0037_reported_cost_dates', '0054_allowance_forecast_samples', '0070_cloudflare_daily_billing_receipts',
    '0079_scoped_allowance_forecasts', '0080_moonshot_wallet_receipts', '0081_cloudflare_billing_receipt_peers',
    '0083_openrouter_activity_receipts', '0112_cloudflare_workers_allowance_forecasts', '0124_issued_forecast_samples',
    '0126_cloudflare_d1_kv_allowance_forecasts',
    '0127_aimlapi_wallet_forecast_receipts']) {
    sqlite.exec(readFileSync(new URL(`../../../packages/db/migrations/${migration}.sql`, import.meta.url), 'utf8'));
  }
  const queries: { sql: string; count: number }[] = [];
  const connect = (id: string, providerId: string, status = 'connected', sources = ['matmul-billing']) => {
    sqlite.prepare(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at, lease_token,
      last_collected_at, collection_sources) VALUES (?, ?, ?, ?, '2028-01-01', 0, 'test', ?, ?)`).run(
        id, providerId, id, status, observedAt, JSON.stringify(sources.map(id => ({ id, status: 'available' }))));
    return connection(id, providerId, status);
  };
  const addBalance = (id: string, amount: string) => {
    const insert = sqlite.prepare(`INSERT INTO metric_current (connection_id, resource_id, metric_id, kind, value, unit, currency,
      source, quality, coverage, completeness, observed_at) VALUES (?, 'account', ?, ?, ?, ?, ?, 'api', 'actual', 'account', 'complete', ?)`);
    insert.run(id, 'matmul_cloud.credit_balance', 'balance', amount, 'money', 'USD', observedAt);
    insert.run(id, 'matmul_cloud.account_frozen', 'gauge', '0', 'count', '', observedAt);
  };
  const db = { prepare(sql: string) {
    return { bind(...args: SQLInputValue[]) {
      return {
        all: async () => {
          const results = sqlite.prepare(sql).all(...args);
          queries.push({ sql, count: results.length });
          return { results };
        },
        first: async () => {
          const result=sqlite.prepare(sql).get(...args) ?? null;
          queries.push({sql,count:result ? 1 : 0});
          return result;
        },
        run: () => sqlite.prepare(sql).run(...args)
      };
    } };
  } } as unknown as D1Database;
  const addAllowance = (id: string, used: string, limit = '100', options: Partial<QuotaWindowView> = {}) => {
    for (const statement of quotaWindowWrites(db, { connectionId: id, generation: 0, leaseToken: 'test' }, [
      quota('turso.organization_rows_read', { connectionId: id, providerId: 'turso', kind: 'included', unit: 'rows',
        sourceRef: 'turso.organization.subscription-limits', used, limit, ...options })
    ])) statement.run();
  };
  const close = { [Symbol.dispose]: () => sqlite.close() };
  return { db, close, connect, addBalance, addAllowance, queries, sqlite };
}

function filterScope(filters:DashboardFilterState['filters'],accounts:DashboardFilterState['accounts']):DashboardFilterState {
  return {filters,accounts,active:true,invalid:false,projects:[],sections:[]};
}

test('scoped resource outlook distinguishes historical, unauthenticated and project scopes before database reads',async()=>{
  const {db,close,queries}=database();
  using _close=close;
  const accounts=[{id:'wallet',label:'Wallet',providerId:'matmul_cloud'}];
  const options={now,timeZone:'America/Los_Angeles',authenticated:true};
  const read=(filter:DashboardFilterState['filters'],overrides:Partial<typeof options>={})=>
    loadOverviewScopedResourceOutlook(db,filterScope(filter,accounts),{...options,...overrides});
  assert.equal(await read({connection:'wallet'},{authenticated:false}),null);
  assert.equal((await read({connection:'wallet',to:'2028-02-03'}))?.scope.state,'unsupported_period');
  assert.equal((await read({connection:'wallet',from:'2028-02-05'}))?.scope.state,'unsupported_period');
  assert.equal((await read({connection:'wallet',project:'project'}))?.scope.state,'unsupported_scope');
  assert.equal((await loadOverviewScopedResourceOutlook(db,filterScope({currency:'USD'},[
    ...accounts,{id:'other',label:'Other',providerId:'matmul_cloud'}
  ]),options))?.scope.state,'choose_connection');
  assert.deepEqual(queries,[]);
});

test('scoped overview presents one forecast wallet and preserves separately observed balances in the selected civil period',async()=>{
  const {db,close,connect,addBalance,sqlite}=database();
  using _close=close;
  const forecast=connect('forecast','matmul_cloud');
  addBalance(forecast.id,'12.00');
  const raw=connect('raw','digitalocean');
  const insert=sqlite.prepare(`INSERT INTO metric_current (connection_id,resource_id,metric_id,kind,value,unit,currency,
    source,quality,coverage,completeness,observed_at) VALUES (?,'account','digitalocean.account_balance','balance',?,
    'money',?,'api','actual','account','complete',?)`);
  insert.run(raw.id,'0','USD',observedAt);
  insert.run(raw.id,'77','EUR',observedAt);
  const options={now,timeZone:'America/Los_Angeles',authenticated:true};
  const accounts=[{...forecast,label:'Forecast'},{...raw,label:'Raw'}];
  const load=(connection:string,currency='USD',from='2028-02-04')=>loadOverviewScopedResourceOutlook(db,
    filterScope({connection,currency,from,to:'2028-02-04'},accounts),options);
  const projected=await load(forecast.id);
  assert.ok(projected);
  assert.equal(projected.scope.state,'ready');
  assert.deepEqual(projected.outlook.balances?.rows.map(row=>row.balance?.amount),['12']);
  assert.deepEqual(projected.scope.observedBalances?.rows,[]);
  assert.deepEqual(projected.scope.kinds,{balance:true,allowance:false,quotas:false});
  const observed=await load(raw.id);
  assert.ok(observed);
  assert.deepEqual(observed.outlook.balances?.rows,[]);
  assert.deepEqual(observed.scope.observedBalances?.rows.map(({connectionId,value,currency,observedAt:at})=>
    [connectionId,value,currency,at]),[[raw.id,'0','USD',observedAt]]);
  assert.deepEqual((await load(raw.id,'CNY'))?.scope.kinds,{balance:false,allowance:false,quotas:false});

  sqlite.prepare("UPDATE metric_current SET observed_at='2028-02-04T07:59:59.999Z' WHERE connection_id=? AND currency='USD'").run(raw.id);
  assert.deepEqual((await load(raw.id))?.scope.observedBalances?.rows,[],'same UTC date but outside selected PST date');
  assert.equal((await load(raw.id,'USD','2028-02-03'))?.scope.observedBalances?.rows[0]?.value,'0');
  sqlite.prepare("UPDATE connections SET status='paused' WHERE id=?").run(raw.id);
  assert.equal((await load(raw.id))?.scope.state,'paused');
});

test('keeps exact quota usage and ranks close ratios before capping the preview', async () => {
  const { db, queries, close } = database();
  using _close = close;
  const limit = '1000000000000000000000000000000';
  const { balances, allowances, freeQuotas } = await loadDashboardResourceOutlook(db, {
    now, connections: [connection('aws')], windows: [
      quota('above', { used: '1000000000000000000000000000001', limit, utilizationPercent: '100.0000000000000000000000000001' }),
      quota('exact', { used: limit, limit, utilizationPercent: '100' }),
      quota('close-lower', { used: '601000000000000000000000000000', limit, utilizationPercent: '60.1' }),
      quota('close-higher', { used: '601000000000000000000000000001', limit, utilizationPercent: '60.1' }),
      quota('older-tie', { observedAt: '2028-02-04T11:30:00.000Z' }),
      quota('newer-tie'), quota('zero', { used: '0', utilizationPercent: '0' })
    ]
  });
  assert.deepEqual(balances, empty);
  assert.deepEqual(allowances, empty);
  assert.equal(queries.length, 0);
  assert.deepEqual(freeQuotas.rows.map(row => row.metricKey), ['above', 'exact', 'close-higher', 'close-lower', 'newer-tie', 'older-tie']);
  assert.deepEqual(freeQuotas.rows.slice(0, 1).map(({ used, limit, unit, utilizationPercent }) => ({ used, limit, unit, utilizationPercent })),
    [{ used: '1000000000000000000000000000001', limit, unit: 'requests', utilizationPercent: '100.0000000000000000000000000001' }]);
  assert.equal(freeQuotas.more, true);
});

test('accepts explicit zero and rejects stale, unknown, incomplete and unavailable quota evidence', async () => {
  const { db, queries, close } = database();
  using _close = close;
  const { freeQuotas } = await loadDashboardResourceOutlook(db, {
    now, connections: [connection('aws'), connection('fixture', 'fixture'), connection('paused', 'aws', 'paused')], windows: [
      quota('zero', { used: '0', utilizationPercent: '0' }), quota('missing', { used: null }),
      quota('zero-limit', { limit: '0' }), quota('negative-limit', { limit: '-1' }), quota('invalid', { used: 'x' }),
      quota('unknown', { limitKind: 'unknown', limit: null }), quota('unlimited', { limitKind: 'unlimited', limit: null }),
      quota('incomplete', { coverage: 'partial' }), quota('estimated', { quality: 'estimated' }),
      quota('manual', { quality: 'manual' }), quota('rate', { kind: 'rate_limit' }),
      quota('expired', { resetAt: '2028-02-04T11:00:00.000Z' }), quota('stale', { availability: 'stale' }),
      quota('aged', { observedAt: '2028-02-04T10:10:00.000Z' }),
      quota('future', { observedAt: '2028-02-04T12:11:00.000Z' }), quota('fixture', { providerId: 'fixture', connectionId: 'fixture' }),
      quota('paused', { connectionId: 'paused' }), quota('unlisted', { connectionId: 'unlisted' }),
      quota('wrong-provider', { providerId: 'cloudflare' })
    ]
  });
  assert.deepEqual(freeQuotas.rows.map(({ metricKey }) => metricKey), ['zero']);
  assert.equal(freeQuotas.rows[0]?.utilizationPercent, '0');
  assert.equal(freeQuotas.more, false);
  assert.equal(queries.length, 0);
});

test('suppresses only the displayed official Turso quota with the same provenance, receipt and values', async () => {
  const { db, connect, addAllowance, close } = database();
  using _close = close;
  const turso = connect('turso', 'turso');
  addAllowance('turso', '9007199254740993123456', '18014398509481986246912');
  const [official] = await listQuotaWindows(db, { authenticated: true, asOf: now.toISOString() });
  assert.ok(official);
  const { balances, allowances, freeQuotas } = await loadDashboardResourceOutlook(db, { now, connections: [turso], windows: [
    official, { ...official, sourceRef: 'turso.other' }, { ...official, sourceRef: 'turso.other' },
    { ...official, scope: 'resource' }, { ...official, windowCadence: null }
  ] });
  assert.deepEqual(balances, empty);
  assert.equal(allowances?.rows[0]?.utilizationPercent, '50');
  assert.equal(allowances?.rows[0]?.used, '9007199254740993123456');
  assert.deepEqual(freeQuotas.rows.map(({ sourceRef, scope, windowCadence }) => [sourceRef, scope, windowCadence]).sort(), [
    ['turso.organization.subscription-limits', 'account', null], ['turso.organization.subscription-limits', 'resource', 'month'],
    ['turso.other', 'account', 'month']
  ]);
  const changed = await loadDashboardResourceOutlook(db, { now, connections: [turso], windows: [{ ...official, used: '0' }] });
  assert.equal(changed.freeQuotas.rows[0]?.used, '0');
});

test('keeps Cloudflare Workers CPU in available quotas until forecast coverage is known', async () => {
  const { db, connect, close } = database();
  using _close = close;
  const cloudflare = connect('workers', 'cloudflare');
  const metricId = 'cloudflare.workers_standard_metered_cpu_ms';
  const start = '2028-01-10T07:00:00.000Z';
  const reset = '2028-02-10T07:00:00.000Z';
  const used = '18000000.125';
  const limit = '30000000';
  const job = { connectionId: cloudflare.id, generation: 0, leaseToken: 'test' };
  const quotas = [quota(metricId, { connectionId: cloudflare.id, providerId: 'cloudflare', kind: 'included', unit: 'ms', used, limit,
    sourceRef: 'cloudflare.workers-paid.cpu_ms', windowType: 'billing', timezone: null, windowStart: start,
    windowEnd: reset, resetAt: reset })];
  for (const statement of quotaWindowWrites(db, job, quotas)) statement.run();
  const [official] = await listQuotaWindows(db, { authenticated: true, asOf: now.toISOString() });
  assert.ok(official);
  const quotaOnly = await loadDashboardResourceOutlook(db, { now, connections: [cloudflare], windows: [official] });
  assert.deepEqual(quotaOnly.allowances, empty);
  assert.deepEqual(quotaOnly.freeQuotas.rows.map(row => [row.metricKey, row.used, row.unit]), [[metricId, used, 'ms']]);

  const through = '2028-02-04T00:00:00.000Z';
  for (const statement of cloudflareWorkersAllowanceForecastWrites(db, job, quotas, [
    { metricId, history: [[through, used]], usdPrices: true }
  ])) statement.run();
  const { allowances, freeQuotas } = await loadDashboardResourceOutlook(db, { now, connections: [cloudflare], windows: [
    official, { ...official, sourceRef: 'cloudflare.analytics' }, { ...official, windowType: 'calendar' }
  ] });
  assert.deepEqual(allowances?.rows.map(row => [row.connectionId, row.metricId, row.used, row.limit, row.unit, row.windowStart,
    row.resetAt, row.providerId === 'cloudflare' && row.usageThrough]), [[cloudflare.id, metricId, used, limit, 'ms', start, reset, through]]);
  assert.deepEqual(freeQuotas.rows.map(row => [row.sourceRef, row.windowType]).sort(), [
    ['cloudflare.analytics', 'billing'], ['cloudflare.workers-paid.cpu_ms', 'calendar']
  ]);
});

test('previews monthly bytes and emails while keeping distinct Reach orders and other quotas', async () => {
  const { db, connect, addAllowance, sqlite, close } = database();
  using _close = close;
  const turso = connect('turso', 'turso');
  const resend = connect('resend', 'resend');
  const hostinger = connect('hostinger', 'hostinger');
  addAllowance('turso', '1024', '2048', { metricKey: 'turso.organization_bytes_synced', unit: 'bytes' });
  addAllowance('resend', '60', '100', { providerId: 'resend', metricKey: 'resend.monthly_emails', unit: 'emails',
    sourceRef: 'resend.team.usage' });
  const reach = { providerId: 'hostinger', metricKey: 'hostinger.reach_emails_used', unit: 'emails', scope: 'resource',
    sourceRef: 'hostinger.reach.limits' } as const;
  addAllowance('hostinger', '70', '100', { ...reach, scopeId: 'reach-order/1' });
  addAllowance('hostinger', '70', '100', { ...reach, scopeId: 'reach-order/2' });
  addAllowance('hostinger', '20', '100', { ...reach, scopeId: 'reach-order/1', metricKey: 'hostinger.reach_recipients_used', unit: 'count' });
  sqlite.prepare('INSERT INTO collection_resources (connection_id, resource_id, name, seen_at) VALUES (?, ?, ?, ?)')
    .run('hostinger', 'reach-order/1', 'Newsletter', observedAt);
  const windows = await listQuotaWindows(db, { authenticated: true, asOf: now.toISOString() });
  const order = windows.find(row => row.metricKey === 'hostinger.reach_emails_used' && row.scopeId === 'reach-order/1');
  assert.ok(order);

  const result = await loadDashboardResourceOutlook(db, { now, connections: [turso, resend, hostinger], windows: [
    ...windows, { ...order, sourceRef: 'hostinger.other' }, { ...order, scopeId: 'reach-order/3' }, { ...order, scope: 'account' },
    { ...order, windowId: 'end:' + resetAt }, { ...order, observedAt: '2028-02-04T11:55:00.000Z', limit: '99' }
  ] });
  assert.deepEqual(result.allowances?.rows.map(({ providerId, metricId, scopeId, scopeLabel, unit, utilizationPercent }) =>
    [providerId, metricId, scopeId, scopeLabel, unit, utilizationPercent]), [
    ['hostinger', 'hostinger.reach_emails_used', 'reach-order/1', 'Newsletter', 'emails', '70'],
    ['hostinger', 'hostinger.reach_emails_used', 'reach-order/2', null, 'emails', '70'],
    ['resend', 'resend.monthly_emails', 'account', null, 'emails', '60'],
    ['turso', 'turso.organization_bytes_synced', 'account', null, 'bytes', '50']
  ]);
  assert.deepEqual(result.freeQuotas.rows.map(({ metricKey, scope, scopeId, sourceRef, windowId, limit }) =>
    [metricKey, scope, scopeId, sourceRef, windowId, limit]), [
    ['hostinger.reach_emails_used', 'resource', 'reach-order/1', 'hostinger.reach.limits', 'start:' + windowStart, '99'],
    ['hostinger.reach_emails_used', 'account', 'reach-order/1', 'hostinger.reach.limits', 'start:' + windowStart, '100'],
    ['hostinger.reach_emails_used', 'resource', 'reach-order/1', 'hostinger.reach.limits', 'end:' + resetAt, '100'],
    ['hostinger.reach_emails_used', 'resource', 'reach-order/1', 'hostinger.other', 'start:' + windowStart, '100'],
    ['hostinger.reach_emails_used', 'resource', 'reach-order/3', 'hostinger.reach.limits', 'start:' + windowStart, '100'],
    ['hostinger.reach_recipients_used', 'resource', 'reach-order/1', 'hostinger.reach.limits', 'start:' + windowStart, '100']
  ]);
  assert.equal(result.freeQuotas.more, false);
});

test('queries only in-scope providers, bounds the forecast candidates and shows overflow', async () => {
  const { db, connect, addBalance, addAllowance, queries, close } = database();
  using _close = close;
  connect('a-outside', 'matmul_cloud');
  addBalance('a-outside', '0');
  connect('a-outside-turso', 'turso');
  addAllowance('a-outside-turso', '100');
  const paused = connect('a-paused', 'matmul_cloud', 'paused');
  const allowances = Array.from({ length: 20 }, (_, i) => {
    const id = `turso-${i.toString().padStart(2, '0')}`;
    const c = connect(id, 'turso');
    addAllowance(id, String(i));
    return c;
  });
  const wallets = Array.from({ length: 20 }, (_, i) => {
    const id = `wallet-${i.toString().padStart(2, '0')}`;
    const c = connect(id, 'matmul_cloud');
    if (i !== 0) addBalance(id, i === 8 ? '0' : '9007199254740993.01');
    return c;
  });

  const windows = await listQuotaWindows(db, { authenticated: true, asOf: now.toISOString() });
  queries.length = 0;
  const result = await loadDashboardResourceOutlook(db, { now, connections: [paused, ...allowances, ...wallets], windows });
  assert.deepEqual(result.balances && { ...result.balances, rows: result.balances.rows.length }, { rows: 6, truncated: true, more: true });
  assert.deepEqual(result.allowances && { ...result.allowances, rows: result.allowances.rows.length }, { rows: 6, truncated: true, more: true });
  assert.equal(result.balances?.rows[0]?.connectionId, 'wallet-08');
  assert.deepEqual(result.balances?.rows[0]?.balance, { amount: '0', currency: 'USD' });
  assert.deepEqual(result.balances?.rows[1]?.balance, { amount: '9007199254740993.01', currency: 'USD' });
  assert.equal(result.allowances?.rows[0]?.connectionId, 'turso-11');
  assert.deepEqual(result.freeQuotas.rows.map(row => row.connectionId), ['turso-19', 'turso-18', 'turso-17', 'turso-16', 'turso-15', 'turso-14']);
  assert.equal(result.freeQuotas.more, true);
  assert.deepEqual(queries.map(query => query.count).sort((a, b) => a - b), [13, 117]);
});

test('previews verified Moonshot wallets with their exact native balance alongside MatMul', async () => {
  const { db, sqlite, connect, addBalance, close } = database();
  using _close = close;
  const matmul = connect('matmul', 'matmul_cloud');
  const admin = connect('moonshot-admin', 'moonshot', 'connected', [
    'moonshot-admin-organization', 'moonshot-admin-account', 'moonshot-admin-daily-bills'
  ]);
  const inference = connect('moonshot-inference', 'moonshot', 'connected', ['moonshot-inference-balance']);
  addBalance(matmul.id, '10.01');
  const insert = sqlite.prepare(`INSERT INTO metric_current (connection_id, resource_id, metric_id, kind, value, unit, currency,
    source, quality, coverage, completeness, observed_at) VALUES (?, 'account', ?, 'balance', ?, 'money', 'CNY',
    'api', 'actual', 'account', 'complete', ?)`);
  insert.run(admin.id, 'moonshot.admin_available_balance', '18.00001', observedAt);
  insert.run(inference.id, 'moonshot.available_balance', '24.12345', observedAt);
  sqlite.prepare(`INSERT INTO moonshot_wallet_receipts (connection_id, generation, billing_account_key, currency, observed_at, latest_bill_day)
    VALUES (?, 0, ?, 'CNY', ?, '2028-02-03')`).run(admin.id, await accountKey('moonshot', 'china/org-verified'), observedAt);

  const { balances } = await loadDashboardResourceOutlook(db, { now, connections: [matmul, admin, inference], windows: [] });
  assert.deepEqual(balances?.rows.map(row => [row.connectionId, row.balance, row.sampleTimeZone, row.reason]), [
    ['matmul', { amount: '10.01', currency: 'USD' }, 'UTC', 'incomplete_history'],
    ['moonshot-admin', { amount: '18.00001', currency: 'CNY' }, 'Asia/Shanghai', 'incomplete_history']
  ]);
});

test('reports one forecast failure without discarding the other sections or logging query errors', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {});
  const { db, sqlite, connect, addBalance, addAllowance, close } = database();
  using _close = close;
  const matmul = connect('wallet', 'matmul_cloud');
  const turso = connect('turso', 'turso');
  addBalance('wallet', '10');
  addAllowance('turso', '0');
  const aws = connection('aws');
  const options = { now, connections: [matmul, turso, aws], windows: [quota('aws.requests')] };
  sqlite.exec('ALTER TABLE cost_records RENAME TO private_error_detail');
  const failedBalances = await loadDashboardResourceOutlook(db, options);
  assert.equal(failedBalances.balances, null);
  assert.equal(failedBalances.allowances?.rows[0]?.utilizationPercent, '0');
  assert.equal(failedBalances.freeQuotas.rows[0]?.metricKey, 'aws.requests');
  sqlite.exec(`ALTER TABLE private_error_detail RENAME TO cost_records;
    ALTER TABLE allowance_forecast_samples RENAME TO private_error_detail`);
  const failedAllowances = await loadDashboardResourceOutlook(db, options);
  assert.equal(failedAllowances.allowances, null);
  assert.deepEqual(failedAllowances.balances?.rows[0]?.balance, { amount: '10', currency: 'USD' });
  assert.equal(failedAllowances.freeQuotas.rows[0]?.metricKey, 'aws.requests');
  assert.deepEqual(warning.mock.calls.map(call => call.arguments), [['dashboard_balance_forecasts_unavailable'], ['dashboard_allowance_forecasts_unavailable']]);
});
