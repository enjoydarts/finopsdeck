import { addDecimal, forecastCost } from '../../../../../packages/pricing/src/index.ts';
import type { Projection, ReportedForecastCoverage } from './forecasts.ts';
import {
  isOpenRouterLedgerAmount, openRouterActivityMetric, openRouterActivitySourceRef,
  openRouterDayJoins, openRouterMatchedAmount
} from './openrouter-activity-evidence.ts';

export type OpenRouterForecastCoverage = ReportedForecastCoverage & {
  missingDates:string[];
  adjustmentDates:string[];
};

interface ActivityDay {
  accountCount:number;
  id:string|null;
  label:string|null;
  date:string|null;
  chargeEnd:string|null;
  observedAt:string|null;
  amount:string|null;
}

export async function loadOpenRouterCostForecast(db:D1Database,now:Date,periodStart:string,periodEnd:string,
  selectedConnectionId?:string|null):Promise<{coverage:OpenRouterForecastCoverage;rows:Projection[]}> {
  const coverage:OpenRouterForecastCoverage = {
    state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[],missingDates:[],adjustmentDates:[]
  };
  if (selectedConnectionId === null) return {coverage,rows:[]};

  const asOf = now.toISOString();
  const through = asOf.slice(0,10);
  const accountFilter = selectedConnectionId === undefined ? '?1 IS NULL' : 'id=?1';
  // Resolve scope and each closed day in one snapshot. All three evidence joins use their primary keys.
  const {results} = await db.prepare(`WITH RECURSIVE accounts AS (
      SELECT id,label FROM connections WHERE provider_id='openrouter' AND ${accountFilter} LIMIT 2
    ), scope AS (SELECT count(*) AS accountCount,min(id) AS id FROM accounts),
    days(date) AS (SELECT ?2 WHERE ?2<?3
      UNION ALL SELECT date(date,'+1 day') FROM days WHERE date(date,'+1 day')<?3 LIMIT 30)
    SELECT s.accountCount,a.id,a.label,d.date,date(d.date,'+1 day') || 'T00:00:00.000Z' AS chargeEnd,
      CASE WHEN length(CAST(r.observed_at AS BLOB))=24 THEN r.observed_at END AS observedAt,
      CASE WHEN length(CAST(m.reported_cost AS BLOB))<=228 THEN ${openRouterMatchedAmount('d.date')} END AS amount
    FROM scope s LEFT JOIN accounts a ON s.accountCount=1 AND a.id=s.id
    LEFT JOIN days d ON s.accountCount=1
    ${openRouterDayJoins('a.id','d.date','?4')}
    ORDER BY d.date`).bind(selectedConnectionId ?? null,periodStart,through,asOf).all<ActivityDay>();
  const scope = results[0]!;
  if (scope.accountCount !== 1 || scope.id === null || scope.label === null) {
    if (scope.accountCount > 1) coverage.state = 'ambiguous_scope';
    return {coverage,rows:[]};
  }
  coverage.connection = {id:scope.id,label:scope.label};
  if (through === periodStart) return {coverage:{...coverage,state:'waiting_for_period'},rows:[]};
  coverage.expectedThrough = through;

  const currency = 'USD';
  const days = [];
  let lastObservedAt = '';
  let observedThrough = '';
  let backtestTimely = true;
  for (const {date,chargeEnd,observedAt,amount} of results) {
    if (date === null || chargeEnd === null) continue;
    if (observedAt === null || observedAt < chargeEnd || observedAt > asOf || amount === null ||
        !isOpenRouterLedgerAmount(amount,observedAt)) {
      coverage.missingDates.push(date);
      continue;
    }
    const credits = addDecimal(amount,'0');
    if (credits.startsWith('-')) coverage.adjustmentDates.push(date);
    // The previous training receipts must already exist before this outcome closes.
    if (days.length >= 3 && lastObservedAt >= chargeEnd) backtestTimely = false;
    days.push({date,variable:{amount:credits,currency}});
    if (observedAt > lastObservedAt) lastObservedAt = observedAt;
    observedThrough = chargeEnd.slice(0,10);
  }
  if (!days.length) return {coverage:{...coverage,state:'unavailable',unavailableCurrencies:[currency]},rows:[]};

  const model = coverage.adjustmentDates.length
    ? {quality:'unavailable' as const,reason:'adjustments_present' as const,observedDays:days.length,
      forecast:null,scenarioRange:null,backtest:null}
    : forecastCost({periodStart,periodEnd,observedThrough:through,days,fixed:{amount:'0',currency}});
  const row:Projection = {...model,backtest:backtestTimely ? model.backtest : null,
    connectionId:scope.id,connectionLabel:scope.label,providerId:'openrouter',metricId:openRouterActivityMetric,
    resourceId:'account',coverage:'account',currency,sourceRef:openRouterActivitySourceRef,
    method:'utc_daily_reported_cost_run_rate',observedThrough,lastObservedAt};
  return {coverage:{...coverage,state:'ready'},rows:[row]};
}
