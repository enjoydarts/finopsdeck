import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { moonshotReportingDay } from '../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey, aimlapiWalletCharge, anthropicAnalyticsCostRef, moonshotDailyCharge, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../packages/providers/src/cost-mapping.ts';
import { aimlapiWalletTransactionsSourceRef } from '../src/lib/server/aimlapi-wallet-receipts.ts';
import { linkContractCharge, listEligibleCharges, saveContract } from '../src/lib/server/contracts.ts';
import * as forecasts from '../src/lib/server/fixed-cost-forecast.ts';

const now = new Date('2028-02-04T17:00:00.000Z');
const money = (amount: string, currency = 'USD') => ({ amount, currency });
const monthlyTerms = {
  name: 'Monthly subscription', projectId: null, url: null, cadence: 'monthly', startsOn: '2028-02-01',
  firstRenewalOn: '2028-02-02', endsOn: null, amount: '10.25', currency: 'USD',
  taxTreatment: 'exempt', taxAmount: null
} as const;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const migration of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  const reads: string[] = [];
  function prepare(sql: string, params: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...values: SQLInputValue[]) => prepare(sql, values),
      all: () => {
        reads.push(sql);
        return { results: statement.all(...params) };
      },
      first: () => statement.get(...params) ?? null
    };
  }
  const db = { prepare,batch:(statements: ReturnType<typeof prepare>[]) => statements.map(statement=>statement.all()) } as unknown as D1Database;

  function connect(id: string, providerId = 'anthropic') {
    sqlite.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,?,'connected','2028-01-01T00:00:00.000Z',0)`).run(id, providerId, id);
  }
  function usage(id: string, days: number[], payer = id, cost = '2') {
    const insert = sqlite.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,source_revision,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
        charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'anthropic/1','provider_api',?,?,'USD',?,?,?,'anthropic.daily_cost','daily','account','complete',?)`);
    for (const day of days) {
      const observed = `2028-02-0${day + 1}T12:00:00.000Z`;
      insert.run(id, 'usage-' + day, observed, anthropicAnalyticsCostRef, payer,
        `2028-02-0${day}T00:00:00.000Z`, `2028-02-0${day + 1}T00:00:00.000Z`, cost, observed);
    }
  }
  function reportedCost(id: string, provider: 'oci' | 'openai' = 'oci') {
    const openai = provider === 'openai';
    for (const day of [1,2,3]) sqlite.prepare(`INSERT INTO cost_records
      (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
        charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,'USD',?,?,'3',?,'daily','account','complete',?)`)
      .run(id,provider+'-cost-'+day,provider+'/1',openai ? openaiOrganizationCostRef : ociCostAnalysisRef,openai ? null : id,
        `2028-02-0${day}T00:00:00.000Z`,`2028-02-0${day+1}T00:00:00.000Z`,provider+'.daily_cost',
        `2028-02-0${day+(openai ? 2 : 3)}T00:00:00.000Z`);
  }
  async function manual(currency = 'USD', options: { amount?: string; firstRenewalOn?: string } = {}) {
    const created = await saveContract(db, { ...monthlyTerms, ...options, currency, billingMode: 'manual', connectionId: null });
    assert.equal(created.status, 'saved');
  }
  async function linkCharge(connectionId: string) {
    const created = await saveContract(db, { ...monthlyTerms, billingMode: 'connection', connectionId });
    assert.equal(created.status, 'saved');
    sqlite.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,
      billing_currency,reported_date,billed_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,'invoice','anthropic/1','provider_api','https://example.test/invoice',?,'USD','2028-02-02',
        '10.25','anthropic.invoice','billing_cycle','account','complete','2028-02-02T12:00:00.000Z')`).run(connectionId, connectionId);
    const [charge] = await listEligibleCharges(db, created.id, monthlyTerms.firstRenewalOn);
    assert.ok(charge);
    assert.equal(await linkContractCharge(db, created.id, 1, monthlyTerms.firstRenewalOn, charge.sourceRecordKey, charge.evidence), true);
  }
  return {
    sqlite, db, connect, usage, reportedCost, manual, linkCharge,
    async load(at = now, expectedSampleReads = 0) {
      const before = reads.length;
      const report = await forecasts.loadDashboardForecast(db, { now:at });
      const statements = reads.slice(before);
      const sampleReads = statements.filter(sql => sql.includes('FROM utc_forecast_samples'));
      assert.equal(sampleReads.length, expectedSampleReads);
      const anthropicEvidenceReads=statements.filter(sql => sql.includes('INDEXED BY anthropic_forecast_cost_by_day'));
      assert.equal(anthropicEvidenceReads.length,1);
      // Usage, seven other provider evidence reads, and two contract lookups.
      assert.equal(statements.length - sampleReads.length - anthropicEvidenceReads.length,10);
      return report;
    },
    [Symbol.dispose]: () => sqlite.close()
  };
}

test('shows original-currency manual renewals even when the month has no eligible variable forecast', async () => {
  using f = fixture();
  f.connect('synthetic', 'fixture');
  f.usage('synthetic', [1, 2, 3]);
  assert.equal((await saveContract(f.db, {
    ...monthlyTerms, billingMode: 'connection', connectionId: 'synthetic'
  })).status, 'invalid');
  assert.deepEqual(await f.load(), {
    periodStart: '2028-02-01', periodEnd: '2028-03-01',
    rows: [], truncated: false, more: false, fixed: { totals: [], truncated: false, more: false },
    anthropicCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]},
    ociCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]},
    openaiCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]},
    githubCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]},
    aimlapiCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],missingDates:[]},
    openrouterCoverage: {state:'no_connection',connection:null,expectedThrough:null,
      unavailableCurrencies:[],missingDates:[],adjustmentDates:[]},
    vercelCoverage: {state:'no_connection',connection:null,expectedThrough:null,
      unavailableCurrencies:[],missingDates:[],adjustmentDates:[],lastMonthBacktest:null,
      reportingPeriod:{timeZone:'America/Los_Angeles',periodStart:'2028-02-01',periodEnd:'2028-03-01'}},
    cloudflareCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],misalignedCurrencies:[]},
    moonshotCoverage: {state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],
      reportingPeriod:{timeZone:'Asia/Shanghai',periodStart:'2028-02-01',periodEnd:'2028-03-01'}}
  });
  await f.manual('EUR', { amount: '9007199254740993.123456789' });
  await f.manual('EUR', { amount: '0.000000001' });
  await f.manual('USD', { firstRenewalOn: '2028-03-01' });
  const report = await f.load();
  assert.deepEqual(report.rows, []);
  assert.deepEqual(report.fixed, {
    totals: [{ currency: 'EUR', billed: money('0', 'EUR'), scheduled: money('9007199254740993.12345679', 'EUR'), unresolved: 0 }],
    truncated: false, more: false
  });
});

test('Moonshot keeps its reporting month on dashboard and full forecasts and leaves contracts separate', async () => {
  using f = fixture();
  f.connect('kimi', 'moonshot');
  const organization = await accountKey('moonshot', 'global/test-org');
  const bill = f.sqlite.prepare(`INSERT INTO cost_records
    (connection_id,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
     charge_period_start,charge_period_end,reported_cost,reported_date,metric_id,grain,scope,completeness,observed_at)
    VALUES ('kimi',?,'moonshot/1','provider_api','https://platform.kimi.ai/docs/admin-api/billing-daily-bills',?,'USD',
      ?,?,?,?,?, 'daily','account','complete',?)`);
  for (const [date,amount] of [['2028-02-01','0'],['2028-02-02','1.00001'],['2028-02-03','2.00002']] as const) {
    const day = moonshotReportingDay(date);
    bill.run(JSON.stringify([moonshotDailyCharge,organization,date]),organization,day.periodStart,day.periodEnd,amount,date,
      moonshotDailyCharge,day.readyAt);
  }
  const at = new Date('2028-02-04T15:00:00.000Z');
  const reportingPeriod = {timeZone:'Asia/Shanghai',periodStart:'2028-02-01',periodEnd:'2028-03-01'};
  const dashboard = await forecasts.loadDashboardForecast(f.db,{now:at});
  const full = await forecasts.loadMonthlyForecastWithContracts(f.db,{now:at,connectionId:'kimi'});
  assert.deepEqual(dashboard.moonshotCoverage,full.moonshotCoverage);
  assert.deepEqual(full.moonshotCoverage.reportingPeriod,reportingPeriod);
  assert.equal(full.moonshotCoverage.expectedThrough,'2028-02-04');
  assert.deepEqual(dashboard.rows[0]?.reportingPeriod,reportingPeriod);
  assert.deepEqual(full.rows[0]?.reportingPeriod,reportingPeriod);
  assert.equal(dashboard.rows[0]?.method,'shanghai_daily_reported_cost_run_rate');
  assert.deepEqual(dashboard.rows[0]?.forecast,{amount:'29.00029',currency:'USD'});
  assert.deepEqual(dashboard.rows[0]?.forecast,full.rows[0]?.forecast);
  assert.equal(full.rows[0]?.fixedCosts,null);

  const rollover = await forecasts.loadMonthlyForecastWithContracts(f.db,{now:new Date('2028-02-29T16:00:00.000Z'),connectionId:'kimi'});
  assert.equal(rollover.periodStart,'2028-02-01');
  assert.deepEqual(rollover.moonshotCoverage.reportingPeriod,{timeZone:'Asia/Shanghai',periodStart:'2028-03-01',periodEnd:'2028-04-01'});
  assert.equal(rollover.moonshotCoverage.state,'waiting_for_period');
  assert.deepEqual(rollover.rows,[]);
});

test('counts a matched charge once and leaves changed fees out of account projections and fixed totals', async () => {
  using f = fixture();
  for (const id of ['account', 'overlap', 'review']) {
    f.connect(id);
    f.usage(id, [1, 2, 3], id === 'overlap' ? 'account' : id);
  }
  await f.linkCharge('account');
  await f.linkCharge('review');
  f.sqlite.exec("UPDATE cost_records SET billed_cost = '11' WHERE connection_id = 'review' AND source_record_key = 'invoice'");
  await f.manual();

  const { rows, fixed } = await f.load();
  assert.deepEqual(rows, [
    {
      connectionId: 'account', connectionLabel: 'account', providerId: 'anthropic', currency: 'USD',
      sourceRef:anthropicAnalyticsCostRef, method:'utc_daily_usage_run_rate',
      forecast: money('58'), scenarioRange: { low: money('58'), high: money('58') },
      observedDays: 3, observedThrough: '2028-02-04', lastObservedAt: '2028-02-04T12:00:00.000Z', reason: 'projected',
      fixedCosts: {
        billed: money('10.25'), scheduled: money('0'), unresolved: 0, monthEndTotal: money('68.25'),
        scenarioRange: { low: money('68.25'), high: money('68.25') }
      }
    },
    {
      connectionId: 'overlap', connectionLabel: 'overlap', providerId: 'anthropic', currency: 'USD',
      sourceRef:anthropicAnalyticsCostRef, method:'utc_daily_usage_run_rate',
      forecast: money('58'), scenarioRange: { low: money('58'), high: money('58') },
      observedDays: 3, observedThrough: '2028-02-04', lastObservedAt: '2028-02-04T12:00:00.000Z', reason: 'projected',
      fixedCosts: null
    },
    {
      connectionId: 'review', connectionLabel: 'review', providerId: 'anthropic', currency: 'USD',
      sourceRef:anthropicAnalyticsCostRef, method:'utc_daily_usage_run_rate',
      forecast: money('58'), scenarioRange: { low: money('58'), high: money('58') },
      observedDays: 3, observedThrough: '2028-02-04', lastObservedAt: '2028-02-04T12:00:00.000Z', reason: 'projected',
      fixedCosts: { billed: money('0'), scheduled: money('0'), unresolved: 1, monthEndTotal: null, scenarioRange: null }
    }
  ]);
  assert.deepEqual(fixed.totals, [{ currency: 'USD', billed: money('10.25'), scheduled: money('10.25'), unresolved: 1 }]);
});

const scopedPeriod = { timeZone: 'UTC', periodStart: '2028-02-01', periodEnd: '2028-03-01' };
const scopedUsage = {
  connectionId: 'selected', providerId: 'anthropic', currency: 'USD', metricId: 'anthropic.daily_cost',
  sourceRef: anthropicAnalyticsCostRef, method: 'utc_daily_usage_run_rate',
  forecast: money('58'), scenarioRange: { low: money('29'), high: money('87') }
} as const;

function populateArchivedLinks(sqlite: DatabaseSync, connectionId: string, currency: string) {
  sqlite.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1001)
    INSERT INTO fixed_contracts (id,name,billing_mode,connection_id,currency,cadence,starts_on,first_renewal_on,amount,tax_treatment,archived_at)
    SELECT 'extra-'||n,'Extra','connection',?,?, 'monthly','2028-02-01','2028-02-01','10','exempt','2028-02-04' FROM seq`)
    .run(connectionId, currency);
  sqlite.prepare(`INSERT INTO contract_charge_links (id,contract_id,renewal_on,connection_id,source_record_key,provider_id,
    charge_key,snapshot,observed_at,linked_at)
    SELECT id,id,'2028-02-01',connection_id,id,'anthropic',id,
      json_object('currency',currency,'amount',amount,'sourceType','provider_api','metricId','anthropic.invoice'),
      '2028-02-02T12:00:00.000Z','2028-02-02T12:00:00.000Z' FROM fixed_contracts WHERE id LIKE 'extra-%'`).run();
}

