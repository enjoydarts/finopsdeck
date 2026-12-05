import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';

import { calculateForecastAmounts, forecastCheckpointDays, scoreForecastDays, scoreForecastMonth, shiftForecastDate,
  storedAmount, type ForecastDay, type ForecastSample, type MonthEndForecastBacktest } from './forecast-sample-model.ts';

export type UtcForecastSource='cloudflare_metered'|'github_personal_metered'|'github_organization_metered'|
  'openai_organization_cost'|'oci_cost_analysis'|'anthropic_organization_analytics';

export interface UtcForecastSample extends ForecastSample<UtcForecastSource> {
  trainingObservedAt?:string|null;
  cloudflareSubscriptionScope?:string|null;
}

export type UtcForecastSampleInput=Omit<UtcForecastSample,'capturedAt'>;
export type UtcMonthEndBacktest=MonthEndForecastBacktest<'UTC'>;

type CaptureJob={providerId:'cloudflare'|'github'|'openai'|'oci'|'anthropic';connectionId:string;generation:number};
type CaptureGuard={ctes?:string;current:string;args:readonly (string|number|null)[]};
const dayMs=86_400_000;
const dayAfter=(date:string)=>new Date(Date.parse(date)+dayMs).toISOString();
const dateLabel=(date:string)=>date.slice(0,10);
const currencyCode=/^[A-Z]{3}$/;
const payerHash=/^[a-f0-9]{64}$/;
const maturityBySource:Record<UtcForecastSource,number>={
  cloudflare_metered:0,github_personal_metered:0,github_organization_metered:0,anthropic_organization_analytics:0,
  openai_organization_cost:utcDailyReportedCostSources.openai.maturityDays,
  oci_cost_analysis:utcDailyReportedCostSources.oci.maturityDays
};
export function makeUtcForecastSample(now:Date,source:UtcForecastSource,billingAccountKey:string,currency:string,
  days:readonly ForecastDay[]):UtcForecastSampleInput|null {
  const date=dateLabel(now.toISOString());
  const month=utcCalendarMonth(date);
  const periodStart=dateLabel(month.periodStart);
  const periodEnd=dateLabel(month.periodEnd);
  if (!payerHash.test(billingAccountKey) || !currencyCode.test(currency)) return null;
  const matureThrough=shiftForecastDate(date,-maturityBySource[source]);
  const amounts=calculateForecastAmounts(periodStart,periodEnd,matureThrough,currency,days);
  return amounts ? {date,currency,source,billingAccountKey,...amounts} : null;
}

// Each provider supplies its own ledger predicate. It observes the same transaction as the insert.
export function utcForecastWrite(db:D1Database,job:CaptureJob,sample:UtcForecastSampleInput,asOf:string,
  clock?:()=>string,guard?:CaptureGuard) {
  const writeTime="COALESCE(?12,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  const ctes=guard?.ctes ? `WITH ${guard.ctes}` : '';
  const proofArgs=guard?.args ?? [];
  const trainingAt=`?${14+proofArgs.length}`;
  const subscriptionScope=`?${15+proofArgs.length}`;
  return db.prepare(`${ctes} INSERT INTO utc_forecast_samples(connection_id,forecast_date,currency,source,billing_account_key,
      captured_at,observed_days,daily_amount,month_end_amount,model_version,training_observed_at,cloudflare_subscription_scope)
    SELECT c.id,?4,?5,?6,?7,${writeTime},?8,?9,?10,1,${trainingAt},${subscriptionScope} FROM connections c
    WHERE c.id=?1 AND c.generation=?2 AND c.provider_id=?3 AND c.status<>'paused'
      AND ?4=substr(?11,1,10) AND ${writeTime}>=?11 AND ${writeTime}<?13
      AND (?6 NOT IN ('openai_organization_cost','anthropic_organization_analytics') OR
        (${trainingAt} IS NOT NULL AND substr(${trainingAt},1,10)=?4 AND ${trainingAt}<=?11))
      AND (?6<>'cloudflare_metered' OR ${subscriptionScope} IS NOT NULL)
      AND (${guard?.current ?? '0'})
    ON CONFLICT(connection_id,forecast_date,currency) DO NOTHING`)
    .bind(job.connectionId,job.generation,job.providerId,sample.date,sample.currency,sample.source,sample.billingAccountKey,
      sample.observedDays,sample.dailyAmount,sample.monthEndAmount,asOf,clock?.() ?? null,dayAfter(sample.date),
      ...proofArgs,sample.trainingObservedAt ?? null,sample.cloudflareSubscriptionScope ?? null);
}

function canonicalInstant(value:string) {
  const time=Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString()===value;
}

function validStoredSample(sample:UtcForecastSample) {
  const requiresTrainingReceipt=sample.source==='openai_organization_cost' || sample.source==='anthropic_organization_analytics';
  return canonicalInstant(sample.capturedAt) && dateLabel(sample.capturedAt)===sample.date &&
    sample.observedDays===Number(sample.date.slice(8))-1-maturityBySource[sample.source] && payerHash.test(sample.billingAccountKey) &&
    (!requiresTrainingReceipt || Boolean(sample.trainingObservedAt && canonicalInstant(sample.trainingObservedAt) &&
      dateLabel(sample.trainingObservedAt)===sample.date && sample.trainingObservedAt<=sample.capturedAt)) &&
    storedAmount(sample.dailyAmount) && storedAmount(sample.monthEndAmount);
}

export async function loadUtcForecastSamples(db:D1Database,connectionId:string,now:Date) {
  const asOf=now.toISOString();
  const today=dateLabel(asOf);
  const start=dateLabel(utcCalendarMonth(today).periodStart);
  const checkpoint=shiftForecastDate(start,-forecastCheckpointDays);
  // The supported civil currency space is well below 256 codes per reporting date.
  const rowLimit=32*256;
  const columns=`forecast_date AS date,currency,source,billing_account_key AS billingAccountKey,
    captured_at AS capturedAt,observed_days AS observedDays,daily_amount AS dailyAmount,month_end_amount AS monthEndAmount,
    training_observed_at AS trainingObservedAt,cloudflare_subscription_scope AS cloudflareSubscriptionScope`;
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

export function scoreUtcDailyForecasts(samples:readonly UtcForecastSample[],source:UtcForecastSource,
  payer:string|null|undefined,currency:string,days:readonly ForecastDay[]) {
  return scoreForecastDays(samples,source,payer,currency,days);
}

export function scoreUtcMonthEndForecast(sample:UtcForecastSample,source:UtcForecastSource,payer:string|null|undefined,
  days:readonly ForecastDay[]):UtcMonthEndBacktest|null {
  return scoreForecastMonth(sample,source,payer,'UTC',days);
}
