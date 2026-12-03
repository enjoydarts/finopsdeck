import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';

export interface MoonshotForecastCoverage extends ReportedForecastCoverage {
  reportingPeriod: {timeZone:'Asia/Shanghai';periodStart:string;periodEnd:string};
}

function shanghaiDate(epoch:number) {
  return new Date(epoch + 8 * 3_600_000).toISOString().slice(0,10);
}

export async function loadMoonshotCostForecast(db:D1Database, now:Date, connectionId?:string|null):
  Promise<{coverage:MoonshotForecastCoverage;rows:Projection[]}> {
  const month = utcCalendarMonth(shanghaiDate(now.getTime()));
  const reportingPeriod:MoonshotForecastCoverage['reportingPeriod'] = {
    timeZone:'Asia/Shanghai',periodStart:month.periodStart.slice(0,10),periodEnd:month.periodEnd.slice(0,10)
  };
  const coverage:MoonshotForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],reportingPeriod
  };
  if (connectionId === null) return {coverage,rows:[]};

  const {periodStart,periodEnd} = reportingPeriod;
  const asOf = now.toISOString();
  const latestReady = moonshotDailyPeriod(asOf);
  const readyThrough = shanghaiDate(Date.parse(latestReady.periodEnd));
  const end = readyThrough > periodStart ? readyThrough : periodStart;
  const evidence = await loadMoonshotCostEvidence(db,{start:periodStart,end,observedThrough:asOf,connectionId});
  coverage.connection = evidence.connection;
  coverage.expectedThrough = evidence.connection && end > periodStart ? end : null;
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state},rows:[]};
  if (coverage.expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};

  // The evidence query resolves one organization and currency, in native billing date order.
  const samples = evidence.rows;
  const last = samples.at(-1);
  if (!last) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:evidence.currencies},rows:[]};
  const currency = last.currency;
  const days = samples.map(({date,amount})=>({date,variable:{amount,currency}}));
  const model = forecastCost({periodStart,periodEnd,observedThrough:end,days,fixed:{amount:'0',currency}});
  let backtest = model.backtest;
  let lastObservedAt = '';
  for (const [index,sample] of samples.entries()) {
    // A late re-read of a training day removes the as-of proof for that prediction.
    if (index >= 3 && lastObservedAt >= sample.chargeEnd) backtest = null;
    if (sample.observedAt > lastObservedAt) lastObservedAt = sample.observedAt;
  }
  const row:Projection = {...model,backtest,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
    providerId:'moonshot',resourceId:'account',coverage:'account',metricId:moonshotDailyCharge,currency,
    sourceRef:currency === 'CNY' ? 'https://platform.kimi.com/docs/admin-api/billing-daily-bills'
      : 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills',
    method:'shanghai_daily_reported_cost_run_rate',reportingPeriod,observedThrough:shanghaiDate(Date.parse(last.chargeEnd)),lastObservedAt};
  return {coverage:{...coverage,state:'ready'},rows:[row]};
}