test('scoped composition matches fixed fees once using the connection, original currency and modeled UTC month', async () => {
  using f = fixture();
  f.connect('selected');
  await f.linkCharge('selected');
  populateArchivedLinks(f.sqlite, 'selected', 'EUR');
  f.connect('other');
  await f.linkCharge('other');
  for (const [firstRenewalOn, amount] of [['2028-02-29','3'],['2028-03-01','999']] as const) {
    const result = await saveContract(f.db, {
      ...monthlyTerms, firstRenewalOn, amount, billingMode: 'connection', connectionId: 'selected'
    });
    assert.equal(result.status, 'saved');
  }
  assert.equal((await forecasts.loadFixedCostForecast(f.db, now)).truncated, true);
  assert.deepEqual(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, scopedPeriod), {
    billed: money('10.25'), scheduled: money('3'), unresolved: 0, monthEndTotal: money('71.25'),
    scenarioRange: { low: money('42.25'), high: money('100.25') }
  });
  f.sqlite.exec(`UPDATE fixed_contracts SET archived_at = '2028-02-04'
    WHERE id = (SELECT contract_id FROM contract_charge_links WHERE connection_id = 'selected' AND source_record_key = 'invoice')`);
  assert.deepEqual((await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, scopedPeriod))?.billed, money('10.25'));
});

