import { previousPacificDay, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import { vercelBilledMetric, vercelChargeDocs } from './vercel-billing-coverage.ts';
import { loadVercelCostEvidence } from './vercel-cost-evidence.ts';

export interface VercelForecastCoverage extends ReportedForecastCoverage {
  reportingPeriod: {timeZone:'America/Los_Angeles';periodStart:string;periodEnd:string};
  missingDates:string[];
  adjustmentDates:string[];
}

export async function loadVercelCostForecast(db:D1Database, now:Date, connectionId?:string|null):
  Promise<{coverage:VercelForecastCoverage;rows:Projection[]}> {
  const asOf = now.toISOString();
  // Pacific midnight falls on the same UTC date as the local date it starts.
  const today = previousPacificDay(asOf).periodEnd.slice(0,10);
  const month = utcCalendarMonth(today);
  const periodStart = month.periodStart.slice(0,10);
  const periodEnd = month.periodEnd.slice(0,10);
  const reportingPeriod = {timeZone:'America/Los_Angeles' as const,periodStart,periodEnd};
  const coverage:VercelForecastCoverage = {state:'no_connection',connection:null,expectedThrough:null,
    unavailableCurrencies:[],missingDates:[],adjustmentDates:[],reportingPeriod};
  if (connectionId === null) return {coverage,rows:[]};

  const evidence = await loadVercelCostEvidence(db,{start:periodStart,end:today},asOf,connectionId)
    .catch(()=>{
      console.warn('Vercel month-end forecast evidence unavailable');
      return null;
    });
  if (!evidence) return {coverage:{...coverage,state:'unavailable'},rows:[]};
  coverage.connection = evidence.connection;
  coverage.expectedThrough = evidence.connection && today > periodStart ? today : null;
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state},rows:[]};
  if (coverage.expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};

  const samples = new Map(evidence.rows.map(row=>[row.date,row]));
  const currency = 'USD';
  const days = [];
  let lastObservedAt = '';
  let observedThrough = '';
  // Iterate civil date labels. The evidence reader checks each pair of actual Pacific midnights.
  for (let time=Date.parse(periodStart);time<Date.parse(today);time+=86_400_000) {
    const date = new Date(time).toISOString().slice(0,10);
    const sample = samples.get(date);
    if (!sample) {
      coverage.missingDates.push(date);
      continue;
    }
    if (sample.amount.startsWith('-')) coverage.adjustmentDates.push(date);
    days.push({date,variable:{amount:sample.amount,currency}});
    if (sample.observedAt > lastObservedAt) lastObservedAt = sample.observedAt;
    observedThrough = sample.chargeEnd.slice(0,10);
  }
  if (!days.length) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:[currency]},rows:[]};
  const model = coverage.adjustmentDates.length
    ? {quality:'unavailable' as const,reason:'adjustments_present' as const,observedDays:days.length,
      forecast:null,scenarioRange:null}
    : forecastCost({periodStart,periodEnd,observedThrough:today,days,fixed:{amount:'0',currency}});
  // The current receipts establish the present run rate. They do not retain the
  // full peer revision history needed to verify each historical training cutoff.
  const row:Projection = {...model,backtest:null,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
    providerId:'vercel',metricId:vercelBilledMetric,sourceRef:vercelChargeDocs,currency,coverage:'account',
    resourceId:'account',method:'pacific_daily_billed_cost_run_rate',reportingPeriod,observedThrough,lastObservedAt};
  return {coverage:{...coverage,state:'ready'},rows:[row]};
}
