import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { githubOrganizationSummaryUrl, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import { loadGitHubOverviewCostEvidence } from './github-cost-comparison.ts';
import { githubPersonalMeteredMetric } from './github-cost-coverage.ts';

export async function loadGitHubCostForecast(db:D1Database, now:Date, periodStart:string, periodEnd:string,
  connectionId?:string|null):Promise<{coverage:ReportedForecastCoverage;rows:Projection[]}> {
  const coverage:ReportedForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]
  };
  if (connectionId === null) return {coverage,rows:[]};

  const asOf = now.toISOString();
  const end = asOf.slice(0,10);
  const evidence = await loadGitHubOverviewCostEvidence(db,{start:periodStart,end,observedThrough:asOf,connectionId});
  coverage.connection = evidence.connection;
  coverage.expectedThrough = evidence.connection && end > periodStart ? end : null;
  if (evidence.state !== 'ready') return {coverage:{...coverage,state:evidence.state},rows:[]};
  if (coverage.expectedThrough === null) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};

  const samples = evidence.rows;
  const last = samples.at(-1);
  if (!last) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:['USD']},rows:[]};
  const currency = last.currency;
  const days = samples.map(({date,amount})=>({date,variable:{amount,currency}}));
  const model = forecastCost({periodStart,periodEnd,observedThrough:end,days,fixed:{amount:'0',currency}});
  let backtest = model.backtest;
  let lastObservedAt = '';
  for (const [index,sample] of samples.entries()) {
    // For each scored outcome, all retained training receipts must predate its close.
    if (index >= 3 && lastObservedAt >= sample.chargeEnd) backtest = null;
    if (sample.observedAt > lastObservedAt) lastObservedAt = sample.observedAt;
  }
  // The evidence reader validates the source key against the personal or organization endpoint.
  const [,resource]:[string,string] = JSON.parse(last.sourceRecordKey);
  const row:Projection = {...model,backtest,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
    providerId:'github',metricId:githubPersonalMeteredMetric,resourceId:'account',coverage:'account',currency,
    sourceRef:resource.startsWith('user/') ? githubPersonalSummaryUrl : githubOrganizationSummaryUrl,
    method:'utc_daily_reported_cost_run_rate',observedThrough:last.chargeEnd.slice(0,10),lastObservedAt};
  return {coverage:{...coverage,state:'ready'},rows:[row]};
}