test('scoped composition withholds a complete estimate when matched evidence changes', async () => {
  using f = fixture();
  f.connect('selected');
  await f.linkCharge('selected');
  f.sqlite.exec("UPDATE cost_records SET billed_cost = '11' WHERE connection_id = 'selected' AND source_record_key = 'invoice'");
  assert.deepEqual(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, scopedPeriod), {
    billed: money('0'), scheduled: money('0'), unresolved: 1, monthEndTotal: null, scenarioRange: null
  });
});

test('scoped composition uses the active contract currency when reviewing inconsistent link scope', async () => {
  using f = fixture();
  f.connect('selected');
  await f.linkCharge('selected');
  f.sqlite.exec("UPDATE fixed_contracts SET currency = 'EUR' WHERE connection_id = 'selected'");
  assert.equal(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, scopedPeriod), null);

  // A selected USD contract with a mismatched link still requires reconciliation.
  f.sqlite.exec(`UPDATE fixed_contracts SET currency = 'USD' WHERE connection_id = 'selected';
    UPDATE contract_charge_links SET snapshot = json_set(snapshot,'$.currency','EUR') WHERE connection_id = 'selected'`);
  assert.deepEqual(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, scopedPeriod), {
    billed: money('0'), scheduled: money('0'), unresolved: 1, monthEndTotal: null, scenarioRange: null
  });
});

