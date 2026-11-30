import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { countMetrics, queryMetrics } from '../src/lib/server/data.ts';
import { loadProviderSpend, loadRecentCostSamples } from '../src/lib/server/provider-spend.ts';

const observedAt = '2026-11-12T06:00:00.000Z';
const correctedAt = '2026-11-21T06:00:00.000Z';
const issuedAt = '2026-11-02T06:00:00.000Z';
const first = '2026-10-01T00:00:00.000Z';
const last = '2026-11-01T00:00:00.000Z';

function fixture(sql: DatabaseSync) {
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const db = {prepare(query:string) {
    function execute(args: SQLInputValue[]) {
      return {
        all:async () => ({results:sql.prepare(query).all(...args)}),
        first:async (column?:string) => {
          const row = sql.prepare(query).get(...args);
          return (column ? row?.[column] : row) ?? null;
        }
      };
    }
    return {...execute([]),bind:(...args:SQLInputValue[]) => execute(args)};
  }} as unknown as D1Database;
  const connect = sql.prepare(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at)
    VALUES (?, ?, 'Test invoice', 'connected', ?, 0)`);
  const current = reading('metric_current');
  const history = reading('observations');
  const canonical = sql.prepare(`INSERT INTO cost_records (connection_id,source_record_key,source_revision,mapping_version,source_type,
    source_ref,billing_currency,billing_period_start,billing_period_end,billed_cost,resource_id,metric_id,grain,scope,completeness,observed_at)
    VALUES ('f',?,?,'fastly/2','provider_api','invoice API','EUR',?,?,?,?,'fastly.invoiced_amount','billing_cycle','resource','complete',?)`);

  function reading(table: 'metric_current'|'observations') {
    return sql.prepare(`INSERT INTO ${table} (connection_id, resource_id, metric_id, kind, value, unit, currency, source,
      quality, coverage, completeness, observed_at,provider_updated_at,period_start,period_end)
      VALUES (?,?,?,?,?,'money','EUR','api','actual','resource','complete',?,?,?,?)`);
  }
  return {db,connect,current,history,canonical};
}

test('Linode and Vultr invoice fallback ranks issued documents before applying the 50-row cap',async () => {
  using sql = new DatabaseSync(':memory:');
  const {db,connect,current} = fixture(sql);
  for (const provider of ['linode','vultr']) {
    connect.run(provider,provider,observedAt);
    for (let id = 1; id <= 51; id++) {
      const issued = new Date(Date.UTC(2026,0,id)).toISOString();
      current.run(provider,`invoice/${id}`,`${provider}.invoice_total`,'cost',String(id),
        id === 1 ? correctedAt : observedAt,issued,null,null);
    }
    const spend = await loadProviderSpend(db,provider,[provider],{now:new Date(correctedAt)});
    assert.deepEqual(spend.reported.map(point => point.resourceId),
      Array.from({length:50},(_,index) => `invoice/${51 - index}`));
    assert.equal(spend.partial,true);
  }
  const {results} = await loadRecentCostSamples(db);
  assert.deepEqual(results.map((row) => [row.providerId,row.value]),[['linode','51'],['vultr','51']]);
});

test('Fastly Connected Latest and spend read the verified ledger revision after a history correction',async () => {
  using sql = new DatabaseSync(':memory:');
  const {db,connect,current,canonical} = fixture(sql);
  connect.run('f','fastly',observedAt);
  current.run('f','invoice/1','fastly.invoiced_amount','cost','12',observedAt,issuedAt,first,last);
  canonical.run('corrected',issuedAt,first,last,'7','invoice/1',correctedAt);
  canonical.run('old-issue','2026-10-02T06:00:00.000Z',first,last,'9','invoice/2',correctedAt);
  canonical.run('legacy','2026-10-01T06:00:00.000Z',first,last,'99','invoice/3',observedAt);
  sql.exec("UPDATE cost_records SET mapping_version = 'fastly/legacy_invoice' WHERE source_record_key = 'legacy'");
  const {results} = await loadRecentCostSamples(db);
  assert.deepEqual(results.map(row => ({...row})),[{
    providerId:'fastly',metricId:'fastly.invoiced_amount',currency:'EUR',value:'7',periodStart:first,periodEnd:last,observedAt:correctedAt
  }]);
  const spend = await loadProviderSpend(db,'fastly',['f'],{now:new Date(correctedAt)});
  assert.deepEqual(spend.reported.map(row => [row.resourceId,row.amount,row.periodStart,row.periodEnd]),[
    ['invoice/1','7',first,last],['invoice/2','9',first,last],['invoice/3','99',null,null]
  ]);
  sql.exec("DELETE FROM cost_records WHERE mapping_version = 'fastly/2'");
  sql.exec("UPDATE cost_records SET source_revision = NULL WHERE source_record_key = 'legacy'");
  const legacy = await loadRecentCostSamples(db);
  assert.deepEqual(legacy.results.map(row => ({...row})),[{
    providerId:'fastly',metricId:'fastly.invoiced_amount',currency:'EUR',value:'99',periodStart:null,periodEnd:null,observedAt
  }]);
});

test('Fastly current and history queries filter superseded invoice revisions without mutating archived rows',async () => {
  using sql = new DatabaseSync(':memory:');
  const {db,connect,current,history,canonical} = fixture(sql);
  connect.run('f','fastly',observedAt);
  const invoice = 'fastly.invoiced_amount';
  const details = 'fastly.invoiced_product_region_amount';
  const oldGroup = 'invoice-product-region/1/line/group/product/region';
  for (const table of [current,history]) {
    table.run('f','invoice/1',invoice,'cost','12',observedAt,issuedAt,first,last);
    table.run('f',oldGroup,details,'cost','12',observedAt,issuedAt,first,last);
    table.run('f','untouched','another.metric','gauge','5',observedAt,issuedAt,first,last);
  }
  canonical.run('latest',issuedAt,first,last,'7','invoice/1',correctedAt);
  history.run('f','invoice/1',invoice,'cost','7',correctedAt,issuedAt,first,last);
  history.run('f','invoice-product-region/1/line/group/corrected/region',details,'cost','7',correctedAt,issuedAt,first,last);
  const older = '2026-10-02T06:00:00.000Z';
  canonical.run('historical-only',older,first,last,'2','invoice/2',correctedAt);
  history.run('f','invoice/2',invoice,'cost','2',correctedAt,older,first,last);
  history.run('f','invoice-product-region/2/line/group/older/region',details,'cost','2',correctedAt,older,first,last);
  const options = {connectionId:'f',limit:10};
  const currentRows = await queryMetrics(db,options);
  assert.deepEqual(currentRows.map(row => [row.metricId,row.value]).toSorted(),[
    ['another.metric','5'],[invoice,'7'],[details,'7']
  ]);
  assert.equal(await countMetrics(db,options),3);
  for (const reportingWindow of [false,true]) {
    const historical = {...options,history:true,reportingWindow};
    const rows = await queryMetrics(db,historical);
    assert.deepEqual(rows.map(row => [row.metricId,row.value]).toSorted(),[
      ['another.metric','5'],[invoice,'2'],[invoice,'7'],[details,'2'],[details,'7']
    ]);
    assert.equal(await countMetrics(db,historical),5);
  }
  assert.equal(sql.prepare('SELECT count(*) AS n FROM observations').get()?.n,7);
});

test('reviewed invoice estimates and Linode line amounts are Billing measurements',async () => {
  using sql = new DatabaseSync(':memory:');
  const {db,connect,current,history} = fixture(sql);
  const monetaryGauges = ['linode.current_invoice_estimate','linode.invoice_subtotal','linode.invoice_tax','vultr.pending_charges'];
  for (const id of ['linode','vultr']) connect.run(id,id,observedAt);
  for (const table of [current,history]) {
    for (const metricId of monetaryGauges) {
      table.run(metricId.split('.')[0], 'account',metricId,'gauge','1',observedAt,null,null,null);
    }
  }
  for (const history of [false,true]) {
    assert.deepEqual(await queryMetrics(db,{history,kinds:['gauge'],financialKinds:true,limit:10}),[]);
    const points = await queryMetrics(db,{history,kinds:['cost'],financialKinds:true,limit:10});
    assert.deepEqual(points.map(point => point.metricId),monetaryGauges);
  }
});
