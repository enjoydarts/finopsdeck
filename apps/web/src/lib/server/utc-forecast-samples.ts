import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastRatio } from '../../../../../packages/pricing/src/decimal.ts';
import { addDecimal, forecastCost, subtractDecimal, type Money } from '../../../../../packages/pricing/src/index.ts';

export type UtcForecastSource='cloudflare_metered'|'github_personal_metered'|'github_organization_metered';

export interface UtcForecastSample {
  date:string;
  currency:string;
  source:UtcForecastSource;
  billingAccountKey:string;
  capturedAt:string;
  observedDays:number;
  dailyAmount:string;
  monthEndAmount:string;
}

export type UtcForecastSampleInput=Omit<UtcForecastSample,'capturedAt'>;

export interface UtcMonthEndBacktest {
  reportingPeriod:{timeZone:'UTC';periodStart:string;periodEnd:string};
  forecastDate:string;
  issuedAt:string;
  remainingDays:7;
  forecast:Money;
  actual:Money;
  absoluteError:Money;
}

type BilledDay={date:string;amount:string;currency:string};
type CaptureJob={providerId:'cloudflare'|'github';connectionId:string;generation:number};
type CaptureGuard={ctes?:string;current:string;args:readonly (string|number|null)[]};
const dayMs=86_400_000;
const horizon=7;
const dayAfter=(date:string)=>new Date(Date.parse(date)+dayMs).toISOString();
const shift=(date:string,days:number)=>new Date(Date.parse(date)+days*dayMs).toISOString().slice(0,10);
const dayCount=(start:string,end:string)=>(Date.parse(end)-Date.parse(start))/dayMs;
const dateLabel=(date:string)=>date.slice(0,10);
const currencyCode=/^[A-Z]{3}$/;
const payerHash=/^[a-f0-9]{64}$/;
const finiteDecimal=/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;
// Verified inputs use at most 228 characters. Up to 31 days add two whole digits,
// and a terminating division by at most 30 can add up to four fractional digits.
const forecastPartLimit=228+4;
function storedAmount(amount:string) {
  if (amount.length>512 || amount==='-0' || !finiteDecimal.test(amount)) return false;
  const [whole='',fraction='']=(amount.startsWith('-') ? amount.slice(1) : amount).split('.');
  return whole.length<=forecastPartLimit && fraction.length<=forecastPartLimit;
}

export function makeUtcForecastSample(now:Date,source:UtcForecastSource,billingAccountKey:string,currency:string,
  days:readonly BilledDay[]):UtcForecastSampleInput|null {
  const date=dateLabel(now.toISOString());
  const month=utcCalendarMonth(date);
  const periodStart=dateLabel(month.periodStart);
  const periodEnd=dateLabel(month.periodEnd);
  if (dayCount(periodStart,date)<3 || !payerHash.test(billingAccountKey) || !currencyCode.test(currency) ||
    days.some(day=>!storedAmount(day.amount))) return null;
  const projection=forecastCost({periodStart,periodEnd,observedThrough:date,
    days:days.map(day=>({date:day.date,variable:{amount:day.amount,currency:day.currency}})),fixed:{amount:'0',currency}});
  if (!projection.forecast) return null;
  const total=days.reduce((sum,day)=>addDecimal(sum,day.amount),'0');
  const dailyAmount=forecastRatio(total,1,projection.observedDays);
  const monthEndAmount=projection.forecast.amount;
  if (!storedAmount(dailyAmount) || !storedAmount(monthEndAmount)) return null;
  return {date,currency,source,billingAccountKey,observedDays:projection.observedDays,dailyAmount,monthEndAmount};
}

// Each provider supplies its own ledger predicate. It observes the same transaction as the insert.
export function utcForecastWrite(db:D1Database,job:CaptureJob,sample:UtcForecastSampleInput,asOf:string,
  clock?:()=>string,guard?:CaptureGuard) {
  const writeTime="COALESCE(?12,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  const ctes=guard?.ctes ? `WITH ${guard.ctes}` : '';
  return db.prepare(`${ctes} INSERT INTO utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
      captured_at,observed_days,daily_amount,month_end_amount,model_version)
    SELECT c.id,?4,?5,?6,?7,${writeTime},?8,?9,?10,1 FROM connections c
    WHERE c.id=?1 AND c.generation=?2 AND c.provider_id=?3 AND c.status<>'paused'
      AND ?4=substr(?11,1,10) AND ${writeTime}>=?11 AND ${writeTime}<?13
      AND (${guard?.current ?? '0'})
    ON CONFLICT(connection_id,forecast_date,currency) DO NOTHING`)
    .bind(job.connectionId,job.generation,job.providerId,sample.date,sample.currency,sample.source,sample.billingAccountKey,
      sample.observedDays,sample.dailyAmount,sample.monthEndAmount,asOf,clock?.() ?? null,dayAfter(sample.date),...(guard?.args ?? []));
}