test('scoped AI/ML composition adds fees only to the wallet model-debit forecast', async () => {
  using f = fixture();
  f.connect('selected', 'aimlapi');
  const result = await saveContract(f.db, { ...monthlyTerms, billingMode: 'connection', connectionId: 'selected' });
  assert.equal(result.status, 'saved');
  const walletUsage = {
    ...scopedUsage, providerId: 'aimlapi', metricId: aimlapiWalletCharge,
    method: 'utc_daily_reported_cost_run_rate', sourceRef: aimlapiWalletTransactionsSourceRef
  } as const;
  assert.deepEqual(await forecasts.loadScopedForecastFixedCosts(f.db, walletUsage, scopedPeriod), {
    billed: money('0'), scheduled: money('10.25'), unresolved: 0, monthEndTotal: money('68.25'),
    scenarioRange: { low: money('39.25'), high: money('97.25') }
  });
  assert.equal(await forecasts.loadScopedForecastFixedCosts(f.db, {
    ...walletUsage, sourceRef: 'https://example.test/combined-costs'
  }, scopedPeriod), null);
});

test('scoped composition withholds a complete estimate when the selected evidence exceeds the limit', async () => {
  using f = fixture();
  f.connect('selected');
  populateArchivedLinks(f.sqlite, 'selected', 'USD');
  assert.deepEqual(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, scopedPeriod), {
    billed: null, scheduled: null, unresolved: null, monthEndTotal: null, scenarioRange: null
  });
});

