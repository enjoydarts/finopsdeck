import { addDecimal, forecastCost } from '../../../../../packages/pricing/src/index.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import {
  loadIssuedForecastSamples, scoreIssuedDailyForecasts, scoreIssuedMonthEndForecast, type IssuedMonthEndBacktest
} from './issued-forecast-samples.ts';
import {
  openRouterActivityMetric, openRouterActivitySourceRef
} from './openrouter-activity-evidence.ts';
import { loadOpenRouterForecastEvidence, openRouterForecastScopeKey } from './openrouter-forecast-samples.ts';
import { withScopedUsageBreakdown, type ScopedUsageProjection } from './scoped-usage-projection.ts';

export type OpenRouterForecastCoverage = ReportedForecastCoverage & {
  missingDates:string[];
  adjustmentDates:string[];
  lastMonthBacktests?:IssuedMonthEndBacktest[];
};

type ActivityDay = Awaited<ReturnType<typeof loadOpenRouterForecastEvidence>>['days'][number];

function comparableOutcomes(days:readonly ActivityDay[]) {
  return days.flatMap(({date,amount,currency})=>amount !== null && !amount.startsWith('-') ? [{date,amount,currency}] : []);
}

async function loadOpenRouterAccuracy(db:D1Database,connection:{id:string;generation:number},now:Date,periodStart:string,
  days:readonly ActivityDay[]) {
  const saved = await loadIssuedForecastSamples(db,connection.id,'openrouter',now);
  if (!saved.daily.length && !saved.previous.length) return {backtest:null,monthEnd:null};

  const payer = await openRouterForecastScopeKey(connection.id,connection.generation);
  const backtest = scoreIssuedDailyForecasts(saved.daily,'openrouter',payer,'USD',comparableOutcomes(days));
  const previous = saved.previous.find(sample=>sample.currency==='USD' && sample.billingAccountKey===payer);
  if (!previous) return {backtest,monthEnd:null};
  const start = previous.date.slice(0,7)+'-01';
  const prior = await loadOpenRouterForecastEvidence(db,start,periodStart,now.toISOString(),connection.id)
    .catch(()=>{console.warn('OpenRouter prior-month forecast evidence unavailable');return null;});
  const monthEnd = prior?.connection?.generation===connection.generation
    ? scoreIssuedMonthEndForecast(previous,'openrouter',payer,comparableOutcomes(prior.days)) : null;
  return {backtest,monthEnd};
}

async function readOpenRouterCostForecast(db:D1Database,now:Date,periodStart:string,periodEnd:string,
  selectedConnectionId?:string|null,scoped=false) {
  const coverage:OpenRouterForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],missingDates:[],adjustmentDates:[]
  };
  if (selectedConnectionId === null) return {coverage};

  const asOf = now.toISOString();
  const through = asOf.slice(0,10);
  // OpenRouter keys are immutable within a connection. Replacing a key creates a new ID.
  // Pause advances the collector lease generation while retaining the same key and its receipts.
  const evidence = await loadOpenRouterForecastEvidence(db,periodStart,through,asOf,selectedConnectionId);
  const scope = evidence.connection;
  if (!scope) {
    if (evidence.accountCount > 1) coverage.state = 'ambiguous_scope';
    return {coverage};
  }
  coverage.connection = {id:scope.id,label:scope.label};
  const accuracy = await loadOpenRouterAccuracy(db,scope,now,periodStart,evidence.days);
  if (accuracy.monthEnd) coverage.lastMonthBacktests = [accuracy.monthEnd];
  if (through === periodStart) {
    coverage.state = 'waiting_for_period';
    return {coverage};
  }
  coverage.expectedThrough = through;

  const currency = 'USD';
  const days = [];
  let lastObservedAt = '';
  let observedThrough = '';
  for (const {date,chargeEnd,observedAt,amount} of evidence.days) {
    if (observedAt === null || amount === null) {
      coverage.missingDates.push(date);
      continue;
    }
    const credits = addDecimal(amount,'0');
    if (credits.startsWith('-')) coverage.adjustmentDates.push(date);
    days.push({date,variable:{amount:credits,currency}});
    if (observedAt > lastObservedAt) lastObservedAt = observedAt;
    observedThrough = chargeEnd.slice(0,10);
  }
  if (!days.length) {
    coverage.state = 'unavailable';
    coverage.unavailableCurrencies = [currency];
    return {coverage};
  }

  const model = coverage.adjustmentDates.length
    ? {quality:'unavailable' as const,reason:'adjustments_present' as const,observedDays:days.length,
      forecast:null,scenarioRange:null,backtest:null}
    : forecastCost({periodStart,periodEnd,observedThrough:through,days,fixed:{amount:'0',currency}});
  const row:Projection = {...model,backtest:scoped && (coverage.missingDates.length || coverage.adjustmentDates.length)
    ? null : accuracy.backtest,
    connectionId:scope.id,connectionLabel:scope.label,providerId:'openrouter',metricId:openRouterActivityMetric,
    resourceId:'account',coverage:'account',currency,sourceRef:openRouterActivitySourceRef,
    method:'utc_daily_reported_cost_run_rate',observedThrough,lastObservedAt};
  coverage.state = 'ready';
  return {coverage,row,days,through};
}

export async function loadOpenRouterCostForecast(db:D1Database,now:Date,periodStart:string,periodEnd:string,
  selectedConnectionId?:string|null):Promise<{coverage:OpenRouterForecastCoverage;rows:Projection[]}> {
  const {coverage,row} = await readOpenRouterCostForecast(db,now,periodStart,periodEnd,selectedConnectionId);
  return {coverage,rows:row ? [row] : []};
}

export async function loadScopedOpenRouterCostForecast(db:D1Database,now:Date,periodStart:string,periodEnd:string,
  connectionId:string):Promise<{coverage:OpenRouterForecastCoverage;rows:ScopedUsageProjection[]}> {
  const {coverage,row,days,through} = await readOpenRouterCostForecast(db,now,periodStart,periodEnd,connectionId,true);
  return {coverage,rows:row ? [withScopedUsageBreakdown(row,through,days.map(day=>day.variable))] : []};
}
