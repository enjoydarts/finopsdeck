import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { budgetRuleSettings, removeBudgetRule, saveBudgetRule } from '../src/lib/server/alert-thresholds.ts';
import { loadDashboardBudget } from '../src/lib/server/dashboard-budget.ts';

const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
const monthStart = '2026-12-01T00:00:00.000Z';
const monthEnd = '2027-01-01T00:00:00.000Z';
const dayTwo = '2026-12-02T00:00:00.000Z';
const observedAt = '2026-12-02T06:00:00.000Z';
const target = {
  connectionId: 'cf', resourceId: 'account', metricId: 'cloudflare.daily_workers_billed_usage_cost', currency: 'USD'
};

function fixture() {
  const sql = new DatabaseSync(':memory:');
  for (const migration of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(migration, migrations), 'utf8'));
  }
  let beforeRun: (() => void) | undefined;
  const reads: string[] = [];
  function prepare(query: string, values: SQLInputValue[] = []) {
    function read() {
      reads.push(query);
      return sql.prepare(query);
    }
    return {
      bind: (...args: SQLInputValue[]) => prepare(query, args),
      first: async () => read().get(...values) ?? null,
      all: async () => ({ results: read().all(...values) }),
      run: async () => {
        beforeRun?.();
        return { meta: sql.prepare(query).run(...values) };
      }
    };
  }
  const db = { prepare } as unknown as D1Database;
  sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at,last_collected_at)
    VALUES ('cf','cloudflare','Cloudflare account','connected',?,0,?)`).run(monthStart, observedAt);
  function legacyCost() {
    sql.prepare(`INSERT INTO metric_current(connection_id,resource_id,metric_id,kind,value,unit,currency,source,
      quality,coverage,completeness,observed_at,period_start,period_end)
      VALUES ('cf','account',?,'cost','12','money','USD','api','actual','account','complete',?,?,?)`)
      .run(target.metricId, observedAt, monthStart, dayTwo);
  }
  function legacyRule() {
    sql.prepare(`INSERT INTO budget_rules(connection_id,resource_id,metric_id,currency,coverage,measurement,threshold,notify,revision) VALUES ('cf','account',?,'USD','account','daily','10',0,'initial')`).run(target.metricId);
    sql.prepare(`INSERT INTO budget_observations VALUES
      ('cf','account',?,'USD',0,'account','daily',?,?,'12',?,'12',?,?,NULL)`)
      .run(target.metricId, monthStart, monthEnd, observedAt, monthStart, dayTwo);
  }
  function receipt(date: string, at: string, amount: string, { connection = 'cf', currency = 'USD' } = {}) {
    sql.prepare(`INSERT OR REPLACE INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges) VALUES (?,?,?,'payer',?)`)
      .run(connection, date, at, JSON.stringify([[currency, target.metricId, amount, monthStart, amount.startsWith('-')]]));
  }
  function withdraw(date: string, at: string) {
    sql.prepare(`UPDATE cloudflare_daily_billing_receipts SET observed_at = ?, charges = '[]'
      WHERE connection_id = 'cf' AND charge_date = ?`).run(at, date);
  }
  async function preview(asOf: string) {
    const { rows: [row] } = await loadDashboardBudget(db, { now: new Date(asOf) });
    return [row?.state, row?.amount, row?.difference, row?.observedAt];
  }
  return {
    sql, db, legacyCost, legacyRule, receipt, withdraw, preview, reads,
    beforeSave(callback: () => void) { beforeRun = callback; },
    [Symbol.dispose]: () => sql.close()
  };
}

test('Cloudflare observations alone cannot offer or edit a monthly budget target', async () => {
  using f = fixture();
  f.legacyCost();
  assert.deepEqual(await budgetRuleSettings(f.db, new Date(observedAt)), []);
  assert.equal(await saveBudgetRule(f.db, target, '', '10', false, new Date(observedAt)), 'changed');
  f.legacyRule();
  const [saved] = await budgetRuleSettings(f.db, new Date(observedAt));
  assert.equal(saved?.available, false);
  assert.equal(saved?.rule?.revision, 'initial');
  assert.equal(await removeBudgetRule(f.db, target, 'initial'), true);
});

test('Cloudflare Overview waits when the saved budget has only a legacy snapshot assessment', async () => {
  using f = fixture();
  f.legacyCost();
  f.legacyRule();
  assert.deepEqual(await f.preview(observedAt), ['waiting', null, null, null]);
});

test('Cloudflare settings offer the labeled native-currency target from a valid dated receipt before MTD is complete', async () => {
  using f = fixture();
  const at = '2026-12-03T08:00:00.000Z';
  f.receipt('2026-12-02', at, '0', { currency: 'EUR' });
  const [setting] = (await budgetRuleSettings(f.db, new Date(at))).filter(row => row.metricId === target.metricId);
  assert.deepEqual(setting, {
    ...target, currency: 'EUR', label: 'Cloudflare account', providerId: 'cloudflare',
    coverage: 'account', measurement: 'daily', available: true, rule: null
  });
  assert.equal(await saveBudgetRule(f.db, { ...target, currency: 'EUR' }, '', '10', false, new Date(at)), 'saved');
  assert.deepEqual(await f.preview(at), ['waiting', null, null, null]);
});

test('Cloudflare budget save rejects a peer conflict committed after the target was read', async () => {
  using f = fixture();
  f.receipt('2026-12-01', observedAt, '3');
  assert.equal(await saveBudgetRule(f.db, target, '', '10', true, new Date(observedAt)), 'saved');
  const [setting] = (await budgetRuleSettings(f.db, new Date(observedAt))).filter(row => row.metricId === target.metricId);
  assert.ok(setting?.rule);
  f.sql.prepare(`INSERT INTO connections(id,provider_id,label,status,created_at,due_at)
    VALUES ('peer','cloudflare','Same payer','connected',?,0)`).run(monthStart);
  f.beforeSave(() => f.receipt('2026-12-01', '2026-12-02T06:01:00.000Z', '20', { connection: 'peer' }));
  assert.equal(await saveBudgetRule(f.db, target, setting.rule.revision, '4', false, new Date(observedAt)), 'changed');
  const stored = f.sql.prepare('SELECT threshold, notify FROM budget_rules').get();
  assert.deepEqual({ ...stored }, { threshold: '10', notify: 1 });
});

test('withdrawing a Cloudflare date keeps the budget target editable while another independently valid date remains', async () => {
  using f = fixture();
  const nextDay = '2026-12-03T06:00:00.000Z';
  const withdrawnAt = '2026-12-03T07:00:00.000Z';
  f.receipt('2026-12-01', observedAt, '19');
  f.receipt('2026-12-02', nextDay, '3');
  assert.equal(await saveBudgetRule(f.db, target, '', '10', false, new Date(nextDay)), 'saved');
  const setting = async () =>
    (await budgetRuleSettings(f.db, new Date(withdrawnAt))).find(row => row.metricId === target.metricId);
  f.withdraw('2026-12-02', withdrawnAt);
  assert.equal((await setting())?.available, true);
  assert.deepEqual(await f.preview(withdrawnAt), ['waiting', null, null, null]);
  f.withdraw('2026-12-01', withdrawnAt);
  const unavailable = await setting();
  assert.ok(unavailable?.rule);
  assert.equal(unavailable.available, false);
  assert.equal(await removeBudgetRule(f.db, target, unavailable.rule.revision), true);
});

test('Cloudflare Overview uses retained daily receipts and updates exact spend after a signed correction', async () => {
  using f = fixture();
  f.legacyRule();
  f.receipt('2026-12-01', observedAt, '10.000000000000000001');
  assert.deepEqual(await f.preview('2026-12-03T05:59:00.000Z'),
    ['ready', '10.000000000000000001', '-0.000000000000000001', observedAt]);
  const nextDue = '2026-12-03T06:00:00.000Z';
  assert.deepEqual(await f.preview(nextDue), ['waiting', null, null, null]);
  f.receipt('2026-12-02', nextDue, '7');
  const correctedAt = '2026-12-03T07:00:00.000Z';
  f.receipt('2026-12-01', correctedAt, '-7.000000000000000001');
  assert.deepEqual(await f.preview(correctedAt),
    ['ready', '-0.000000000000000001', '10.000000000000000001', correctedAt]);
});

test('Overview reads receipts once for eligible Cloudflare rules and skips the query for paused rules', async () => {
  using f = fixture();
  f.legacyRule();
  f.receipt('2026-12-01', observedAt, '3');
  assert.deepEqual(await f.preview(observedAt), ['ready', '3', '7', observedAt]);
  assert.equal(f.reads.length, 2);
  f.reads.length = 0;
  f.sql.exec("UPDATE connections SET status = 'paused'");
  assert.deepEqual(await f.preview(observedAt), ['paused', null, null, null]);
  assert.equal(f.reads.length, 1);
});

test('scoped Cloudflare includes early actuals only when the requested end covers the advanced report', async () => {
  using f = fixture();
  f.legacyRule();
  f.receipt('2026-12-01',observedAt,'0');
  const early = '2026-12-03T05:59:00.000Z';
  const scope = {connectionId:'cf',metricId:target.metricId,from:'2026-12-01',to:'2026-12-01'};
  const first = await loadDashboardBudget(f.db,{now:new Date(early),scope});
  assert.deepEqual(first.rows.map(row=>[row.amount,row.actualThrough]),[['0','2026-12-02T00:00:00.000Z']]);
  f.receipt('2026-12-02',early,'2');
  const advanced = await loadDashboardBudget(f.db,{now:new Date(early),scope});
  assert.equal(advanced.scopedEmptyReason,'period_mismatch');
  const covered = await loadDashboardBudget(f.db,{now:new Date(early),scope:{...scope,to:'2026-12-02'}});
  assert.deepEqual(covered.rows.map(row=>[row.amount,row.actualThrough]),[['2','2026-12-03T00:00:00.000Z']]);
});
