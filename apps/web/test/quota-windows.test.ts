import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { normalizeQuotaWindow, quotaUtilizationPercent, type QuotaWindow } from '../../../packages/plugin-sdk/src/quota.ts';
import type { ProviderObservation } from '../../../packages/plugin-sdk/src/types.ts';
import { collectProviderPage } from '../../../packages/providers/src/index.ts';
import { mapProviderQuotaWindows, retiredProviderQuotaMetrics } from '../../../packages/providers/src/quota-mapping.ts';
import { listQuotaWindows, quotaWindowWrites, retireScopedQuotaWindows } from '../src/lib/server/quota-windows.ts';

const start = '2026-11-03T00:00:00.000Z';
const observedAt = '2026-11-30T00:00:00.000Z';
const end = '2026-12-03T00:00:00.000Z';
const later = '2026-12-03T01:00:00.000Z';
const auth = { authenticated: true, asOf: later };

const quota: QuotaWindow = {
  connectionId: 'first', scopeId: 'account', scope: 'account', metricKey: 'cloudflare.workers_standard_metered_requests',
  used: '110', limit: '100', limitKind: 'finite', unit: 'requests', currency: null, kind: 'included',
  windowType: 'billing', windowCadence: 'month', windowStart: start, windowEnd: end, resetAt: end, timezone: null,
  observedAt, sourceRef: 'cloudflare.workers-paid.requests', quality: 'actual', coverage: 'complete'
};

test('Hostinger Reach quotas require an exact active UTC month and the same order identity', () => {
  const periodStart='2026-11-01T00:00:00.000Z', periodEnd='2026-12-01T00:00:00.000Z';
  const used:ProviderObservation = {metricId:'hostinger.reach_emails_used',resourceId:'reach-order/81',kind:'gauge',
    value:'0',unit:'emails',observedAt,periodStart,periodEnd,resetAt:periodEnd,source:'api',quality:'actual',coverage:'resource',completeness:'complete'};
  const limit:ProviderObservation = {...used,metricId:'hostinger.reach_emails_limit',kind:'limit',value:'50'};
  const [window] = mapProviderQuotaWindows('hostinger','first',[used,limit]);
  assert.deepEqual([window?.scopeId,window?.used,window?.limit,window?.resetAt,window?.timezone],['reach-order/81','0','50',periodEnd,'UTC']);
  assert.deepEqual(mapProviderQuotaWindows('hostinger','first',[used,{...limit,resourceId:'reach-order/82'}]),[]);
  assert.deepEqual(mapProviderQuotaWindows('hostinger','first',[{...used,resourceId:'reach-order/invalid'},{...limit,resourceId:'reach-order/invalid'}]),[]);
  assert.deepEqual(mapProviderQuotaWindows('hostinger','first',[{...used,periodStart:start},{...limit,periodStart:start}]),[]);
  assert.deepEqual(mapProviderQuotaWindows('hostinger','first',[{...used,observedAt:periodEnd},{...limit,observedAt:periodEnd}]),[]);
});

test('communication allowances preserve report scope, known boundaries and explicit zero', () => {
  const used:ProviderObservation = {metricId:'mailtrap.cycle_sending_sent_used',resourceId:'billing/subscription',kind:'gauge',
    value:'0',unit:'emails',observedAt,periodStart:start,periodEnd:end,resetAt:end,
    source:'api',quality:'actual',coverage:'account',completeness:'complete'};
  const limit:ProviderObservation = {...used,metricId:'mailtrap.cycle_sending_sent_limit',kind:'limit',value:'0'};
  const [cycle] = mapProviderQuotaWindows('mailtrap','connection',[used,limit]);
  assert.deepEqual([cycle?.scopeId,cycle?.used,cycle?.limit,cycle?.windowStart,cycle?.resetAt,cycle?.timezone],
    ['account','0','0',start,end,null]);
  for (const invalid of [{...limit,resourceId:'account/42/sending'}, {...limit,periodStart:undefined}, {...limit,observedAt:later}]) {
    assert.deepEqual(mapProviderQuotaWindows('mailtrap','connection',[used,invalid]),[]);
  }
  const credits:ProviderObservation = {...used,metricId:'sendgrid.emails_used',resourceId:'account',value:'100',
    periodStart:undefined,periodEnd:undefined,resetAt:undefined};
  const allowance:ProviderObservation = {...credits,metricId:'sendgrid.email_limit',kind:'limit',value:'80'};
  const [sendGrid] = mapProviderQuotaWindows('sendgrid','connection',[credits,allowance]);
  assert.deepEqual([sendGrid?.scopeId,sendGrid?.used,sendGrid?.limit,sendGrid?.windowStart,sendGrid?.resetAt,sendGrid?.timezone],
    ['account','100','80',null,null,null]);
  assert.deepEqual(retiredProviderQuotaMetrics('sendgrid',[credits.metricId],[]),[]);
  assert.deepEqual(retiredProviderQuotaMetrics('sendgrid',[credits.metricId,allowance.metricId],[]),[credits.metricId]);
});