test('scoped composition keeps potentially overlapping reported cost and non-UTC or partial months separate', async () => {
  using f = fixture();
  f.connect('selected');
  await f.linkCharge('selected');
  assert.equal(await forecasts.loadScopedForecastFixedCosts(f.db, {
    ...scopedUsage, providerId: 'openai', metricId: 'openai.daily_cost',
    method: 'utc_daily_reported_cost_run_rate', sourceRef: openaiOrganizationCostRef
  }, scopedPeriod), null);
  assert.equal(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, {
    ...scopedPeriod, timeZone: 'Asia/Tokyo'
  }), null);
  assert.equal(await forecasts.loadScopedForecastFixedCosts(f.db, scopedUsage, {
    ...scopedPeriod, periodEnd: '2028-02-29'
  }), null);
});

test('keeps matched contracts separate from OCI and OpenAI reported-spend forecasts in both reports', async () => {
  for (const provider of ['oci','openai'] as const) {
    using f = fixture();
    const now = new Date(provider === 'oci' ? '2028-02-06T17:00:00.000Z' : '2028-02-05T17:00:00.000Z');
    f.connect(provider,provider);
    f.reportedCost(provider,provider);
    await f.linkCharge(provider);
    const dashboard = await f.load(now, 1);
    const [overview] = dashboard.rows;
    assert.equal(overview?.method,'utc_daily_reported_cost_run_rate');
    assert.deepEqual(overview.forecast,money('87'));
    assert.equal(overview.fixedCosts,null);
    assert.deepEqual(dashboard.fixed.totals,[{currency:'USD',billed:money('10.25'),scheduled:money('0'),unresolved:0}]);
    const detail = await forecasts.loadMonthlyForecastWithContracts(f.db,{now,connectionId:provider});
    assert.equal(detail.rows[0]?.fixedCosts,null);
    assert.deepEqual(detail.rows[0]?.forecast,overview.forecast);
    assert.deepEqual(detail[provider+'Coverage' as 'ociCoverage'|'openaiCoverage'],dashboard[provider+'Coverage' as 'ociCoverage'|'openaiCoverage']);
  }
});

