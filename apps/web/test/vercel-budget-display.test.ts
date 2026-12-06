import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { pacificDay } from '../../../packages/plugin-sdk/src/time.ts';
import { accountKey } from '../../../packages/providers/src/cost-mapping.ts';
import { budgetRuleSettings, saveBudgetRule } from '../src/lib/server/alert-thresholds.ts';
import { loadDashboardBudget } from '../src/lib/server/dashboard-budget.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const target = {connectionId: 'vercel', resourceId: 'account', metricId: 'vercel.daily_billed_cost', currency: 'USD'};
const utcDecember = '2026-12-01T00:00:00.000Z';
const pacificDecember = '2026-12-01T08:00:00.000Z';
const dec2 = '2026-12-02T08:00:00.000Z';
const dec3 = '2026-12-03T08:00:00.000Z';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, migrations), 'utf8'));
  }
  let beforeSave: (() => void) | undefined;
  function prepare(query: string, values: SQLInputValue[] = []) {
    return {
      bind: (...args: SQLInputValue[]) => prepare(query, args),
      first: async () => sql.prepare(query).get(...values) ?? null,
      all: async () => ({results: sql.prepare(query).all(...values)}),
      run: async () => {
        beforeSave?.();
        return {meta: sql.prepare(query).run(...values)};
      }
    };
  }
  const db = {prepare} as unknown as D1Database;
  sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('vercel','vercel','Vercel billing','connected','2026-11-01',0)`);

  async function charge(date: string, amount: string, observedAt?: string) {
    const {periodStart, periodEnd} = pacificDay(date);
    const resource = 'team/team_fixture';
    const payer = await accountKey('vercel', resource);
    const sourceKey = JSON.stringify([target.metricId, resource, 'USD', periodStart, periodEnd]);
    sql.prepare(`INSERT OR REPLACE INTO cost_records(connection_id,source_record_key,mapping_version,source_type,source_ref,
      focus_input_version,billing_account_key,billing_currency,charge_period_start,charge_period_end,reported_date,billed_cost,
      metric_id,grain,scope,completeness,observed_at) VALUES ('vercel',?,'vercel/2','native_focus',
      'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges','1.3',?,'USD',?,?,?,?,?,'daily','account','complete',?)`)
      .run(sourceKey, payer, periodStart, periodEnd, date, amount, target.metricId, observedAt ?? periodEnd);
  }

  function storedRule() {
    sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('vercel','account',?,'USD','account','daily','10',0,'initial')`).run(target.metricId);
  }

  return {
    sql, db, charge, storedRule,
    interceptSave(callback: () => void) { beforeSave = callback; },
    settings: (asOf: string) => budgetRuleSettings(db, new Date(asOf)),
    save: (at: string, revision = '', setting = target, threshold = '10') =>
      saveBudgetRule(db, setting, revision, threshold, true, new Date(at)),
    preview: async (asOf: string) => (await loadDashboardBudget(db, {now: new Date(asOf)})).rows[0],
    [Symbol.dispose]: () => sql.close()
  };
}

test('Vercel budget settings offer only the current Pacific billed-cost USD account target', async () => {
  using f = fixture();
  f.sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
    quality,coverage,completeness,observed_at,period_start,period_end)
    VALUES ('vercel','account','vercel.daily_effective_cost','cost','12','money','USD','api','actual','account','complete',?,?,?)`)
    .run(utcDecember, '2026-11-30T00:00:00.000Z', utcDecember);
  assert.deepEqual(await f.settings(utcDecember), []);
  await f.charge('2026-11-29', '0');
  const [candidate] = await f.settings(utcDecember);
  assert.equal(candidate?.available, true);
  assert.deepEqual([candidate?.metricId, candidate?.resourceId, candidate?.coverage, candidate?.measurement, candidate?.currency],
    [target.metricId, 'account', 'account', 'daily', 'USD']);
  assert.equal(await f.save(utcDecember, '', {...target, metricId: 'vercel.daily_effective_cost'}), 'changed');
  assert.equal(await f.save(utcDecember, '', {...target, currency: 'EUR'}), 'changed');
  assert.equal(await f.save(utcDecember, '', {...target, resourceId: 'team/team_fixture'}), 'changed');
  assert.equal(await f.save(utcDecember), 'saved');
  assert.equal((await f.settings(pacificDecember))[0]?.available, false);
});

test('Vercel saved budget never falls back to a UTC assessment and uses the true Pacific month rollover', async () => {
  using f = fixture();
  f.storedRule();
  f.sql.prepare(`INSERT INTO budget_observations VALUES
    ('vercel','account',?,'USD',0,'account','daily',?,?,'12',?,'12',?,?,NULL)`)
    .run(target.metricId, utcDecember, '2027-01-01T00:00:00.000Z', dec2, utcDecember, '2026-12-02T00:00:00.000Z');
  const november = await f.preview('2026-12-01T07:59:59.999Z');
  assert.equal(november?.reportingTimeZone, 'America/Los_Angeles');
  assert.equal(november?.periodStart, '2026-11-01T07:00:00.000Z');
  assert.equal(november?.periodEnd, pacificDecember);
  const december = await f.preview(dec2);
  assert.deepEqual([december?.periodStart, december?.periodEnd, december?.state, december?.amount],
    [pacificDecember, '2027-01-01T08:00:00.000Z', 'waiting', null]);

  f.sql.exec(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('openai','openai','OpenAI billing','connected','2026-11-01',0);
    INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('openai','account','openai.daily_cost','USD','account','daily','10',0,'openai-rule');`);
  const mixed = await loadDashboardBudget(f.db, {now: new Date(utcDecember)});
  assert.deepEqual(mixed.rows.map(row => [row.providerId, row.periodStart, row.reportingTimeZone]),
    [['openai', utcDecember, undefined], ['vercel', november?.periodStart, 'America/Los_Angeles']]);
});