test('Turso quotas require the same active resource and UTC window and retain an explicit unlimited allowance',() => {
  const usage:ProviderObservation = {metricId:'turso.organization_rows_read',resourceId:'organization/demo',kind:'period_total',
    value:'100',unit:'rows',observedAt,periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-12-01T00:00:00.000Z',
    resetAt:'2026-12-01T00:00:00.000Z',source:'api',quality:'actual',completeness:'complete',coverage:'account'};
  const limit:ProviderObservation = {...usage,metricId:'turso.active_plan_rows_read_limit',kind:'limit',value:'0',quotaLimitKind:'unlimited'};
  const windows=mapProviderQuotaWindows('turso','first',[usage,limit]);
  assert.deepEqual(windows.map(window=>[window.used,window.limit,window.limitKind,window.timezone]),[['100',null,'unlimited','UTC']]);
  assert.equal(quotaUtilizationPercent(windows[0]!),null);
  assert.deepEqual(mapProviderQuotaWindows('turso','first',[usage,{...limit,resourceId:'organization/other'}]),[]);
  assert.deepEqual(mapProviderQuotaWindows('turso','first',[usage,{...limit,periodEnd:undefined}]),[]);
  assert.deepEqual(retiredProviderQuotaMetrics('turso',[limit.metricId],[]),[usage.metricId]);
});

test('quota quantities preserve measured zero and exact overage without deriving ratios from missing or zero limits', () => {
  assert.equal(quotaUtilizationPercent(quota), '110');
  assert.equal(quotaUtilizationPercent({ ...quota, used: '0' }), '0');
  assert.equal(quotaUtilizationPercent({ ...quota, used: null }), null);
  assert.equal(quotaUtilizationPercent({ ...quota, limit: '0' }), null);
  assert.equal(quotaUtilizationPercent({ ...quota, limit: null, limitKind: 'unlimited' }), null);
  assert.equal(quotaUtilizationPercent({ ...quota, limit: null, limitKind: 'unknown' }), null);
  assert.equal(quotaUtilizationPercent({ ...quota, used: '9007199254740993', limit: '9007199254740992' }), '100.00000000000001');
  assert.equal(quotaUtilizationPercent({ ...quota, used: '79.999999999', limit: '100' }), '79.999999');
  assert.throws(() => normalizeQuotaWindow({ ...quota, limit: null }));
  assert.throws(() => normalizeQuotaWindow({ ...quota, limitKind: 'unlimited' }));
  assert.throws(() => normalizeQuotaWindow({ ...quota, unit: 'money' }));
  assert.throws(() => normalizeQuotaWindow({ ...quota, windowEnd: start }));
});

function observation(metricId: string, value: string, details: Partial<ProviderObservation> = {}): ProviderObservation {
  return {
    metricId, value, resourceId: 'account/billing-period/' + start, kind: 'period_total', unit: 'requests',
    coverage: 'account', completeness: 'unknown', source: 'api', quality: 'actual', periodStart: start,
    observedAt, ...details
  };
}

test('Cloudflare does not normalize legacy nominal billing allowances or usage alone', () => {
  const used = observation('cloudflare.workers_standard_metered_requests', '12500000');
  const limit = observation('cloudflare.workers_standard_included_requests', '10000000', { kind: 'limit' });
  const r2Used = observation('cloudflare.r2_standard_metered_storage', '10125000000', { unit: 'byte_months' });
  const r2Limit = observation('cloudflare.r2_standard_included_storage', '10000000000', { unit: 'byte_months', kind: 'limit' });
  assert.deepEqual(mapProviderQuotaWindows('cloudflare', 'first', [used, limit, r2Used, r2Limit]), []);
  assert.deepEqual(mapProviderQuotaWindows('cloudflare', 'first', [used]), []);
});

const cloudflareAccountId = 'a'.repeat(32);
function workersAllowance(meter: 'requests' | 'cpu_ms', unit: 'requests' | 'ms', used: string, limit: string) {
  const measured = observation('cloudflare.workers_standard_metered_' + meter, used, {
    unit, periodEnd: end, resetAt: end, completeness: 'complete', quotaAccountId: cloudflareAccountId
  });
  const allowance: ProviderObservation = { ...measured, metricId: 'cloudflare.workers_standard_included_' + meter,
    value: limit, kind: 'limit', quotaLimitKind: 'finite' };
  return { measured, allowance };
}

test('Cloudflare pairs verified Workers requests and CPU with the exact current monthly billing period', () => {
  const requests = workersAllowance('requests', 'requests', '0', '10000000');
  const cpu = workersAllowance('cpu_ms', 'ms', '31500000.75', '30000000');
  const windows = mapProviderQuotaWindows('cloudflare', 'first', [requests.measured, requests.allowance, cpu.measured, cpu.allowance]);
  assert.deepEqual(windows.map((row) => [row.metricKey, row.kind, row.scope, row.scopeId, row.windowType, row.windowCadence,
    row.windowStart, row.windowEnd, row.resetAt, row.timezone, row.unit, row.used, row.limit, row.limitKind, row.coverage,
    row.sourceRef, quotaUtilizationPercent(row)]), [
    ['cloudflare.workers_standard_metered_requests', 'included', 'account', 'account', 'billing', 'month', start, end, end, null,
      'requests', '0', '10000000', 'finite', 'complete', 'cloudflare.workers-paid.requests', '0'],
    ['cloudflare.workers_standard_metered_cpu_ms', 'included', 'account', 'account', 'billing', 'month', start, end, end, null,
      'ms', '31500000.75', '30000000', 'finite', 'complete', 'cloudflare.workers-paid.cpu_ms', '105.000002']
  ]);
});

