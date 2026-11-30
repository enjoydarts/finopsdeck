import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { loadDashboardSeries } from '../src/lib/server/provider-dashboard.ts';

const interval = { from:'2026-11-10T15:00:00.000Z',to:'2026-11-13T15:00:00.000Z',fromDate:'2026-11-11',toDate:'2026-11-13' };
const metric = 'cloudflare.daily_r2_billed_usage_cost';
const sections = [{id:'billing',label:'billing',metrics:[{id:metric,chart:'bar',grain:'daily'}]}] as const;

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('one','cloudflare','First','connected','2026-01-01',0),('two','cloudflare','Second','connected','2026-01-01',0);`);
  const db = {
    prepare(query: string, args: SQLInputValue[] = []) {
      return { bind: (...values: SQLInputValue[]) => db.prepare(query,values),
        all: () => ({results:sql.prepare(query).all(...args)}) };
    },
    batch(statements: { all():unknown }[]) { return statements.map(statement => statement.all()); }
  };
  function record({value, id = 'one', metricId = metric, currency = 'USD', resource = 'db/1', coverage = 'resource',
    quality = 'actual', observed = '2026-11-29T12:00:00.000Z', reportedDate = '2026-11-11'}:
    {value:string;id?:string;metricId?:string;currency?:string;resource?:string;coverage?:string;quality?:string;observed?:string;reportedDate?:string}) {
    sql.prepare(`INSERT INTO observations (connection_id,resource_id,metric_id,kind,value,unit,currency,source,quality,
      coverage,completeness,observed_at,reported_date) VALUES (?,?,?,'cost',?,'money',?,'api',?,?,'complete',?,?)`)
      .run(id,resource,metricId,value,currency,quality,coverage,observed,reportedDate);
  }
  return {db:db as unknown as D1Database, record, sql};
}

test('provider chart preserves original metric series and latest corrections for an imported calendar date',async () => {
  const { db,record,sql } = fixture();
  try {
    record({value:'101'});
    record({value:'-12.34567890123456789',observed:'2026-11-30T12:00:00.000Z'});
    record({value:'0',reportedDate:'2026-11-13',observed:'2026-11-29T12:01:00.000Z'});
    record({value:'8',currency:'EUR'});
    record({value:'9',quality:'estimated',observed:'2026-11-29T12:02:00.000Z'});
    record({value:'17',id:'two'});
    record({value:'1',reportedDate:'2026-11-14',observed:'2026-11-29T12:03:00.000Z'});
    record({value:'96',coverage:'account',observed:'2026-11-29T13:00:00.000Z'});
    record({value:'0',quality:'unavailable',observed:'2026-11-29T13:01:00.000Z'});
    record({value:'',reportedDate:'2026-11-12',observed:'2026-11-29T13:02:00.000Z'});
    const result = await loadDashboardSeries(db,{connectionId:'one',resourceId:'db/1',sections,interval,page:1});
    assert.equal(result.series.length,3);
    const actual = result.series.find(series => series.currency === 'USD' && series.quality === 'actual');
    assert.deepEqual(actual?.samples.map(sample => [sample.at,sample.calendarDate,sample.value]),[
      ['2026-11-11T00:00:00.000Z',true,'-12.34567890123456789'], ['2026-11-13T00:00:00.000Z',true,'0']
    ]);
    assert.equal(result.series.find(series => series.currency === 'EUR')?.samples[0]?.value,'8');
    assert.equal(result.series.find(series => series.quality === 'estimated')?.samples[0]?.value,'9');
  } finally { sql.close(); }
});

test('one noisy metric does not crowd out other metric series, including undeclared legacy metrics',async () => {
  const { db,record,sql } = fixture();
  try {
    for(let index = 0; index < 14; index++) record({value:'1',resource:'db/' + String(index).padStart(2,'0')});
    record({value:'7',metricId:'cloudflare.removed_metric',resource:'db/99'});
    const first = await loadDashboardSeries(db,{connectionId:'one',sections,interval,page:1});
    assert.equal(first.hasNext,true);
    const second = await loadDashboardSeries(db,{connectionId:'one',sections,interval,page:2});
    assert.ok(second.series.some(series => series.section === 'other' && series.metricId === 'cloudflare.removed_metric'));
    assert.equal(second.hasNext,false);
  } finally { sql.close(); }
});
