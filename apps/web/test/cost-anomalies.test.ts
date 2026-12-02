import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadCurrentCostAnomalies } from '../src/lib/server/cost-anomalies.ts';
import { anthropicAnalyticsCostRef } from '../../../packages/providers/src/cost-mapping.ts';

const now = new Date('2026-12-02T15:00:00.000Z');
const day = '2026-12-01';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const db = {prepare(query: string) { return {
    bind: (...values: SQLInputValue[]) => ({all: () => ({results:sql.prepare(query).all(...values)})})
  }; }};
  function connect(id = 'one') {
    sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
      VALUES (?,'anthropic',?,'connected','2026-10-01',0)`).run(id,id);
  }
  function reading({date, amount, key = date, source = anthropicAnalyticsCostRef, quality = 'complete',
    revision, observedAt = now.toISOString(), currency = 'USD', scope = 'account'}: {
      date:string;amount:string;key?:string;source?:string;quality?:string;revision?:string|null;
      observedAt?:string;currency?:string;scope?:string;
    }) {
    const start = date + 'T00:00:00.000Z';
    const end = new Date(Date.parse(start) + 86_400_000).toISOString();
    sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,source_type,mapping_version,
      source_ref,billing_currency,charge_period_start,charge_period_end,reported_cost,metric_id,grain,scope,completeness,observed_at)
      VALUES ('one',?,?,'provider_api','anthropic/1',?,?,?,?,?,'anthropic.daily_cost','daily',?,?,?)`)
      .run(key,revision === undefined ? end : revision,source,currency,start,end,amount,scope,quality,observedAt);
  }
  function baseline(amount = '2.12') {
    for (let date = 20; date < 27; date++) reading({date:'2026-11-' + date,amount});
  }
  return {db:db as unknown as D1Database,sql,connect,reading,baseline,[Symbol.dispose]:() => sql.close()};
}

test('Anthropic uses the exact USD rule and discloses the thresholds used', async () => {
  using f = fixture();
  f.connect();
  f.baseline('10');
  f.reading({date:day,amount:'15.01'});
  f.sql.prepare(`INSERT INTO cost_anomaly_thresholds
    (currency,minimum_absolute_increase,minimum_relative_increase_bps,revision) VALUES (?,?,?,?)`)
    .run('USD','1.123456',5011,'fixture-rule');
  const report = await loadCurrentCostAnomalies(f.db,now);
  assert.equal(report.state,'assessed');
  if (report.state !== 'assessed') return;
  assert.equal(report.assessment.kind,'normal');
  assert.deepEqual(report.assessment.thresholds,{minimumAbsoluteIncrease:'1.123456',minimumRelativeIncreaseBps:5011});
});

test('recent recorded daily usage makes the anomaly comparable without invoice or exchange-rate values', async () => {
  using f = fixture();
  f.connect();
  f.baseline();
  f.reading({date:day,amount:'16.1234567890123456789',revision:'2026-12-02T12:00:00.000Z'});
  f.reading({date:day,key:'older',amount:'1000'});
  f.reading({date:day,key:'eur',amount:'100',currency:'EUR'});
  f.reading({date:day,key:'resource',amount:'100',scope:'resource'});
  f.reading({date:'2026-12-02',amount:'300'});
  const report = await loadCurrentCostAnomalies(f.db,now);
  assert.equal(report.state,'assessed');
  if (report.state !== 'assessed') return;
  assert.equal(report.connectionId,'one');
  const {kind,currency,expected,observed,delta,baseline} = report.assessment;
  assert.deepEqual({kind,currency,expected,observed,delta,baseline},{kind:'spike',currency:'USD',expected:'2.12',
    observed:'16.1234567890123456789',delta:'14.0034567890123456789',
    baseline:{start:'2026-11-03',end:'2026-12-01',usableDays:7}});
});

test('incomplete daily revisions and different report routes remain missing', async () => {
  using f = fixture();
  f.connect();
  f.baseline();
  f.reading({date:day,amount:'20'});
  f.reading({date:day,key:'partial',amount:'20',quality:'partial',revision:'2026-12-02T10:00:00.000Z'});
  f.reading({date:'2026-11-27',amount:'50',revision:null});
  f.reading({date:'2026-11-28',amount:'999',source:'legacy'});
  f.reading({date:'2026-11-29',amount:'100',revision:'2026-11-29T23:00:00.000Z'});
  f.reading({date:'2026-11-30',amount:'100',revision:'2026-12-02T14:30:00.000Z',observedAt:'2026-12-02T14:00:00.000Z'});
  const report = await loadCurrentCostAnomalies(f.db,now);
  assert.equal(report.state,'assessed');
  if (report.state !== 'assessed') return;
  assert.equal(report.assessment.kind,'unavailable');
  assert.equal(report.assessment.reason,'missing_candidate');
  assert.equal(report.assessment.baseline.usableDays,7);
  assert.equal(report.assessment.observed,null);
});

test('unidentified organizations cannot safely produce a shared assessment across saved connections', async () => {
  using f = fixture();
  assert.equal((await loadCurrentCostAnomalies(f.db,now)).state,'no_connection');
  f.connect();
  f.connect('two');
  assert.equal((await loadCurrentCostAnomalies(f.db,now)).state,'ambiguous_scope');
});

test('scheduled assessments cannot use an import received after the live report', async () => {
  using f = fixture();
  f.connect();
  f.baseline();
  f.reading({date:day,amount:'20',observedAt:'2026-12-02T15:10:00.000Z'});
  const scheduledAt = new Date('2026-12-02T15:15:00.000Z');
  const liveCutoff = await loadCurrentCostAnomalies(f.db,scheduledAt,now.toISOString());
  const current = await loadCurrentCostAnomalies(f.db,scheduledAt);
  assert.equal(liveCutoff.state,'assessed');
  assert.equal(current.state,'assessed');
  if (liveCutoff.state !== 'assessed' || current.state !== 'assessed') return;
  assert.equal(liveCutoff.assessment.reason,'missing_candidate');
  assert.equal(current.assessment.kind,'spike');
});