test('Cloudflare publishes verified limits with null usage when exact complete usage is unavailable', () => {
  const { measured, allowance } = workersAllowance('requests', 'requests', '100', '10000000');
  const map = (...points: ProviderObservation[]) => mapProviderQuotaWindows('cloudflare', 'first', points);
  const [limitOnly] = map(allowance);
  assert.equal(limitOnly?.metricKey, measured.metricId);
  assert.equal(limitOnly?.used, null);
  assert.equal(limitOnly?.limit, '10000000');
  assert.equal(limitOnly?.limitKind, 'finite');
  assert.equal(quotaUtilizationPercent(limitOnly!), null);
  for (const mismatch of [
    { resourceId: 'workers/script' }, { coverage: 'resource' }, { unit: 'count' }, { kind: 'gauge' },
    { completeness: 'partial' }, { completeness: 'unknown' }, { periodStart: undefined }, { periodEnd: undefined },
    { periodEnd: later }, { resetAt: undefined }, { resetAt: later }, { observedAt: '2026-11-29T00:00:00.000Z' },
    { quotaAccountId: undefined }, { quotaAccountId: 'b'.repeat(32) }, { source: 'fixture' }, { quality: 'estimated' }, { value: '-1' }
  ] satisfies Partial<ProviderObservation>[]) {
    assert.deepEqual(map(allowance, { ...measured, ...mismatch }), [limitOnly], JSON.stringify(mismatch));
  }
  assert.deepEqual(map(allowance, measured, { ...measured, value: '999' }), [limitOnly]);
});

test('Cloudflare rejects ambiguous, unverified or inactive limits', () => {
  const { measured, allowance } = workersAllowance('requests', 'requests', '100', '10000000');
  const map = (...points: ProviderObservation[]) => mapProviderQuotaWindows('cloudflare', 'first', points);
  assert.deepEqual(map(measured, allowance, { ...allowance, value: '5000000' }), []);
  assert.deepEqual(map(measured, allowance, { ...allowance, periodEnd: later, resetAt: later }), []);
  assert.equal(map({ ...allowance, observedAt: start })[0]?.limit, '10000000');
  for (const mismatch of [
    { resourceId: 'account' }, { coverage: 'resource' }, { unit: 'count' }, { kind: 'gauge' }, { completeness: 'unknown' },
    { periodStart: undefined }, { periodEnd: undefined }, { resetAt: undefined }, { resetAt: later },
    { observedAt: end }, { observedAt: '2026-11-02T00:00:00.000Z' }, { observedAt: '2026-11-31T00:00:00.000Z' }, { currency: 'USD' },
    { quotaAccountId: undefined }, { quotaAccountId: 'not-an-account' }, { quotaLimitKind: undefined },
    { quotaLimitKind: 'unlimited' }, { source: 'fixture' }, { quality: 'estimated' }
  ] satisfies Partial<ProviderObservation>[]) {
    assert.deepEqual(map(measured, { ...allowance, ...mismatch }), [], JSON.stringify(mismatch));
  }
});

test('Cloudflare leaves R2 without a verified quota even when metering has exact billing boundaries', () => {
  const { measured, allowance } = workersAllowance('requests', 'requests', '120', '100');
  const r2Used = { ...measured, metricId: 'cloudflare.r2_standard_metered_class_a' };
  const r2Limit = { ...allowance, metricId: 'cloudflare.r2_standard_included_class_a' };
  assert.deepEqual(mapProviderQuotaWindows('cloudflare', 'first', [r2Used, r2Limit]), []);
});

const paidOperations = [
  ['d1', 'rows_read', 'rows', '25000000000'],
  ['d1', 'rows_written', 'rows', '50000000'],
  ['kv', 'keys_read', 'count', '10000000'],
  ['kv', 'keys_written', 'count', '1000000'],
  ['kv', 'keys_deleted', 'count', '1000000'],
  ['kv', 'list_requests', 'requests', '1000000']
] as const;

function operationAllowance([product, name, unit, limit]: typeof paidOperations[number], value = '0') {
  const measured = observation(`cloudflare.${product}_metered_${name}`, value, {
    unit, periodEnd: end, resetAt: end, completeness: 'complete', quotaAccountId: cloudflareAccountId
  });
  const allowance: ProviderObservation = { ...measured, metricId: `cloudflare.${product}_included_${name}`,
    value: limit, kind: 'limit', quotaLimitKind: 'finite' };
  return { measured, allowance };
}

test('Cloudflare normalizes the six Workers Paid D1 and KV operations into account billing allowances', () => {
  const points = paidOperations.flatMap((meter, index) => Object.values(operationAllowance(meter, String(index))));
  const windows = mapProviderQuotaWindows('cloudflare', 'first', points);
  assert.deepEqual(windows.map(({ metricKey, unit, used, limit, sourceRef }) => [metricKey, unit, used, limit, sourceRef]),
    paidOperations.map(([product, name, unit, limit], index) => [
      `cloudflare.${product}_metered_${name}`, unit, String(index), limit, `cloudflare.workers-paid.${product}.${name}`
    ]));
  for (const row of windows) {
    assert.deepEqual([row.scopeId, row.scope, row.kind, row.limitKind, row.windowType, row.windowCadence,
      row.windowStart, row.windowEnd, row.resetAt, row.quality, row.coverage],
    ['account', 'account', 'included', 'finite', 'billing', 'month', start, end, end, 'actual', 'complete']);
  }
});

