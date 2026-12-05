import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadUtcForecastSamples, makeUtcForecastSample, scoreUtcDailyForecasts, scoreUtcMonthEndForecast,
  utcForecastWrite, type UtcForecastSample } from '../src/lib/server/utc-forecast-samples.ts';

const payer='a'.repeat(64);
const source='github_personal_metered';
const utcDays=(count:number,amount='2')=>Array.from({length:count},(_,i)=>({
  date:'2028-02-'+String(i+1).padStart(2,'0'),amount,currency:'USD'
}));

test('lag-aware UTC samples first issue after three mature days and keep the open target date',()=>{
  for (const [source,date] of [['openai_organization_cost','2028-02-05'],['oci_cost_analysis','2028-02-06']] as const) {
    const now=new Date(date+'T00:00:00.000Z');
    assert.equal(makeUtcForecastSample(new Date(now.getTime()-1),source,payer,'USD',utcDays(3)),null);
    const sample=makeUtcForecastSample(now,source,payer,'USD',utcDays(3));
    assert.deepEqual(sample,{date,source,billingAccountKey:payer,currency:'USD',observedDays:3,dailyAmount:'2',monthEndAmount:'58'});
  }
});

test('the UTC storage migration preserves issued forecasts, cascades and retention',()=>{
  using sql=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  sql.exec("CREATE TABLE connections(id TEXT PRIMARY KEY); INSERT INTO connections VALUES('gh'),('cf')");
  const directory=new URL('../../../packages/db/migrations/',import.meta.url);
  sql.exec(readFileSync(new URL('0122_utc_forecast_samples.sql',directory),'utf8'));
  const insert=sql.prepare(`INSERT INTO utc_forecast_samples VALUES (?,?,?, ?, ?, ?, 3, ?, ?, 1)`);
  insert.run('gh','2028-02-04','USD',source,payer,'2028-02-04T10:00:00.000Z','-2','-58');
  insert.run('cf','2028-02-04','EUR','cloudflare_metered',payer,'2028-02-04T10:00:00.000Z','0','0');
  const before=sql.prepare('SELECT * FROM utc_forecast_samples ORDER BY connection_id').all();
  sql.exec(readFileSync(new URL('0123_mature_utc_forecast_samples.sql',directory),'utf8'));
  const legacy=sql.prepare('SELECT * FROM utc_forecast_samples ORDER BY connection_id').all();
  assert.deepEqual(legacy.map(({training_observed_at,...row})=>{assert.equal(training_observed_at,null);return {...row};}),
    before.map(row=>({...row})));
  sql.prepare(`INSERT INTO utc_forecast_samples
    (connection_id,forecast_date,currency,source,billing_account_key,captured_at,observed_days,daily_amount,month_end_amount,training_observed_at)
    VALUES ('gh','2028-04-05','USD','openai_organization_cost',?,'2028-04-05T10:00:00.000Z',3,'1','30','2028-04-05T08:00:00.000Z')`).run(payer);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM utc_forecast_samples WHERE connection_id='gh'").get()?.n,1);
  // The ledger exists in production before 0125 adds a provider-specific date index.
  sql.exec("CREATE TABLE cost_records(connection_id TEXT,charge_period_start TEXT,source_revision TEXT,observed_at TEXT,metric_id TEXT,scope TEXT,grain TEXT,resource_id TEXT)");
  const beforeAnthropicMigration=sql.prepare('SELECT * FROM utc_forecast_samples ORDER BY connection_id').all();
  sql.exec(readFileSync(new URL('0125_anthropic_utc_forecast_samples.sql',directory),'utf8'));
  assert.deepEqual(sql.prepare('SELECT * FROM utc_forecast_samples ORDER BY connection_id').all(),beforeAnthropicMigration);
  sql.exec("DELETE FROM connections WHERE id='gh'");
  assert.equal(sql.prepare("SELECT count(*) AS n FROM utc_forecast_samples WHERE connection_id='gh'").get()?.n,0);
});

test('UTC captures use all earlier dates and retain signed exact decimal predictions on leap months',()=>{
  const clock=new Date('2028-02-04T23:59:59.000Z');
  const readings=utcDays(3,'-0.125000000000000001');
  const sample=makeUtcForecastSample(clock,source,payer,'USD',readings);
  assert.equal(sample?.date,'2028-02-04');
  assert.equal(sample?.observedDays,3);
  assert.equal(sample?.dailyAmount,'-0.125000000000000001');
  assert.equal(sample?.monthEndAmount,'-3.625000000000000029');
  assert.equal(makeUtcForecastSample(new Date('2028-02-03T23:59:59.000Z'),source,payer,'USD',readings),null);
  assert.equal(makeUtcForecastSample(clock,source,payer,'USD',readings.slice(1)),null);
  assert.equal(makeUtcForecastSample(clock,source,payer,'USD',[readings[0]!,readings[0]!,readings[1]!]),null);
  const large=makeUtcForecastSample(clock,source,payer,'USD',[
    ...utcDays(1,'9'.repeat(228)),
    {date:'2028-02-02',amount:'0.'+'0'.repeat(225)+'1',currency:'USD'},
    {date:'2028-02-03',amount:'0',currency:'USD'}
  ]);
  assert.ok(large && large.monthEndAmount.length>440,'the bound keeps the longest valid native forecasts');
});