test('Vercel Overview recomputes exact signed Pacific month totals and waits for missing or withdrawn days', async () => {
  using f = fixture();
  f.storedRule();
  await f.charge('2026-12-01', '10.000000000000000001');
  const crossed = await f.preview(dec2);
  assert.deepEqual([crossed?.state, crossed?.amount, crossed?.difference, crossed?.observedAt],
    ['ready', '10.000000000000000001', '-0.000000000000000001', dec2]);
  const missing = await f.preview(dec3);
  assert.deepEqual([missing?.state, missing?.amount, missing?.difference], ['waiting', null, null]);
  await f.charge('2026-12-02', '-10.000000000000000002');
  const corrected = await f.preview(dec3);
  assert.deepEqual([corrected?.state, corrected?.amount, corrected?.difference],
    ['ready', '-0.000000000000000001', '10.000000000000000001']);
  f.sql.exec("UPDATE cost_records SET completeness='partial' WHERE reported_date='2026-12-01'");
  const withdrawn = await f.preview(dec3);
  assert.deepEqual([withdrawn?.state, withdrawn?.amount, withdrawn?.difference], ['waiting', null, null]);
});

test('Vercel budget saves recheck the evidence and connection status at write time', async () => {
  using f = fixture();
  await f.charge('2026-12-01', '0');
  f.interceptSave(() => f.sql.exec("UPDATE cost_records SET billed_cost='1'"));
  assert.equal(await f.save(dec2), 'changed');
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM budget_rules').get()?.count, 0);
  f.storedRule();
  f.interceptSave(() => f.sql.exec("UPDATE cost_records SET billed_cost='2'"));
  assert.equal(await f.save(dec2, 'initial', target, '5'), 'changed');
  assert.equal(f.sql.prepare('SELECT threshold FROM budget_rules').get()?.threshold, '10');
  f.interceptSave(() => {});
  assert.equal(await f.save(dec2, 'initial', target, '7'), 'saved');
  const [updated] = await f.settings(dec2);
  assert.ok(updated?.rule);
  assert.equal(updated.rule.threshold, '7');
  f.interceptSave(() => f.sql.exec("UPDATE connections SET status='paused'"));
  assert.equal(await f.save(dec2, updated.rule.revision, target, '3'), 'changed');
  assert.equal((await f.settings(dec2))[0]?.available, false);
  assert.equal((await f.preview(dec2))?.state, 'paused');
});

test('Vercel budget edits cannot commit after the Pacific month rolls over during the save', async t => {
  using f = fixture();
  await f.charge('2026-11-29', '3');
  f.storedRule();
  const beforeMidnight = '2026-12-01T07:59:59.999Z';
  t.mock.timers.enable({apis: ['Date'], now: Date.parse(beforeMidnight)});
  let writeTime = beforeMidnight;
  f.sql.function('strftime', (_format, source) => {
    assert.equal(source, 'now');
    return writeTime;
  });

  f.interceptSave(() => { writeTime = pacificDecember; });
  assert.equal(await saveBudgetRule(f.db, target, 'initial', '4', true), 'changed');
  assert.deepEqual({...f.sql.prepare('SELECT threshold, revision FROM budget_rules').get()},
    {threshold: '10', revision: 'initial'});
});

test('scoped Vercel uses the actual exclusive Pacific boundary after a DST change',async () => {
  using f = fixture();
  f.storedRule();
  await f.charge('2026-11-01','3');
  const now = new Date('2026-11-02T08:00:00.000Z');
  const scope = {connectionId:'vercel',currency:'USD',from:'2026-11-01',to:'2026-11-01'};
  const report = await loadDashboardBudget(f.db,{now,scope});
  assert.deepEqual(report.rows.map(row => [row.periodStart,row.periodEnd,row.amount,row.actualThrough]),
    [['2026-11-01T07:00:00.000Z','2026-12-01T08:00:00.000Z','3','2026-11-02T08:00:00.000Z']]);
});