test('Cloudflare pairs D1 and KV allowances only with their own integer metering and the same evidence', () => {
  const read = operationAllowance(paidOperations[0]);
  const write = operationAllowance(paidOperations[1]);
  const opposite = mapProviderQuotaWindows('cloudflare', 'first', [read.allowance, write.measured]);
  assert.deepEqual(opposite.map(({ metricKey, used }) => [metricKey, used]), [['cloudflare.d1_metered_rows_read', null]]);
  for (const meter of paidOperations) {
    const { allowance, measured } = operationAllowance(meter);
    for (const mismatch of [{ value: '1.5' }, { quotaAccountId: 'b'.repeat(32) }, { periodEnd: later },
      { resourceId: 'd1/sample' }, { observedAt: '2026-11-29T00:00:00.000Z' }]) {
      const [window] = mapProviderQuotaWindows('cloudflare', 'first', [allowance, { ...measured, ...mismatch }]);
      assert.equal(window?.used, null, JSON.stringify([meter, mismatch]));
    }
    for (const invalid of [{ value: '1' }, { value: '1.5' }, { observedAt: end }, { quotaAccountId: undefined }]) {
      assert.deepEqual(mapProviderQuotaWindows('cloudflare', 'first', [{ ...allowance, ...invalid }, measured]), []);
    }
    assert.deepEqual(mapProviderQuotaWindows('cloudflare', 'first', [measured]), []);
  }
});

test('PostHog pairs USD spending with the current product cap from the same explicit billing period', () => {
  const used = observation('posthog.product_spend', '31.25', {
    kind: 'gauge', resourceId: 'product/analytics', unit: 'money', currency: 'USD', coverage: 'resource', periodEnd: end
  });
  const limit = { ...used, metricId: 'posthog.product_spend_limit', kind: 'limit' as const, value: '50' };
  const [window] = mapProviderQuotaWindows('posthog', 'first', [used, limit]);
  assert.equal(window?.scopeId, 'product/analytics');
  assert.equal(window?.currency, 'USD');
  assert.equal(window?.windowStart, start);
  assert.equal(window?.windowEnd, end);
  assert.equal(window?.kind, 'hard_limit');
  assert.equal(quotaUtilizationPercent(window!), '62.5');
  for (const change of [
    { resourceId: 'product/replay' }, { currency: 'EUR' }, { periodEnd: later }, { metricId: 'posthog.product_next_period_spend_limit' }
  ]) {
    assert.deepEqual(mapProviderQuotaWindows('posthog', 'first', [used, { ...limit, ...change }]), []);
  }
  assert.deepEqual(mapProviderQuotaWindows('posthog', 'first', [
    { ...used, periodEnd: undefined }, { ...limit, periodEnd: undefined }
  ]), []);
});

test('UpCloud pairs its measured transfer with accrued allowance from the same monthly snapshot', () => {
  const periodStart = '2026-11-01T00:00:00.000Z';
  const periodEnd = '2026-12-01T00:00:00.000Z';
  const measuredAt = '2026-11-29T23:00:00.000Z';
  const used = observation('upcloud.current_month_network_usage_bytes','0',{
    kind:'gauge',resourceId:'account',unit:'bytes',periodStart,periodEnd,providerUpdatedAt:measuredAt
  });
  const limit = {...used,kind:'limit' as const,metricId:'upcloud.accumulated_network_quota_bytes',value:'1024'};
  const [quota] = mapProviderQuotaWindows('upcloud','upcloud',[used,limit]);
  assert.deepEqual([quota?.used,quota?.limit,quota?.kind,quota?.windowStart,quota?.windowEnd,quota?.observedAt],
    ['0','1024','included',periodStart,periodEnd,measuredAt]);
  for (const incorrect of [{...limit,quality:'estimated' as const},
    {...limit,metricId:'upcloud.projected_monthly_network_quota_bytes'}, {...limit,providerUpdatedAt:periodStart}]) {
    assert.deepEqual(mapProviderQuotaWindows('upcloud','upcloud',[used,incorrect]),[]);
  }
});

test('only same-database documented Upstash units and measurement bases are paired', () => {
  const redis = (id: string, value: string, details: Partial<ProviderObservation> = {}) => observation('upstash.' + id, value, {
    resourceId: 'redis/one', periodStart: undefined, coverage: 'resource', unit: 'bytes', ...details
  });
  const bandwidth = redis('daily_bandwidth_bytes', '0');
  const bandwidthLimit = redis('daily_bandwidth_limit_bytes', '100', { kind: 'limit' });
  const storage = redis('current_storage_bytes', '120', { kind: 'gauge' });
  const diskLimit = redis('disk_limit_bytes', '100', { kind: 'limit' });
  const lookalikes = [
    redis('monthly_requests', '500000', { unit: 'requests' }),
    redis('request_limit', '500000', { kind: 'limit', unit: 'commands' }),
    redis('daily_commands', '500000', { unit: 'commands' }),
    redis('configured_memory_limit_bytes', '100', { kind: 'limit' }),
    redis('monthly_cost', '2', { kind: 'cost', unit: 'money', currency: 'USD' }),
    redis('monthly_budget', '30', { kind: 'limit', unit: 'money', currency: 'USD' })
  ];
  const matched = mapProviderQuotaWindows('upstash', 'first', [bandwidth, bandwidthLimit, storage, diskLimit, ...lookalikes]);
  assert.deepEqual(matched.map((row) => [row.metricKey, row.kind, row.scopeId, row.windowType, row.windowCadence, row.resetAt, row.used]), [
    ['upstash.daily_bandwidth_bytes', 'hard_limit', 'redis/one', 'calendar', 'day', null, '0'],
    ['upstash.current_storage_bytes', 'hard_limit', 'redis/one', 'instant', null, null, '120']
  ]);
  assert.deepEqual(mapProviderQuotaWindows('upstash', 'first', [bandwidth, { ...bandwidthLimit, resourceId: 'redis/two' }]), []);
  assert.deepEqual(mapProviderQuotaWindows('upstash', 'first', [bandwidth, { ...bandwidthLimit, periodStart: start }]), []);
  assert.deepEqual(mapProviderQuotaWindows('upstash', 'first', [bandwidth, { ...bandwidthLimit, quality: 'estimated' }]), []);
  assert.deepEqual(mapProviderQuotaWindows('openrouter', 'first', [
    observation('openrouter.credits_purchased', '100', { kind: 'limit', unit: 'money', currency: 'USD' }),
    observation('openrouter.credits_used', '56', { unit: 'money', currency: 'USD' }),
    observation('openrouter.remaining_credits', '44', { kind: 'balance', unit: 'money', currency: 'USD' })
  ]), []);
});