test('UTC scores compare frozen predictions with verified same-payer signed actuals and require a full prior month',()=>{
  const sample:UtcForecastSample={date:'2028-02-23',currency:'USD',source,billingAccountKey:payer,
    capturedAt:'2028-02-23T09:00:00.000Z',observedDays:22,dailyAmount:'2',monthEndAmount:'58'};
  const days=utcDays(29);
  days[22]!.amount='-0.500000000000000001';
  assert.deepEqual(scoreUtcDailyForecasts([sample],source,payer,'USD',days),{
    scoredDays:1,meanAbsoluteError:{amount:'2.500000000000000001',currency:'USD'}
  });
  assert.equal(scoreUtcDailyForecasts([sample],source,'b'.repeat(64),'USD',days),null);
  const month=scoreUtcMonthEndForecast(sample,source,payer,days);
  assert.deepEqual(month?.reportingPeriod,{timeZone:'UTC',periodStart:'2028-02-01',periodEnd:'2028-03-01'});
  assert.deepEqual(month?.actual,{amount:'55.499999999999999999',currency:'USD'});
  assert.deepEqual(month?.absoluteError,{amount:'2.500000000000000001',currency:'USD'});
  assert.equal(scoreUtcMonthEndForecast(sample,source,payer,days.slice(1)),null);
  assert.equal(scoreUtcMonthEndForecast(sample,source,payer,[...days.slice(1),
    {date:'2028-02-30',amount:'72.5',currency:'USD'}]),null);
  assert.equal(scoreUtcMonthEndForecast(sample,'github_organization_metered',payer,days),null);
  assert.equal(scoreUtcMonthEndForecast({...sample,date:'2028-02-24'},source,payer,days),null);
});

test('UTC writes enforce generation, atomic proof, first capture and open-day clock with bounded reads',async()=>{
  using sql=new DatabaseSync(':memory:');
  sql.exec("CREATE TABLE connections(id TEXT PRIMARY KEY,provider_id TEXT,generation INTEGER,status TEXT); INSERT INTO connections VALUES('c','github',1,'connected')");
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0122_utc_forecast_samples.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0123_mature_utc_forecast_samples.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0070_cloudflare_daily_billing_receipts.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../../../packages/db/migrations/0136_cloudflare_billing_subscription_scope.sql',import.meta.url),'utf8'));
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){const statement=sql.prepare(query);return {
    all:()=>({results:statement.all(...args)}),run:()=>statement.run(...args)
  };}};}} as unknown as D1Database;
  const job={providerId:'github' as const,connectionId:'c',generation:1};
  const now='2028-02-23T23:59:59.999Z';
  const sample=makeUtcForecastSample(new Date(now),source,payer,'USD',utcDays(22))!;
  const write=(current:string,generation=1,end=now,daily=sample.dailyAmount)=>
    utcForecastWrite(db,{...job,generation},{...sample,dailyAmount:daily},now,()=>end,{current,args:[]}).run();
  await write('0');
  await write('1',0);
  await write('1',1,'2028-02-24T00:00:00.000Z');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM utc_forecast_samples').get()?.n,0);
  await write('1');
  await write('1',1,now,'9');
  const prior=await loadUtcForecastSamples(db,'c',new Date('2028-03-01T00:00:00.000Z'));
  assert.equal(prior.previous.length,1);
  assert.equal(prior.previous[0]?.dailyAmount,'2');
  assert.equal(prior.daily.length,0);
  sql.prepare(`INSERT INTO utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
    captured_at,observed_days,daily_amount,month_end_amount)
    VALUES ('c','2028-02-24','USD',?,?,'2028-02-24T10:00:00.000Z',23,?,'1')`).run(source,payer,'9'.repeat(512));
  const latest=await loadUtcForecastSamples(db,'c',new Date('2028-02-25T00:00:00.000Z'));
  assert.deepEqual(latest.daily.map(row=>row.date),['2028-02-23'],'a corrupted sample cannot abort exact scoring');
});
