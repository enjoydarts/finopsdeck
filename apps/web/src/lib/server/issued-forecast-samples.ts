import { moonshotReportingDay } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { calculateForecastAmounts, countForecastDays, forecastCheckpointDays, scoreForecastDays, scoreForecastMonth,
  shiftForecastDate, storedAmount, type ForecastDay, type ForecastSample, type MonthEndForecastBacktest } from './forecast-sample-model.ts';

type Source='openrouter'|'moonshot';
type Sample=ForecastSample<Source>;
type Draft=Omit<Sample,'capturedAt'>;
type CaptureJob={connectionId:string;generation:number;providerId:Source};
type CaptureGuard={ctes?:string;current:string;args:readonly (string|number|null)[]};
const timeZones={openrouter:'UTC',moonshot:'Asia/Shanghai'} as const;
export type IssuedMonthEndBacktest=MonthEndForecastBacktest<(typeof timeZones)[Source]>;
const payerKey=/^[a-f0-9]{64}$/;
const instant=(timestamp:number)=>new Date(timestamp).toISOString();
const midnight=(date:string)=>date+'T00:00:00.000Z';

function validCurrency(provider:Source,currency:string) {
  return currency==='USD' || (provider==='moonshot' && currency==='CNY');
}

function comparableAmount(amount:string) {
  return !amount.startsWith('-') && storedAmount(amount);
}

export function issuedForecastWindow(provider:Source,now:Date) {
  const date=instant(now.getTime()+(provider==='moonshot' ? 8*3_600_000 : 0)).slice(0,10);
  const month=utcCalendarMonth(date);
  const {opensAt,closesAt}=provider==='moonshot' ? {
    opensAt:moonshotReportingDay(shiftForecastDate(date,-1)).readyAt,closesAt:moonshotReportingDay(date).periodEnd
  } : {opensAt:midnight(date),closesAt:midnight(shiftForecastDate(date,1))};
  return {date,periodStart:month.periodStart.slice(0,10),periodEnd:month.periodEnd.slice(0,10),opensAt,closesAt};
}

export function makeIssuedForecastSample(provider:Source,now:Date,billingAccountKey:string,currency:string,
  days:readonly ForecastDay[]):Draft|null {
  const {date,periodStart,periodEnd,opensAt}=issuedForecastWindow(provider,now);
  if (now.toISOString()<opensAt || !payerKey.test(billingAccountKey) || !validCurrency(provider,currency) ||
    days.some(day=>!comparableAmount(day.amount))) return null;
  const amounts=calculateForecastAmounts(periodStart,periodEnd,date,currency,days);
  return amounts ? {date,currency,source:provider,billingAccountKey,...amounts} : null;
}

// The caller's guard verifies exact provider receipts in this same write transaction.
// Parameters ?1 through ?11 belong to the shared insert and ?12 onward to that guard.
export function issuedForecastWrite(db:D1Database,job:CaptureJob,sample:Draft,asOf:string,
  clock:(()=>string)|undefined,guard:CaptureGuard) {
  const format="'%Y-%m-%dT%H:%M:%fZ'";
  const writeTime=`COALESCE(?8,strftime(${format},'now'))`;
  const opens=`strftime(${format},?4,CASE ?3 WHEN 'moonshot' THEN '-1 hour' ELSE '+0 hours' END)`;
  const closes=`strftime(${format},?4,CASE ?3 WHEN 'moonshot' THEN '+16 hours' ELSE '+24 hours' END)`;
  const ctes=guard.ctes ? `WITH ${guard.ctes}` : '';
  return db.prepare(`${ctes} INSERT INTO issued_forecast_samples(connection_id,forecast_date,currency,source,
      billing_account_key,captured_at,observed_days,daily_amount,month_end_amount,model_version)
    SELECT c.id,?4,?5,?3,?6,${writeTime},?11,?9,?10,1 FROM connections c
    WHERE c.id=?1 AND c.generation=?2 AND c.provider_id=?3 AND c.status<>'paused'
      AND ?7>=${opens} AND ${writeTime}>=?7 AND ${writeTime}<${closes}
      AND (${guard.current})
    ON CONFLICT(connection_id,forecast_date,currency) DO NOTHING`)
    .bind(job.connectionId,job.generation,sample.source===job.providerId ? job.providerId : '',
      sample.date,sample.currency,sample.billingAccountKey,asOf,clock?.() ?? null,
      sample.dailyAmount,sample.monthEndAmount,sample.observedDays,...guard.args);
}

function validSample(sample:Sample) {
  if (sample.capturedAt.length!==24) return false;
  const capturedAt=Date.parse(sample.capturedAt);
  if (!Number.isFinite(capturedAt) || instant(capturedAt)!==sample.capturedAt) return false;
  const {date,periodStart,opensAt}=issuedForecastWindow(sample.source,new Date(capturedAt));
  return date===sample.date && sample.capturedAt>=opensAt && sample.observedDays===countForecastDays(periodStart,date) &&
    payerKey.test(sample.billingAccountKey) && validCurrency(sample.source,sample.currency) &&
    comparableAmount(sample.dailyAmount) && comparableAmount(sample.monthEndAmount);
}

export async function loadIssuedForecastSamples(db:D1Database,connectionId:string,provider:Source,now:Date) {
  const {date,periodStart}=issuedForecastWindow(provider,now);
  const checkpoint=shiftForecastDate(periodStart,-forecastCheckpointDays);
  const columns=`forecast_date AS date,currency,source,billing_account_key AS billingAccountKey,
    captured_at AS capturedAt,observed_days AS observedDays,daily_amount AS dailyAmount,month_end_amount AS monthEndAmount`;
  const daily:Sample[]=[];
  const previous:Sample[]=[];
  // At most two native currency partitions for each of the 31 queried dates.
  const limit=62;
  try {
    const {results}=await db.prepare(`SELECT ${columns} FROM issued_forecast_samples
      WHERE connection_id=?1 AND source=?2 AND forecast_date=?3 AND captured_at<=?6 AND model_version=1
      UNION ALL
      SELECT ${columns} FROM issued_forecast_samples
      WHERE connection_id=?1 AND source=?2 AND forecast_date>=?4 AND forecast_date<?5 AND captured_at<=?6 AND model_version=1
      LIMIT ${limit+1}`).bind(connectionId,provider,checkpoint,periodStart,date,now.toISOString()).all<Sample>();
    if (results.length<=limit) {
      for (const row of results) {
        if (validSample(row)) (row.date===checkpoint ? previous : daily).push(row);
      }
    }
  } catch {
    console.warn('issued_forecast_samples_unavailable');
  }
  return {daily,previous};
}

export function scoreIssuedDailyForecasts(samples:readonly Sample[],provider:Source,payer:string|null|undefined,
  currency:string,days:readonly ForecastDay[]) {
  return scoreForecastDays(samples,provider,payer,currency,days.filter(day=>comparableAmount(day.amount)));
}

export function scoreIssuedMonthEndForecast(sample:Sample,provider:Source,payer:string|null|undefined,
  days:readonly ForecastDay[]):IssuedMonthEndBacktest|null {
  return scoreForecastMonth(sample,provider,payer,timeZones[provider],days.filter(day=>comparableAmount(day.amount)));
}