test('a Cloudflare billable usage fixture retains Workers quantity when subscription evidence is unavailable', async () => {
  const accountId = 'a'.repeat(32);
  const cloudflare = await collectProviderPage('cloudflare', { accountId, apiKey: 'fixture' }, observedAt, undefined, async (input) => {
    if (!String(input).endsWith('/billable-usage')) return new Response(null, { status: 403 });
    return Response.json({ success: true, errors: [], result: [{
      ChargeCategory: 'Usage', BillingAccountId: accountId, BillingCurrency: 'USD', BillingPeriodStart: start,
      SubscriptionId: 'sample-subscription', ServiceName: 'Workers Standard Requests', ConsumedUnit: 'Requests',
      ConsumedQuantity: 10_500_000, ContractedCost: 0.15
    }] });
  });
  assert.equal(cloudflare.observations.find(row => row.metricId === 'cloudflare.workers_standard_metered_requests')?.value, '10500000');
  assert.deepEqual(mapProviderQuotaWindows('cloudflare', 'cf', cloudflare.observations), []);
});

test('fixture-backed Upstash collector pages normalize quotas using measured limits in the same database', async () => {
  const upstash = await collectProviderPage('upstash', { email: 'fixture@example.com', apiKey: 'fixture' },
    observedAt, undefined, async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v2/redis/databases') return Response.json([
        { database_id: 'sample-db', database_name: 'Paired facts' },
        { database_id: 'other-db', database_name: 'Missing limits' }
      ]);
      if (url.pathname === '/v2/redis/database/sample-db') {
        assert.equal(url.searchParams.get('credentials'), 'hide');
        return Response.json({ database_id: 'sample-db', db_daily_bandwidth_limit: 100, db_disk_threshold: 100 });
      }
      if (url.pathname === '/v2/redis/database/other-db') return Response.json({ database_id: 'other-db' });
      return Response.json({ dailybandwidth: 0, current_storage: 25 });
    });
  assert.deepEqual(mapProviderQuotaWindows('upstash', 'redis', upstash.observations).map((row) => [
    row.sourceRef, row.scopeId, quotaUtilizationPercent(row)
  ]), [['upstash.redis.daily-bandwidth', 'redis/sample-db', '0'], ['upstash.redis.current-storage', 'redis/sample-db', '25']]);
});

test('Upstash classifies only exact command bounds on a documented unlimited plan and preserves the source integer', async () => {
  for (const [value, plan, expected] of [
    ['9223372036854775807', 'Pay as You Go', 'unlimited'],
    ['9223372036854775808', 'Pay as You Go', 'unlimited'],
    ['9223372036854775807', 'Enterprise', 'unknown'],
    ['9223372036854775806', 'Pay as You Go', 'finite'],
    ['500000', 'free', 'finite']
  ] as const) {
    const page = await collectProviderPage('upstash', { email: 'fixture@example.com', apiKey: 'fixture', databaseId: 'sample-db' },
      observedAt, undefined, async input => new URL(String(input)).pathname.endsWith('/database/sample-db')
        ? new Response(`{"database_id":"sample-db","database_type":"${plan}","db_request_limit":${value},"db_disk_threshold":${value}}`, {headers: {'content-type': 'application/json'}})
        : Response.json({ current_storage: 10 }));
    assert.equal(page.observations.find(row => row.metricId === 'upstash.request_limit')?.value, value);
    const windows = mapProviderQuotaWindows('upstash', 'redis', page.observations);
    const commands = windows.find(row => row.metricKey === 'upstash.request_limit');
    assert.equal(commands?.limitKind, expected);
    assert.equal(commands?.used, null);
    assert.equal(commands?.limit, expected === 'finite' ? value : null);
    assert.equal(windows.find(row => row.metricKey === 'upstash.current_storage_bytes')?.limit, value);
  }
});

