import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { loadIssuedForecastSamples, scoreIssuedDailyForecasts, scoreIssuedMonthEndForecast,
  type IssuedMonthEndBacktest } from './issued-forecast-samples.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';
import { withScopedUsageBreakdown, type ScopedUsageProjection } from './scoped-usage-projection.ts';

export interface MoonshotForecastCoverage extends ReportedForecastCoverage {
  lastMonthBacktests?:IssuedMonthEndBacktest[];
  reportingPeriod: {timeZone:'Asia/Shanghai';periodStart:string;periodEnd:string};
}

function shanghaiDate(epoch:number) {
  return new Date(epoch + 8 * 3_600_000).toISOString().slice(0,10);
}

async function readMoonshotCostForecast(db:D1Database, now:Date, connectionId?:string|null, scoped=false):
Promise<{coverage:MoonshotForecastCoverage;projection?:{row:Projection;samples:DailyCostReading[];end:string}}> {
  const month = utcCalendarMonth(shanghaiDate(now.getTime()));
  const reportingPeriod:MoonshotForecastCoverage['reportingPeriod'] = {
    timeZone:'Asia/Shanghai',periodStart:month.periodStart.slice(0,10),periodEnd:month.periodEnd.slice(0,10)
  };
  const coverage:MoonshotForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],reportingPeriod
  };
  if (connectionId === null) return {coverage};

  const {periodStart,periodEnd} = reportingPeriod;
  const asOf = now.toISOString();
  const latestReady = moonshotDailyPeriod(asOf);
  const readyThrough = shanghaiDate(Date.parse(latestReady.periodEnd));
  const end = readyThrough > periodStart ? readyThrough : periodStart;
  const forecastIdentity=scoped ? 'scoped' : true;
  const evidence = await loadMoonshotCostEvidence(db,{forecastIdentity,start:periodStart,end,observedThrough:asOf,connectionId});
  coverage.connection = evidence.connection;
  coverage.expectedThrough = evidence.connection && end > periodStart ? end : null;
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state}};
  if (scoped && (!evidence.billingAccountKey || !evidence.billingCurrency)) {
    return {coverage:{...coverage,state:coverage.expectedThrough===null ? 'waiting_for_period' : 'unavailable'}};
  }
  const issued = await loadIssuedForecastSamples(db,evidence.connection.id,'moonshot',now);
  if (issued.previous.length && readyThrough>=periodStart && evidence.billingAccountKey!==null) {
    const previousMonth=utcCalendarMonth(issued.previous[0]!.date);
    const prior=await loadMoonshotCostEvidence(db,{forecastIdentity,start:previousMonth.periodStart.slice(0,10),end:periodStart,
      observedThrough:asOf,connectionId:evidence.connection.id})
      .catch(()=>{console.warn('moonshot_forecast_prior_evidence_unavailable');return null;});
    if (prior?.state==='ready' && (!evidence.billingAccountKey || prior.billingAccountKey===evidence.billingAccountKey) &&
      (!scoped || prior.billingCurrency===evidence.billingCurrency)) {
      const scores=issued.previous.flatMap(sample=>{
        if (evidence.currencies.length && !evidence.currencies.includes(sample.currency)) return [];
        const score=scoreIssuedMonthEndForecast(sample,'moonshot',prior.billingAccountKey,prior.rows);
        return score ? [score] : [];
      });
      if (scores.length) coverage.lastMonthBacktests=scores;
    }
  }
  if (coverage.expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'}};

  // The evidence query resolves one organization and currency, in native billing date order.
  const samples = evidence.rows;
  const last = samples.at(-1);
  if (!last) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:evidence.currencies}};
  const currency = last.currency;
  const days = samples.map(({date,amount})=>({date,variable:{amount,currency}}));
  const model = forecastCost({periodStart,periodEnd,observedThrough:end,days,fixed:{amount:'0',currency}});
  const backtest=scoreIssuedDailyForecasts(issued.daily,'moonshot',evidence.billingAccountKey,currency,samples);
  const lastObservedAt=samples.reduce((latest,row)=>row.observedAt>latest ? row.observedAt : latest,'');
  const row:Projection = {...model,backtest,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
    providerId:'moonshot',resourceId:'account',coverage:'account',metricId:moonshotDailyCharge,currency,
    sourceRef:currency === 'CNY' ? 'https://platform.kimi.com/docs/admin-api/billing-daily-bills'
      : 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills',
    method:'shanghai_daily_reported_cost_run_rate',reportingPeriod,observedThrough:shanghaiDate(Date.parse(last.chargeEnd)),lastObservedAt};
  return {coverage:{...coverage,state:'ready'},projection:{row,samples,end}};
}

export async function loadMoonshotCostForecast(db:D1Database, now:Date, connectionId?:string|null):
Promise<{coverage:MoonshotForecastCoverage;rows:Projection[]}> {
  const {coverage,projection}=await readMoonshotCostForecast(db,now,connectionId);
  return {coverage,rows:projection ? [projection.row] : []};
}

export async function loadScopedMoonshotCostForecast(db:D1Database, now:Date, connectionId:string):
Promise<{coverage:MoonshotForecastCoverage;rows:ScopedUsageProjection[];reportingPeriod:MoonshotForecastCoverage['reportingPeriod']}> {
  const {coverage,projection}=await readMoonshotCostForecast(db,now,connectionId,true);
  const rows=projection ? [withScopedUsageBreakdown(projection.row,projection.end,projection.samples)] : [];
  return {coverage,rows,reportingPeriod:coverage.reportingPeriod};
}
