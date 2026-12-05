import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { cloudflareBillingSourceRef } from './cloudflare-cost-evidence.ts';
import { cloudflareDailyBillingDate } from './cloudflare-daily-billing.ts';
import { cloudflareForecastOutcomes, loadCloudflareForecastEvidence } from './cloudflare-forecast-samples.ts';
import { loadUtcForecastSamples, scoreUtcDailyForecasts, scoreUtcMonthEndForecast } from './utc-forecast-samples.ts';
import type { Projection, UtcReportedForecastCoverage } from './forecasts.ts';

export interface CloudflareForecastCoverage extends UtcReportedForecastCoverage {
  misalignedCurrencies: string[];
  subscriptionScopeUnavailableCurrencies?: string[];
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
  const evidence = await loadCloudflareForecastEvidence(db,periodStart,today,observedThrough,connectionId);
  // An already captured report establishes the day's coverage even if it is empty or partial.
  const end = evidence.latestDate && evidence.latestDate >= due ? today : due;
  const expectedThrough = evidence.connection && end > periodStart ? end : null;
  const coverage:CloudflareForecastCoverage = {...empty,connection:evidence.connection,expectedThrough};
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state}, rows:[]};
  const saved = await loadUtcForecastSamples(db,evidence.connection.id,now);
  const previous = saved.previous.filter(sample=>sample.source==='cloudflare_metered' && sample.cloudflareSubscriptionScope &&
    (!evidence.billingAccountKey || sample.billingAccountKey===evidence.billingAccountKey));
  if (previous.length) {
    const start = previous[0]!.date.slice(0,7)+'-01';
    const prior = await loadCloudflareForecastEvidence(db,start,periodStart,observedThrough,evidence.connection.id)
      .catch(()=>{console.warn('Cloudflare prior-month forecast evidence unavailable');return null;});
    if (prior?.state==='ready' && prior.billingAccountKey) {
      const outcomes = cloudflareForecastOutcomes(prior,start);
      const scopes = new Map(outcomes.map(row=>[row.currency,row.subscriptionScope]));
      const scores = previous.filter(sample=>!prior.misalignedCurrencies.includes(sample.currency) &&
        scopes.get(sample.currency)===sample.cloudflareSubscriptionScope).flatMap(sample=>
        scoreUtcMonthEndForecast(sample,'cloudflare_metered',prior.billingAccountKey,outcomes) ?? [])
        .sort((a,b)=>a.forecast.currency.localeCompare(b.forecast.currency));
      if (scores.length) coverage.lastMonthBacktests = scores;
    }
  }
  if (expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};
  // Match the billing cycle to the UTC month being estimated. The provider exposes the
  // anchor but no end timestamp for a given charge, including when subscriptions differ.
  const outcomes = cloudflareForecastOutcomes(evidence,periodStart);
  const grouped = Map.groupBy(outcomes,row=>row.currency);
  const rows = [...grouped].sort(([a],[b])=>a.localeCompare(b)).flatMap(([currency, currencyOutcomes]):Projection[] => {
    const scope = currencyOutcomes[0]!.subscriptionScope;
    const backtest = scoreUtcDailyForecasts(saved.daily.filter(sample=>sample.cloudflareSubscriptionScope===scope),
      'cloudflare_metered',evidence.billingAccountKey,currency,currencyOutcomes);
    const samples = evidence.misalignedCurrencies.includes(currency)
      ? [] : currencyOutcomes.filter(row=>row.receiptState==='comparable');
    if (!samples.length && !backtest) return [];
    const days = samples.map(({date,amount})=>({date,variable:{amount,currency}}));
    const model = forecastCost({periodStart,periodEnd,observedThrough:expectedThrough,days,fixed:{amount:'0',currency}});
    const observed = samples.length ? samples : currencyOutcomes;
    const lastObservedAt = observed.reduce((latest,row)=>row.observedAt > latest ? row.observedAt : latest,observed[0]!.observedAt);
    return [{...model,backtest, connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
      providerId:'cloudflare',metricId:'cloudflare.daily_billed_usage_cost',currency,sourceRef:cloudflareBillingSourceRef,
      resourceId:'account',coverage:'account',method:'utc_daily_metered_cost_run_rate',
      observedThrough:observed.at(-1)!.chargeEnd.slice(0,10),lastObservedAt}];
  });
  const projectionCurrencies = new Set(rows.filter(row=>row.observedDays>0).map(row=>row.currency));
  return {coverage:{...coverage,state:rows.length ? 'ready' : 'unavailable',
    misalignedCurrencies:evidence.misalignedCurrencies,
    ...(evidence.subscriptionScopeUnavailableCurrencies.length > 0 && {
      subscriptionScopeUnavailableCurrencies:evidence.subscriptionScopeUnavailableCurrencies
    }),
    unavailableCurrencies:evidence.currencies.filter(currency=>!projectionCurrencies.has(currency))},rows};
}
