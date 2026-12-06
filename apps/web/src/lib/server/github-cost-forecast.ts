import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import type { Projection, UtcReportedForecastCoverage } from './forecasts.ts';
import { loadGitHubOverviewCostEvidence } from './github-cost-comparison.ts';
import { githubForecastSource } from './github-forecast-samples.ts';
import { loadUtcForecastSamples, scoreUtcDailyForecasts, scoreUtcMonthEndForecast } from './utc-forecast-samples.ts';
import { githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { withScopedUsageBreakdown, type ScopedUsageProjection } from './scoped-usage-projection.ts';

async function readGitHubCostForecast(db:D1Database, now:Date, periodStart:string, periodEnd:string,
  connectionId?:string|null, scoped=false):Promise<{coverage:UtcReportedForecastCoverage;rows:Projection[];days?:readonly {amount:string}[]}> {
  const coverage:UtcReportedForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]
  };
  if (connectionId === null) return {coverage,rows:[]};

  const asOf = now.toISOString();
  const end = asOf.slice(0,10);
  const evidence = await loadGitHubOverviewCostEvidence(db,{start:periodStart,end,observedThrough:asOf,connectionId,includeForecastIdentity:true});
  coverage.connection = evidence.connection;
  coverage.expectedThrough = evidence.connection && end > periodStart ? end : null;
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state},rows:[]};
  const identity=evidence.forecastIdentity!;
  const source=githubForecastSource(identity.kind);
  const saved=await loadUtcForecastSamples(db,evidence.connection.id,now);
  // On the first UTC date, the closed prior month supplies the payer proof.
  // After that, the scoped card needs an accepted current-month receipt for the same payer.
  const hasCurrentPayer=Boolean(identity.payer && evidence.rows.length);
  const previous=!scoped || end===periodStart || hasCurrentPayer
    ? saved.previous.find(sample=>sample.source===source && sample.currency==='USD' &&
      (!identity.payer || sample.billingAccountKey===identity.payer))
    : undefined;
  if (previous) {
    const prior=await loadGitHubOverviewCostEvidence(db,{start:previous.date.slice(0,7)+'-01',end:periodStart,
      observedThrough:asOf,connectionId:evidence.connection.id,includeForecastIdentity:true}).catch(()=>{
        console.warn('github_prior_forecast_evidence_unavailable');
        return null;
      });
    if (prior?.state==='ready' && prior.forecastIdentity?.kind===identity.kind && prior.forecastIdentity.payer) {
      const score=scoreUtcMonthEndForecast(previous,source,prior.forecastIdentity.payer,prior.rows);
      if (score) coverage.lastMonthBacktests=[score];
    }
  }
  if (coverage.expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};

  const samples = evidence.rows;
  const last = samples.at(-1);
  if (!last || scoped && !identity.payer) {
    return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:['USD']},rows:[]};
  }
  const currency = last.currency;
  const days = samples.map(({date,amount})=>({date,variable:{amount,currency}}));
  const model = forecastCost({periodStart,periodEnd,observedThrough:end,days,fixed:{amount:'0',currency}});
  const backtest=identity.payer ? scoreUtcDailyForecasts(saved.daily,source,identity.payer,currency,samples) : null;
  const lastObservedAt=samples.reduce((at,row)=>row.observedAt>at ? row.observedAt : at,'');
  const row:Projection = {...model,backtest,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
    providerId:'github',metricId:githubPersonalMeteredMetric,resourceId:'account',coverage:'account',currency,
    sourceRef:identity.kind==='personal' ? githubPersonalSummaryUrl : githubOrganizationSummaryUrl,
    method:'utc_daily_reported_cost_run_rate',observedThrough:last.chargeEnd.slice(0,10),lastObservedAt};
  return {coverage:{...coverage,state:'ready'},rows:[row],days:samples};
}

export async function loadGitHubCostForecast(db:D1Database, now:Date, periodStart:string, periodEnd:string,
  connectionId?:string|null):Promise<{coverage:UtcReportedForecastCoverage;rows:Projection[]}> {
  const {coverage,rows}=await readGitHubCostForecast(db,now,periodStart,periodEnd,connectionId);
  return {coverage,rows};
}

export async function loadScopedGitHubCostForecast(db:D1Database, now:Date, periodStart:string, periodEnd:string,
  connectionId:string):Promise<{coverage:UtcReportedForecastCoverage;rows:ScopedUsageProjection[]}> {
  const {coverage,rows,days}=await readGitHubCostForecast(db,now,periodStart,periodEnd,connectionId,true);
  const modelObservedThrough=coverage.expectedThrough;
  // Verified aggregate net usage amounts can be signed. The same series feeds the cost model and subtotal.
  return {coverage,rows:days && modelObservedThrough
    ? rows.map(row=>withScopedUsageBreakdown(row,modelObservedThrough,days,{allowSignedAmounts:true})) : []};
}