test('quota reads are authenticated and connection scoped, with idempotent corrections and no regression to an older window', async () => {
  using sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial.sql', '0013_collection_inventory.sql', '0016_quota_windows.sql']) {
    sqlite.exec(readFileSync(new URL(`../../../packages/db/migrations/${name}`, import.meta.url), 'utf8'));
  }
  sqlite.exec(`INSERT INTO connections (id, provider_id, label, status, created_at, due_at, generation, lease_token) VALUES
    ('first', 'cloudflare', 'First', 'connected', '', 0, 1, 'lease'),
    ('second', 'cloudflare', 'Second', 'connected', '', 0, 1, 'lease')`);
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return { bind: (...values: SQLInputValue[]) => prepare(query, values), run: () => stmt.run(...args), all: () => ({ results: stmt.all(...args) }) };
  }
  const db = { prepare } as unknown as D1Database;
  async function write(connectionId: string, windows: QuotaWindow[], generation = 1) {
    for (const statement of quotaWindowWrites(db, { connectionId, generation, leaseToken: 'lease' }, windows)) await statement.run();
  }

  await write('first', [quota]);
  await write('first', [quota]);
  await write('first', [{ ...quota, used: '98', observedAt: later }], 0);
  await write('first', [{ ...quota, used: '0', observedAt: '2026-11-30T00:30:00.000Z' }]);
  await write('first', [quota]);
  await write('second', [{ ...quota, connectionId: 'second', used: '9007199254740993.125' }]);
  const first = await listQuotaWindows(db, { ...auth, connectionId: 'first' });
  assert.deepEqual(first.map((row) => [row.connectionId, row.used, row.utilizationPercent, row.availability]), [['first', '0', '0', 'stale']]);
  assert.deepEqual(await listQuotaWindows(db, { ...auth, authenticated: false }), []);
  assert.deepEqual(await listQuotaWindows(db, { ...auth, scopeId: 'account' }), []);
  assert.deepEqual(await listQuotaWindows(db, { ...auth, connectionId: 'first', scopeId: 'redis/one' }), []);
  assert.deepEqual((await listQuotaWindows(db, auth)).map((row) => [row.connectionId, row.used]), [
    ['first', '0'], ['second', '9007199254740993.125']
  ]);
  const near = { ...auth, connectionId: 'first', asOf: '2026-11-30T01:00:00.000Z' };
  assert.equal((await listQuotaWindows(db, near))[0]?.availability, 'available');
  sqlite.exec("UPDATE connections SET status = 'paused' WHERE id = 'first'");
  assert.equal((await listQuotaWindows(db, near))[0]?.availability, 'stale');
  sqlite.exec("UPDATE connections SET status = 'connected' WHERE id = 'first'");

  const nextEnd = '2027-01-03T00:00:00.000Z';
  const next = { ...quota, windowStart: end, windowEnd: nextEnd, resetAt: nextEnd, used: '1', observedAt: later };
  await write('first', [next]);
  await write('first', [{ ...quota, used: '22', observedAt: '2026-12-03T01:20:00.000Z' }]);
  const current = await listQuotaWindows(db, { authenticated: true, connectionId: 'first', asOf: '2026-12-03T01:30:00.000Z' });
  assert.deepEqual(current.map((row) => [row.windowStart, row.used, row.availability]), [[end, '1', 'available']]);
  const stored = sqlite.prepare('SELECT window_start, used FROM quota_windows WHERE connection_id = ? ORDER BY window_start').all('first');
  assert.deepEqual(stored.map((row) => [row.window_start, row.used]), [[start, '22'], [end, '1']]);
  assert.throws(() => quotaWindowWrites(db, { connectionId: 'second', generation: 1, leaseToken: 'lease' }, [quota]));

  await write('first', [{ ...next, quality: 'manual', used: '9' }]);
  const withManual = await listQuotaWindows(db, { ...auth, connectionId: 'first', scopeId: 'account' });
  assert.deepEqual(withManual.map((row) => [row.quality, row.used]), [['manual', '9'], ['actual', '1']]);

  const narrowed = { ...auth, connectionId:'first', asOf:'2026-12-03T01:30:00.000Z' };
  const workers = {ids:[quota.metricKey],other:false};
  assert.deepEqual(await listQuotaWindows(db,{...narrowed,sectionMetrics:workers,observedFrom:'2026-12-03T01:10:00.000Z'}),[],
    'a late observation for the preceding window cannot replace the current window in the filtered preview');
  const moneyMetric = 'cloudflare.fixture_money_quota';
  const moneyWindow = {...next,metricKey:moneyMetric,unit:'money',currency:'EUR',sourceRef:'fixture.money-quota'} as const;
  await write('first',[moneyWindow,{...moneyWindow,currency:'USD'},{...moneyWindow,kind:'hard_limit'}]);
  const matchingScope = {...narrowed,currency:'EUR',sectionMetrics:{ids:[quota.metricKey],other:true},
    observedFrom:later,observedTo:'2026-12-03T01:01:00.000Z'};
  assert.deepEqual((await listQuotaWindows(db,matchingScope)).map(row=>row.kind),['hard_limit','included']);
  const matching = await listQuotaWindows(db,{...matchingScope,onlyIncluded:true});
  assert.deepEqual(matching.map(row=>[row.metricKey,row.currency]),[[moneyMetric,'EUR']]);
  await write('first',[{...moneyWindow,observedAt:'2026-12-03T01:10:00.000Z',coverage:'partial'}]);
  assert.deepEqual(await listQuotaWindows(db,{...matchingScope,onlyIncluded:true}),[],
    'the incomplete latest row outside the observation range must not revive the earlier complete row');
  assert.deepEqual(await listQuotaWindows(db,{...matchingScope,observedTo:narrowed.asOf,onlyIncluded:true}),[],
    'including the new snapshot time does not make an incomplete latest reading actionable');
});

