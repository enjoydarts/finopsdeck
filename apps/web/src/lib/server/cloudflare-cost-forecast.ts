import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { cloudflareBillingSourceRef, loadCloudflareCostEvidence } from './cloudflare-cost-evidence.ts';
import { cloudflareDailyBillingDate } from './cloudflare-daily-billing.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';

export interface CloudflareForecastCoverage extends ReportedForecastCoverage {
  misalignedCurrencies: string[];
}

export async function loadCloudflareCostForecast(db: D1Database, now: Date, periodStart: string, periodEnd: string,
  connectionId?: string|null): Promise<{coverage:CloudflareForecastCoverage;rows:Projection[]}> {
  const empty:CloudflareForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],misalignedCurrencies:[]
  };
  if (connectionId === null) return {coverage:empty, rows:[]};

  // Wait until the ordinary automatic collection window opens before requiring the previous UTC day.
  // The cutoff is a local expectation for the series. It is not a provider finality watermark.
  const observedThrough = now.toISOString();
  const today = observedThrough.slice(0,10);
  const due = cloudflareDailyBillingDate(now.getTime()) === null
    ? new Date(Date.parse(today) - 86_400_000).toISOString().slice(0,10)
    : today;
  const anchor = `${periodStart}T00:00:00.000Z`;
  const evidence = await loadCloudflareCostEvidence(db,{
    start:periodStart,end:today,observedThrough,connectionId,rejectConflictingPeers:true,expectedBillingAnchor:anchor
  });
  // An already captured report establishes the day's coverage even if it is empty or partial.
  const end = evidence.latestDate && evidence.latestDate >= due ? today : due;
  const expectedThrough = evidence.connection && end > periodStart ? end : null;
  const coverage = {...empty,connection:evidence.connection,expectedThrough};
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state}, rows:[]};
  if (expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};
  // Match the billing cycle to the UTC month being estimated. The provider exposes the
  // anchor but no end timestamp for a given charge, including when subscriptions differ.
  const conflictingAnchors = new Set(evidence.misalignedCurrencies);
  const comparable = evidence.rows.filter(row=>row.receiptState === 'comparable' && row.billingPeriodStart === anchor &&
    !conflictingAnchors.has(row.currency) && row.amount.length <= 228);
  const grouped = Map.groupBy(comparable,row=>row.currency);
  const rows = [...grouped].sort(([a],[b])=>a.localeCompare(b)).map(([currency, samples]):Projection => {
    const days = samples.map(({date,amount})=>({date,variable:{amount,currency}}));
    const model = forecastCost({periodStart,periodEnd,observedThrough:expectedThrough,days,fixed:{amount:'0',currency}});
    // Score the existing backtest only if the earlier receipts were available before the
    // tested day's bill closed. A backfill or late correction can remove that evidence.
    const backtest = model.backtest && samples.every((sample,index) => index < 3 ||
      samples.slice(0,index).every(previous=>previous.observedAt < sample.chargeEnd)) ? model.backtest : null;
    const lastObservedAt = samples.reduce((latest,row)=>row.observedAt > latest ? row.observedAt : latest,samples[0]!.observedAt);
    return {...model,backtest, connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
      providerId:'cloudflare',metricId:'cloudflare.daily_billed_usage_cost',currency,sourceRef:cloudflareBillingSourceRef,
      resourceId:'account',coverage:'account',method:'utc_daily_metered_cost_run_rate',
      observedThrough:samples.at(-1)!.chargeEnd.slice(0,10),lastObservedAt};
  });
  return {coverage:{...coverage,state:rows.length ? 'ready' : 'unavailable',
    misalignedCurrencies:evidence.misalignedCurrencies,unavailableCurrencies:evidence.currencies.filter(currency=>!grouped.has(currency))},rows};
}