test('prioritizes usable forecasts and shows representative gaps within the display limit', async () => {
  using f = fixture();
  for (const [id, days] of [
    ['a', [1]], ['b', [1]], ['c', [1]], ['d', [1]], ['e', [1, 3]], ['f', [1, 2, 3]], ['g', [1]], ['h', [2]]
  ] as const) {
    f.connect(id);
    f.usage(id, [...days], id, '0');
  }
  for (const currency of ['AUD', 'CAD', 'CHF', 'EUR', 'GBP', 'JPY', 'USD']) await f.manual(currency);
  const report = await f.load();
  assert.deepEqual(report.rows.map(row => [row.connectionId, row.reason, row.forecast]), [
    ['f', 'projected', money('0')], ['a', 'stale_history', null], ['e', 'incomplete_history', null],
    ['h', 'insufficient_days', null], ['b', 'stale_history', null], ['c', 'stale_history', null]
  ]);
  assert.equal(report.more, true);
  assert.equal(report.truncated, false);
  assert.deepEqual(report.fixed.totals.map(total => total.currency), ['AUD', 'CAD', 'CHF', 'EUR', 'GBP', 'JPY']);
  assert.equal(report.fixed.more, true);
  assert.equal(report.fixed.truncated, false);
});

test('withholds projections when their evidence exceeds the read limit and keeps independent fixed totals', async () => {
  using f = fixture();
  for (let index = 0; index < 101; index++) {
    const id = String(index);
    f.connect(id);
    f.usage(id, [1]);
  }
  await f.manual();
  const report = await f.load();
  assert.equal(report.truncated, true);
  assert.equal(report.more, false);
  assert.deepEqual(report.rows, []);
  assert.deepEqual(report.fixed, {
    totals: [{ currency: 'USD', billed: money('0'), scheduled: money('10.25'), unresolved: 0 }],
    truncated: false, more: false
  });
});

test('exposes a fixed-cost read limit without withholding the underlying variable forecast', async () => {
  using f = fixture();
  f.connect('account');
  f.usage('account', [1, 2, 3]);
  f.sqlite.exec(`
    WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i < 1001)
    INSERT INTO fixed_contracts
      (id,name,billing_mode,cadence,starts_on,first_renewal_on,amount,currency,tax_treatment,archived_at)
    SELECT 'expired-' || i,'Expired','connection','monthly','2028-02-01','2028-02-02','10.25','USD','exempt','2028-02-03'
      FROM rows;
    INSERT INTO contract_charge_links
      (id,contract_id,renewal_on,connection_id,source_record_key,provider_id,charge_key,snapshot,observed_at,linked_at)
    SELECT id,id,'2028-02-02','account',id,'anthropic',id,'{"amount":"10.25","currency":"USD"}','2028-02-02','2028-02-02'
      FROM fixed_contracts;`);
  const report = await f.load(now,1);
  assert.deepEqual(report.rows[0]?.forecast, money('58'));
  assert.deepEqual(report.rows[0]?.fixedCosts, {
    billed: null, scheduled: null, unresolved: null, monthEndTotal: null, scenarioRange: null
  });
  assert.deepEqual(report.fixed, { totals: [], truncated: true, more: false });
});
