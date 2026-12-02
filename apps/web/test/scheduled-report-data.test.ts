import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { anthropicAnalyticsCostRef, ociCostAnalysisRef } from '../../../packages/providers/src/cost-mapping.ts';
import { formatCalendarDate, locales, t } from '../../../packages/i18n/src/index.ts';
import { linkContractCharge, listEligibleCharges, saveContract } from '../src/lib/server/contracts.ts';

const window = {
  startDate:'2026-11-30', endDate:'2026-12-07', startAt:'2026-11-29T15:00:00.000Z', endAt:'2026-12-06T15:00:00.000Z',
  nextRunAt:Date.parse('2026-12-13T15:00:00.000Z')
};
const now = Date.parse('2026-12-08T12:00:00.000Z');
const dateAt = (date: string, days = 0) => new Date(Date.parse(date) + days * 86_400_000).toISOString();
const opening = JSON.stringify({kind:'spike',expected:'0',observed:'10'});

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const plans: string[] = [];
  function prepare(query: string, args: SQLInputValue[] = []) {
    return {
      bind: (...values: SQLInputValue[]) => prepare(query,values),
      first: () => sql.prepare(query).get(...args) ?? null,
      all: () => {
        plans.push(...sql.prepare('EXPLAIN QUERY PLAN ' + query).all(...args).map(row => String(row.detail)));
        return {results:sql.prepare(query).all(...args)};
      }
    };
  }
  const db = {prepare} as unknown as D1Database;
  function connect(id: string, provider = id) {
    sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
      VALUES (?,?,'Private connection name','connected','2026-01-01',0)`).run(id,provider);
  }
  function reading(provider: 'anthropic' | 'oci', date: string, amount: string, options: {
    key?: string; currency?: string; revision?: string; completeness?: string; account?: string;
  } = {}) {
    const oci = provider === 'oci';
    sql.prepare(`INSERT INTO cost_records(connection_id,source_record_key,source_revision,source_type,mapping_version,
        source_ref,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES (?,?,?,'provider_api',?,?,?,?,?,?,?,?,'daily','account',?,?)`)
      .run(provider,options.key ?? date,oci ? null : options.revision ?? dateAt(date,1),provider+'/1',
        oci ? ociCostAnalysisRef : anthropicAnalyticsCostRef,oci ? options.account ?? 'private-tenancy' : null,options.currency ?? 'USD',
        dateAt(date),dateAt(date,1),amount,provider+'.daily_cost',options.completeness ?? 'complete',new Date(now).toISOString());
  }
  return {sql,db,plans,connect,reading,[Symbol.dispose]:() => sql.close()};
}

test('uses held evidence for UTC days ending within the local window and preserves native exact amounts and unknown days', async () => {
  const {loadScheduledReport,formatScheduledReport} = await import('../src/lib/server/scheduled-report-data.ts');
  using f = fixture();
  f.connect('oci');
  f.connect('anthropic');
  f.reading('oci','2026-11-28','42');
  f.reading('oci','2026-11-29','9007199254740993.1235');
  f.reading('oci','2026-12-05','-0.0005');
  f.reading('oci','2026-12-05','0',{key:'EUR',currency:'EUR'});
  f.reading('oci','2026-12-05','9'.repeat(309),{key:'JPY',currency:'JPY'});
  f.reading('oci','2026-12-05','0.'+'0'.repeat(100)+'1',{key:'GBP',currency:'GBP'});
  f.reading('anthropic','2026-12-04','7');
  f.reading('anthropic','2026-12-04','9',{key:'partial',revision:'2026-12-07T00:00:00.000Z',completeness:'partial'});
  f.reading('anthropic','2026-12-06','42');
  const report = await loadScheduledReport(f.db,window,'all',now);

  assert.equal(report.costStartDate,'2026-11-29');
  assert.equal(report.costEndDate,'2026-12-06');
  assert.equal(report.costDays,7);
  assert.deepEqual(report.costs.find(row => row.provider === 'oci' && row.currency === 'USD'),
    {provider:'oci',currency:'USD',amount:'9007199254740993.123',observedDays:2});
  assert.deepEqual(report.costs.find(row => row.provider === 'oci' && row.currency === 'EUR'),
    {provider:'oci',currency:'EUR',amount:'0',observedDays:1});
  assert.deepEqual(report.costs.find(row => row.provider === 'anthropic'),
    {provider:'anthropic',currency:'USD',amount:null,observedDays:0});
  const message = formatScheduledReport('fr','https://example.invalid','weekly','Asia/Tokyo',report);
  assert.match(message,/9\u202f007\u202f199\u202f254\u202f740\u202f993,123\u00a0USD/);
  assert.match(message,/0,00\u00a0EUR/);
  assert.ok(message.includes('9'.repeat(309)+' JPY'));
  assert.ok(message.includes('0.'+'0'.repeat(100)+'1 GBP'));
  assert.ok(message.includes(t('fr','scheduledReports.costUnavailable') + ' USD'));
  assert.doesNotMatch(JSON.stringify(report),/Private connection name|private-tenancy|https:\/\//);

  f.connect('second-oci','oci');
  assert.deepEqual((await loadScheduledReport(f.db,window,'all',now)).costs.filter(row => row.provider === 'oci'),
    [{provider:'oci',currency:null,amount:null,observedDays:0}]);
});

test('counts created and opened events within the local window, excluding fixtures and omitting warnings in critical mode', async () => {
  const {loadScheduledReport} = await import('../src/lib/server/scheduled-report-data.ts');
  using f = fixture();
  f.connect('oci');
  f.connect('fixture');
  const alert = f.sql.prepare('INSERT INTO alerts(id,connection_id,kind,created_at,resolved_at) VALUES (?,?,?,?,?)');
  alert.run('at-start','oci','connection_failed',window.startAt,window.endAt);
  alert.run('at-end','oci','connection_failed',window.endAt,null);
  alert.run('fixture','fixture','connection_failed',window.startAt,null);
  alert.run('balance','oci','low_balance',window.startAt,null);
  alert.run('ignored','oci','no_data',window.startAt,null);
  const threshold = f.sql.prepare(`INSERT INTO threshold_alerts(id,connection_id,kind,resource_id,metric_id,unit,amount,limit_value,
      threshold,period_end,created_at,resolved_at) VALUES (?,?,?,'','metric','count','1','1',?,'2026-12-05',?,?)`);
  threshold.run('quota-70','oci','quota_threshold','70',window.startAt,null);
  threshold.run('quota-100','oci','quota_threshold','100',window.startAt,window.endAt);
  threshold.run('budget','oci','budget_threshold','100',window.startAt,null);
  threshold.run('old-budget','oci','budget_threshold','90','2026-11-29T14:59:59.999Z',null);
  const anomaly = f.sql.prepare(`INSERT INTO cost_anomaly_incidents(id,connection_id,metric_id,currency,opened_day,opened_at,opening_assessment,
    recovery_threshold,last_anomaly_day,healthy_days,resolved_day,resolved_at) VALUES (?,?,?,'USD',?4,?,?,'0',?4,?,?,?)`);
  anomaly.run('account','oci','oci.daily_cost','2026-11-29',window.startAt,opening,2,'2026-11-30',window.endAt);
  anomaly.run('outside','oci','oci.daily_cost','2026-12-06',window.endAt,opening,0,null,null);
  anomaly.run('fake','fixture','fixture.cost','2026-11-29',window.startAt,opening,0,null,null);
  const dimension = f.sql.prepare(`INSERT INTO oci_cost_dimension_incidents(id,connection_id,billing_account_key,currency,scope_kind,resource_id,
    resource_label,source_record_key,receipt_observed_at,opened_day,opened_at,opening_assessment,recovery_threshold,last_anomaly_day,
    last_assessed_day,last_assessed_connection_id,last_assessed_generation)
    VALUES (?,'oci','private-tenant','USD',?,?,'private-resource','private-receipt',?,'2026-11-29',?,?,'0','2026-11-29','2026-11-29','oci',0)`);
  dimension.run('resource','resource','resource/x',window.startAt,window.startAt,opening);
  dimension.run('service','service','service/xy',window.startAt,window.startAt,opening);

  const all = await loadScheduledReport(f.db,window,'all',now);
  assert.deepEqual(all.counts,{
    anomalies:{count:3,atLeast:false},budgets:{count:1,atLeast:false},allowances:{count:2,atLeast:false},
    balances:{count:1,atLeast:false},failures:{count:1,atLeast:false},renewals:{count:0,atLeast:false}
  });
  const plansBeforeCritical = f.plans.length;
  const critical = await loadScheduledReport(f.db,window,'critical',now);
  assert.deepEqual(critical.counts,{
    budgets:{count:1,atLeast:false},allowances:{count:1,atLeast:false},failures:{count:1,atLeast:false}
  });
  assert.ok(f.plans.slice(0,plansBeforeCritical).some(plan => plan.includes('fixed_contracts_active')));
  assert.equal(f.plans.slice(plansBeforeCritical).some(plan => plan.includes('fixed_contracts_active')),false);
  for (const index of ['scheduled_report_alerts_by_kind_time','scheduled_report_thresholds_by_kind_time',
    'scheduled_report_critical_quota_by_time','cost_anomaly_page_key','oci_cost_dimension_page_key']) {
    assert.ok(f.plans.some(entry => entry.includes('SEARCH') && entry.includes(index)),f.plans.join('\n'));
  }
});

test('marks an event count as a lower bound when its indexed read reaches capacity', async () => {
  const {loadScheduledReport,formatScheduledReport} = await import('../src/lib/server/scheduled-report-data.ts');
  using f = fixture();
  f.connect('oci');
  f.sql.prepare(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<2000)
    INSERT INTO alerts(id,connection_id,kind,created_at,resolved_at)
    SELECT CAST(n AS TEXT),'oci','connection_failed',?,? FROM numbers`).run(window.startAt,window.endAt);
  const report = await loadScheduledReport(f.db,window,'all',now);
  const {counts} = report;
  assert.ok(counts.failures?.atLeast);
  assert.ok(counts.failures.count > 0 && counts.failures.count < 2000);
  assert.ok(formatScheduledReport('en','https://example.invalid','weekly','Asia/Tokyo',report)
    .includes(t('en','scheduledReports.atLeast',{count:counts.failures.count})));

  f.sql.exec("UPDATE connections SET provider_id = 'fixture' WHERE id = 'oci'");
  const snapshot = await loadScheduledReport(f.db,window,'all',now);
  const message = formatScheduledReport('en','https://example.invalid','weekly','Asia/Tokyo',snapshot);
  assert.ok(message.includes(`${t('en','scheduledReports.failures')} · ${t('en','common.unknown')}`));
});