test('a confirmed Bitly plan family retires only older provider quotas within that organization',async()=>{
  using sqlite=new DatabaseSync(':memory:');
  for(const name of ['0001_initial.sql','0013_collection_inventory.sql','0016_quota_windows.sql']){
    sqlite.exec(readFileSync(new URL(`../../../packages/db/migrations/${name}`,import.meta.url),'utf8'));
  }
  sqlite.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,generation,lease_token)
    VALUES ('bitly','bitly','Test','connected','',0,1,'lease')`);
  function prepare(query:string,args:SQLInputValue[]=[]){
    const stmt=sqlite.prepare(query);
    return {bind:(...values:SQLInputValue[])=>prepare(query,values),run:()=>stmt.run(...args)};
  }
  const db={prepare} as unknown as D1Database;
  const lease={connectionId:'bitly',generation:1,leaseToken:'lease'};
  const started='2026-11-30T01:00:00.000Z';
  const offer:QuotaWindow={...quota,connectionId:'bitly',scope:'resource',scopeId:'organization/One/plan/links',
    metricKey:'bitly.plan_count',kind:'included',unit:'count',sourceRef:'bitly.organization.plan-limits'};
  const rows:QuotaWindow[]=[offer,{...offer,scopeId:'organization/Two/plan/links'},
    {...offer,scopeId:'organization/One/plan/qr',observedAt:started},
    {...offer,scopeId:'organization/One/plan-special/links'},
    {...offer,quality:'manual'}];
  for(const sql of quotaWindowWrites(db,lease,rows))await sql.run();
  for(const sql of retireScopedQuotaWindows(db,{...lease,observedAt:started},[{
    resourceId:'organization/One/plan',descendants:true,metricIds:['bitly.plan_count']
  }]))await sql.run();
  assert.deepEqual(sqlite.prepare('SELECT scope_id,origin FROM quota_windows ORDER BY scope_id').all().map(Object.values),[
    ['organization/One/plan-special/links','provider'],['organization/One/plan/links','manual'],
    ['organization/One/plan/qr','provider'],['organization/Two/plan/links','provider']
  ]);
});

test('a completed AWS inventory retires a quota when no newer offer pair is available', async () => {
  using sqlite = new DatabaseSync(':memory:');
  for (const name of ['0001_initial.sql','0013_collection_inventory.sql','0016_quota_windows.sql']) {
    sqlite.exec(readFileSync(new URL(`../../../packages/db/migrations/${name}`,import.meta.url),'utf8'));
  }
  const newerScan = '2026-11-30T00:55:00.000Z';
  const observedAt = '2026-11-30T00:30:00.000Z';
  sqlite.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at,generation,lease_token,resource_inventory_at)
    VALUES ('aws','aws','AWS','connected','',0,1,'lease',?)`).run(observedAt);
  function prepare(query: string, args: SQLInputValue[] = []) {
    const stmt = sqlite.prepare(query);
    return {bind:(...values:SQLInputValue[]) => prepare(query,values),run:() => stmt.run(...args),all:() => ({results:stmt.all(...args)})};
  }
  const db = {prepare} as unknown as D1Database;
  const offer = {...quota,connectionId:'aws',scope:'resource',scopeId:'free-tier/AWS%20Glue/Obj-Month',
    metricKey:'aws.free_tier_used',unit:'units',sourceRef:'aws.freetier.usage',quality:'estimated',observedAt} satisfies QuotaWindow;
  const lease = {connectionId:'aws',generation:1,leaseToken:'lease'};
  for (const stmt of quotaWindowWrites(db,lease,[offer])) await stmt.run();
  const near = {authenticated:true,connectionId:'aws',asOf:'2026-11-30T01:00:00.000Z'};
  assert.equal((await listQuotaWindows(db,near))[0]?.availability,'available');
  sqlite.prepare("UPDATE connections SET resource_inventory_at = ? WHERE id = 'aws'").run(newerScan);
  assert.equal((await listQuotaWindows(db,near))[0]?.availability,'stale');
  assert.equal((await listQuotaWindows(db,{...near,asOf:'2026-11-30T00:40:00.000Z'}))[0]?.availability,'available');
  for (const stmt of quotaWindowWrites(db,lease,[{...offer,observedAt:newerScan}])) await stmt.run();
  assert.equal((await listQuotaWindows(db,near))[0]?.availability,'available');
});

