import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { issuedForecastWindow, issuedForecastWrite, loadIssuedForecastSamples, makeIssuedForecastSample,
  scoreIssuedDailyForecasts, scoreIssuedMonthEndForecast } from '../src/lib/server/issued-forecast-samples.ts';

const payer='a'.repeat(64);
const days=(count:number,currency='CNY',amount='1.00001')=>Array.from({length:count},(_,i)=>({
  date:'2028-02-'+String(i+1).padStart(2,'0'),amount,currency
}));
const warmup='2028-02-03T23:00:00.000Z';
const checkpoint='2028-02-22T23:00:00.000Z';

function fixture() {
  const sql=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  sql.exec(`CREATE TABLE connections(id TEXT PRIMARY KEY,provider_id TEXT,generation INTEGER,status TEXT);
    INSERT INTO connections VALUES ('c','moonshot',1,'connected'),('r','openrouter',2,'connected');`);
  const migrations=new URL('../../../packages/db/migrations/',import.meta.url);
  for (const file of ['0122_utc_forecast_samples.sql','0123_mature_utc_forecast_samples.sql','0124_issued_forecast_samples.sql']) {
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const db={prepare(query:string){return {bind(...args:SQLInputValue[]){const statement=sql.prepare(query);return {
    all:()=>({results:statement.all(...args)}),run:()=>statement.run(...args)
  };}};}} as unknown as D1Database;
  return {sql,db,[Symbol.dispose]:()=>sql.close()};
}

test('a Kimi issue day begins at 07:00 Shanghai, including the UTC month rollover',()=>{
  assert.deepEqual(issuedForecastWindow('moonshot',new Date('2028-02-29T16:00:00.000Z')),{
    date:'2028-03-01',periodStart:'2028-03-01',periodEnd:'2028-04-01',
    opensAt:'2028-02-29T23:00:00.000Z',closesAt:'2028-03-01T16:00:00.000Z'
  });
  assert.equal(makeIssuedForecastSample('moonshot',new Date(Date.parse(warmup)-1),payer,'CNY',days(3)),null);
  assert.equal(makeIssuedForecastSample('moonshot',new Date(warmup),payer,'CNY',days(3))?.monthEndAmount,'29.00029');
  assert.equal(makeIssuedForecastSample('moonshot',new Date(warmup),payer,'CNY',days(3,'CNY','-1')),null);
  assert.equal(makeIssuedForecastSample('openrouter',new Date(warmup),payer,'USD',days(3,'USD')),null);
  assert.equal(makeIssuedForecastSample('openrouter',new Date('2028-02-04T00:00:00.000Z'),payer,'USD',days(3,'USD','0'))?.dailyAmount,'0');
});

test('guarded first issuance preserves exact dates and scores only a complete native prior month',async()=>{
  using f=fixture();
  const sample=makeIssuedForecastSample('moonshot',new Date(checkpoint),payer,'CNY',days(22))!;
  const job={providerId:'moonshot' as const,connectionId:'c',generation:1};
  const write=(end:string,generation=1,proof=1,dailyAmount=sample.dailyAmount)=>issuedForecastWrite(f.db,
    {...job,generation},{...sample,dailyAmount},checkpoint,()=>end,{current:'?12=1',args:[proof]}).run();
  await write(checkpoint,0);
  await write(checkpoint,1,0);
  await write('2028-02-23T16:00:00.000Z');
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM issued_forecast_samples').get()?.count,0);
  await write(checkpoint);
  await write(checkpoint,1,1,'9');
  f.sql.prepare(`INSERT INTO issued_forecast_samples(connection_id,forecast_date,currency,source,
    billing_account_key,captured_at,observed_days,daily_amount,month_end_amount)
    VALUES ('c','2028-02-22','CNY','moonshot',?,'+275760-09-13T00:00:00.000Z',21,'1','29')`).run(payer);
  const {daily}=await loadIssuedForecastSamples(f.db,'c','moonshot',new Date('2028-02-24T00:00:00.000Z'));
  assert.equal(daily[0]?.dailyAmount,'1.00001');
  const scoredDays=[{date:'2028-02-23',amount:'0',currency:'CNY'}];
  assert.deepEqual(scoreIssuedDailyForecasts(daily,'moonshot',payer,'CNY',scoredDays),{
    scoredDays:1,meanAbsoluteError:{amount:'1.00001',currency:'CNY'}
  });
  assert.equal(scoreIssuedDailyForecasts(daily,'moonshot','b'.repeat(64),'CNY',scoredDays),null);
  const {previous}=await loadIssuedForecastSamples(f.db,'c','moonshot',new Date('2028-02-29T23:00:00.000Z'));
  assert.equal(previous.length,1);
  const score=scoreIssuedMonthEndForecast(previous[0]!,'moonshot',payer,days(29,'CNY','0'));
  assert.deepEqual(score?.reportingPeriod,{timeZone:'Asia/Shanghai',periodStart:'2028-02-01',periodEnd:'2028-03-01'});
  assert.deepEqual(score?.absoluteError,{amount:'29.00029',currency:'CNY'});
  assert.equal(scoreIssuedMonthEndForecast(previous[0]!,'moonshot',payer,[...days(29).slice(1),
    {date:'2028-02-30',amount:'1',currency:'CNY'}]),null);
  f.sql.exec("DELETE FROM connections WHERE id='c'");
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM issued_forecast_samples').get()?.count,0);
});