test('counts unpaid renewals across seven UTC dates and ignores paid, archived or fixture contracts', async () => {
  const {loadScheduledReport} = await import('../src/lib/server/scheduled-report-data.ts');
  using f = fixture();
  f.connect('digitalocean');
  f.connect('fixture');
  const paid = await saveContract(f.db,{
    name:'Private contract', amount:'12', currency:'USD', projectId:null, connectionId:'digitalocean', billingMode:'connection',
    url:'https://example.invalid/private', startsOn:'2026-12-08', firstRenewalOn:'2026-12-08', endsOn:null,
    cadence:'monthly', taxTreatment:'included', taxAmount:null
  });
  assert.equal(paid.status,'saved');
  if (paid.status !== 'saved') throw new Error('Contract was not saved');
  f.sql.exec(`INSERT INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,billing_currency,billed_cost,
      metric_id,grain,scope,completeness,observed_at,reported_date)
    VALUES ('digitalocean','charge','digitalocean/1','provider_api','private-reference','USD','12','service.fee','billing_cycle',
      'account','complete','2026-12-08T08:00:00.000Z','2026-12-08')`);
  const [charge] = await listEligibleCharges(f.db,paid.id,'2026-12-08');
  assert.ok(charge);
  assert.equal(await linkContractCharge(f.db,paid.id,1,'2026-12-08',charge.sourceRecordKey,charge.evidence),true);
  const insert = f.sql.prepare(`INSERT INTO fixed_contracts(id,name,billing_mode,connection_id,cadence,starts_on,first_renewal_on,
    amount,currency,tax_treatment,archived_at) VALUES (?,'Private contract',CASE WHEN ?1 = 'fixture' THEN 'connection' ELSE 'manual' END,
      CASE WHEN ?1 = 'fixture' THEN 'fixture' END,'monthly','2026-12-08',?,'1','USD','included',?)`);
  insert.run('today','2026-12-08',null);
  insert.run('last','2026-12-14',null);
  insert.run('outside','2026-12-15',null);
  insert.run('archived','2026-12-08','2026-12-07');
  insert.run('fixture','2026-12-08',null);
  const summary = await loadScheduledReport(f.db,window,'all',now);
  assert.equal(summary.renewalStartDate,'2026-12-08');
  assert.equal(summary.renewalEndDate,'2026-12-15');
  assert.deepEqual(summary.counts.renewals,{count:2,atLeast:false});
  assert.doesNotMatch(JSON.stringify(summary),/Private contract|https:\/\//);
});

test('bounds snapshot bytes and Discord UTF-16 length while localizing the amount omission and dates', async () => {
  const {loadScheduledReport,formatScheduledReport} = await import('../src/lib/server/scheduled-report-data.ts');
  using f = fixture();
  f.connect('oci');
  for (const currency of ['USD','EUR','JPY','GBP','AUD','CAD','CHF','CNY','DKK','INR','KRW','MXN','NOK','NZD','PLN','SEK','SGD','ZAR']) {
    f.reading('oci','2026-11-29','9'.repeat(511),{key:currency,currency});
    f.reading('oci','2026-11-30','0.'+'9'.repeat(510),{key:currency+'-second',currency});
  }
  const report = await loadScheduledReport(f.db,window,'all',now);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 8192);
  assert.ok(report.moreCosts);
  assert.ok(report.costs.some(row => row.amount === '9'.repeat(511) + '.' + '9'.repeat(510)));
  const origin = 'https://' + ['a'.repeat(63),'b'.repeat(63),'c'.repeat(63),'d'.repeat(61)].join('.') + ':65535';
  for (const locale of locales) {
    const message = formatScheduledReport(locale,origin,'weekly','Asia/Tokyo',report);
    assert.ok(message.length < 2000);
    assert.ok(message.includes(t(locale,'scheduledReports.moreCosts')));
    assert.ok(message.includes('Asia/Tokyo'));
    for (const path of ['/alerts','/costs','/costs/contracts']) assert.ok(message.split('\n').includes(origin + path));
    assert.ok(message.includes(t(locale,'scheduledReports.costPeriod',{
      start:formatCalendarDate(locale,'2026-11-29'),end:formatCalendarDate(locale,'2026-12-05')
    })));
    assert.doesNotMatch(message,/\{(?:start|end|provider|amount|observed|days|cadence|timeZone)\}/);
  }
});

test('a daylight-saving transition with no UTC bucket says no UTC days closed', async () => {
  const {loadScheduledReport,formatScheduledReport} = await import('../src/lib/server/scheduled-report-data.ts');
  using f = fixture();
  const snapshot = await loadScheduledReport(f.db,{
    startDate:'2026-03-29',endDate:'2026-03-30',startAt:'2026-03-29T00:00:00.000Z',endAt:'2026-03-29T23:00:00.000Z',
    nextRunAt:Date.parse('2026-03-30T23:00:00.000Z')
  },'all',Date.parse('2026-03-29T23:15:00.000Z'));
  assert.equal(snapshot.costDays,0);
  assert.deepEqual(snapshot.costs,[]);
  assert.ok(formatScheduledReport('en','https://example.invalid','daily','Europe/London',snapshot)
    .includes(t('en','scheduledReports.noCostDays')));
});