function validStoredSample(sample:UtcForecastSample) {
  const time=Date.parse(sample.capturedAt);
  return Number.isFinite(time) && new Date(time).toISOString()===sample.capturedAt && dateLabel(sample.capturedAt)===sample.date &&
    sample.observedDays===Number(sample.date.slice(8))-1 && payerHash.test(sample.billingAccountKey) &&
    storedAmount(sample.dailyAmount) && storedAmount(sample.monthEndAmount);
}

export async function loadUtcForecastSamples(db:D1Database,connectionId:string,now:Date) {
  const asOf=now.toISOString();
  const today=dateLabel(asOf);
  const start=dateLabel(utcCalendarMonth(today).periodStart);
  const checkpoint=shift(start,-horizon);
  // The supported civil currency space is well below 256 codes per reporting date.
  const rowLimit=32*256;
  const columns=`forecast_date AS date,currency,source,billing_account_key AS billingAccountKey,
    captured_at AS capturedAt,observed_days AS observedDays,daily_amount AS dailyAmount,month_end_amount AS monthEndAmount`;
  const daily:UtcForecastSample[]=[];
  const previous:UtcForecastSample[]=[];
  try {
    const {results}=await db.prepare(`SELECT ${columns} FROM utc_forecast_samples
      WHERE connection_id=?1 AND forecast_date=?2 AND captured_at<=?5 AND model_version=1
      UNION ALL
      SELECT ${columns} FROM utc_forecast_samples
      WHERE connection_id=?1 AND forecast_date>=?3 AND forecast_date<?4 AND captured_at<=?5 AND model_version=1
      LIMIT ${rowLimit+1}`)
      .bind(connectionId,checkpoint,start,today,asOf).all<UtcForecastSample>();
    if (results.length<=rowLimit) {
      for (const row of results) {
        if (validStoredSample(row)) (row.date===checkpoint ? previous : daily).push(row);
      }
    }
  } catch {
    console.warn('utc_forecast_samples_unavailable');
  }
  return {daily,previous};
}

function difference(actual:string,predicted:string) {
  const delta=subtractDecimal(actual,predicted);
  return delta.startsWith('-') ? delta.slice(1) : delta;
}

export function scoreUtcDailyForecasts(samples:readonly UtcForecastSample[],source:UtcForecastSource,
  payer:string|null|undefined,currency:string,days:readonly BilledDay[]) {
  const actual=new Map(days.filter(day=>day.currency===currency).map(day=>[day.date,day.amount]));
  let count=0;
  let total='0';
  for (const sample of samples) {
    if (sample.source!==source || sample.billingAccountKey!==payer || sample.currency!==currency) continue;
    const amount=actual.get(sample.date);
    if (amount===undefined) continue;
    total=addDecimal(total,difference(amount,sample.dailyAmount));
    count++;
  }
  return count ? {scoredDays:count,meanAbsoluteError:{amount:forecastRatio(total,1,count),currency}} : null;
}

export function scoreUtcMonthEndForecast(sample:UtcForecastSample,source:UtcForecastSource,payer:string|null|undefined,
  days:readonly BilledDay[]):UtcMonthEndBacktest|null {
  if (sample.source!==source || sample.billingAccountKey!==payer) return null;
  const month=utcCalendarMonth(sample.date);
  const periodStart=dateLabel(month.periodStart);
  const periodEnd=dateLabel(month.periodEnd);
  const {currency}=sample;
  if (dayCount(sample.date,periodEnd)!==horizon) return null;
  const relevant=days.filter(day=>day.currency===currency);
  const count=dayCount(periodStart,periodEnd);
  if (relevant.length!==count || new Set(relevant.map(day=>day.date)).size!==count ||
      relevant.some(day=>day.date<periodStart || day.date>=periodEnd)) return null;
  const asMoney=(amount:string):Money=>({amount,currency});
  const actual=relevant.reduce((total,day)=>addDecimal(total,day.amount),'0');
  return {reportingPeriod:{timeZone:'UTC',periodStart,periodEnd},forecastDate:sample.date,issuedAt:sample.capturedAt,
    remainingDays:horizon,forecast:asMoney(sample.monthEndAmount),actual:asMoney(actual),
    absoluteError:asMoney(difference(actual,sample.monthEndAmount))};
}