test('AWS estimate migration reclassifies retained usage and headroom without changing observations', () => {
  using db = new DatabaseSync(':memory:');
  const migrate = (file:string) => db.exec(readFileSync(new URL(`../../../packages/db/migrations/${file}.sql`,import.meta.url),'utf8'));
  migrate('0001_initial');
  db.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('aws','aws','AWS','connected','',0),('cf','cloudflare','Cloudflare','connected','',0);`);
  for (const table of ['metric_current','observations']) {
    const insert = db.prepare(`INSERT INTO ${table} (connection_id,resource_id,metric_id,kind,value,unit,source,quality,
      coverage,completeness,observed_at) VALUES (?,'offer',?,?,?,?,?,'actual','resource','complete',?)`);
    insert.run('aws','aws.free_tier_used','period_total','2.125','units','api',observedAt);
    insert.run('aws','aws.free_tier_remaining','gauge','0.875','units','api',observedAt);
    insert.run('aws','aws.free_tier_limit','limit','3','units','api',observedAt);
    insert.run('cf','aws.free_tier_used','period_total','7','units','api',observedAt);
  }
  migrate('0027_aws_free_tier_usage_quality');
  migrate('0027_aws_free_tier_usage_quality');
  for (const table of ['metric_current','observations']) {
    const rows = db.prepare(`SELECT connection_id,metric_id,value,quality FROM ${table} ORDER BY connection_id,metric_id`).all();
    assert.deepEqual(rows.map(row => Object.values(row)),[
      ['aws','aws.free_tier_limit','3','actual'],['aws','aws.free_tier_remaining','0.875','estimated'],
      ['aws','aws.free_tier_used','2.125','estimated'],['cf','aws.free_tier_used','7','actual']
    ]);
  }
});

test('Apify pairs separate cycle limits and instant resource caps without inferring allowances', () => {
  const usage = observation('apify.monthly_usage_cost','0',{
    kind:'gauge',resourceId:'account',unit:'money',currency:'USD',periodEnd:end
  });
  const cap = {...usage,metricId:'apify.monthly_usage_limit',kind:'limit' as const,value:'10'};
  const count = observation('apify.actors_used','7',{
    kind:'gauge',resourceId:'account',unit:'count',periodStart:undefined
  });
  const max = {...count,metricId:'apify.actors_limit',kind:'limit' as const,value:'8'};
  const mapper = (points:ProviderObservation[]) => mapProviderQuotaWindows('apify','apify',points);
  assert.deepEqual(mapper([usage,cap,count,max]).map(window=>[window.used,window.limit,window.windowType,window.windowStart,window.windowEnd]),[
    ['0','10','billing',start,end],['7','8','instant',null,null]
  ]);
  assert.deepEqual(mapper([usage,{...cap,periodEnd:later},count,{...max,resourceId:'project/b'}]),[]);
  assert.deepEqual(mapper([usage,{...cap,metricId:'apify.plan_included_usage'},count]),[]);
});

test('Venice derives DIEM consumption only from the same UTC epoch allocation and remaining balance', () => {
  const dayEnd = '2026-12-01T00:00:00.000Z';
  const balance = observation('venice.diem_balance','-0.125',{
    kind:'balance',resourceId:'account',unit:'diem',periodStart:observedAt,periodEnd:dayEnd,resetAt:dayEnd
  });
  const limit = {...balance,metricId:'venice.diem_allocation',kind:'limit' as const,value:'1.25'};
  const mapper = (points:ProviderObservation[]) => mapProviderQuotaWindows('venice','venice',points);
  const [window] = mapper([balance,limit]);
  assert.deepEqual([window?.used,window?.limit,window?.unit,window?.timezone,window?.kind,window?.resetAt],
    ['1.375','1.25','diem','UTC','included',dayEnd]);
  assert.deepEqual(mapper([{...balance,value:'2'},limit]),[]);
  assert.deepEqual(mapper([balance]),[]);
  assert.deepEqual(mapper([balance,{...limit,periodEnd:later}]),[]);
});

test('AI/ML API key limits preserve documented cadence and withhold unrelated usage or reset estimates',()=>{
  const keyId='key/'+'a'.repeat(64);
  const day:ProviderObservation={metricId:'aimlapi.daily_key_spending_limit',kind:'limit',resourceId:keyId,value:'0',
    unit:'money',currency:'USD',observedAt,source:'api',quality:'actual',coverage:'resource',completeness:'complete'};
  const lifetime:ProviderObservation={...day,metricId:'aimlapi.lifetime_key_spending_limit',value:'10.125'};
  const readings=mapProviderQuotaWindows('aimlapi','first',[day,lifetime]);
  assert.deepEqual(readings.map(window=>[window.scopeId,window.used,window.limit,window.kind,window.windowType,
    window.windowCadence,window.windowStart,window.windowEnd,window.resetAt,window.timezone]),[
    [keyId,null,'0','hard_limit','calendar','day',null,null,null,null],
    [keyId,null,'10.125','hard_limit','lifetime',null,null,null,null,null]
  ]);
  assert.deepEqual(mapProviderQuotaWindows('aimlapi','first',[
    {...day,currency:'EUR'},{...day,periodStart:start},{...day,kind:'gauge'},
    {...day,resourceId:'account'},{...day,coverage:'account'},{...day,completeness:'partial'}
  ]),[]);
});

test('ConvertAPI plan limits retain the current allowance with the native cycle boundaries unknown',()=>{
  const used:ProviderObservation={metricId:'convertapi.used_conversions',kind:'gauge',resourceId:'account',value:'12',
    unit:'count',observedAt,source:'api',quality:'actual',coverage:'account',completeness:'complete'};
  const limit:ProviderObservation={...used,metricId:'convertapi.included_conversions',kind:'limit',value:'10'};
  const [window]=mapProviderQuotaWindows('convertapi','connection',[used,limit]);
  assert.deepEqual([window?.used,window?.limit,window?.windowType,window?.windowStart,window?.resetAt,window?.timezone],
    ['12','10','billing',null,null,null]);
  for(const malformed of [{...limit,observedAt:later},{...limit,resourceId:'organization/2'},{...limit,unit:'credits' as const}]){
    assert.deepEqual(mapProviderQuotaWindows('convertapi','connection',[used,malformed]),[]);
  }
});
