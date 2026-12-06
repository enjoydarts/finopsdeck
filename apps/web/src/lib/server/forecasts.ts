import { forecastCost, type Forecast, type ForecastInput } from '../../../../../packages/pricing/src/index.ts';
import { utcDailyReportedCostSources, utcDailyVariableCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { loadDailyCostEvidence, type DailyCostReading } from './daily-cost-evidence.ts';
import { loadAimlapiCostForecast, loadScopedAimlapiCostForecast, type AimlapiForecastCoverage } from './aimlapi-cost-forecast.ts';
import { loadCloudflareCostForecast, loadScopedCloudflareCostForecast } from './cloudflare-cost-forecast.ts';
import { loadCloudflareNativeCycleForecast } from './cloudflare-native-cycle-forecast.ts';
import { loadGitHubCostForecast, loadScopedGitHubCostForecast } from './github-cost-forecast.ts';
import { loadMoonshotCostForecast, loadScopedMoonshotCostForecast, type MoonshotForecastCoverage } from './moonshot-cost-forecast.ts';
import { loadOpenRouterCostForecast, loadScopedOpenRouterCostForecast } from './openrouter-cost-forecast.ts';
import { loadScopedVercelCostForecast, loadVercelCostForecast, type VercelForecastCoverage } from './vercel-cost-forecast.ts';
import { loadUtcForecastSamples, scoreUtcDailyForecasts, scoreUtcMonthEndForecast,
  type UtcForecastSource, type UtcMonthEndBacktest } from './utc-forecast-samples.ts';
import { openAIForecastScopeKey } from './openai-forecast-samples.ts';
import { anthropicForecastScopeKey } from './anthropic-forecast-samples.ts';
import { withScopedUsageBreakdown, type ScopedUsageProjection } from './scoped-usage-projection.ts';
import type { MonthEndForecastBacktest } from './forecast-sample-model.ts';

export type { ScopedUsageProjection } from './scoped-usage-projection.ts';
export const scopedUsageForecastProviders = ['aimlapi','anthropic','cloudflare','github','moonshot','oci','openai','openrouter','vercel'] as const;
export type ScopedUsageForecastProvider = typeof scopedUsageForecastProviders[number];
export type ScopedForecastTimeZone = 'UTC' | 'Asia/Shanghai' | 'America/Los_Angeles';

interface Series {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  metricId: string;
  currency: string;
  sourceRef: string;
}

interface DailyCost extends Series {
  periodStart: string;
  periodEnd: string;
  observedAt: string;
  amount: string | null;
}

type VariableScanRow = (DailyCost & { aimlapiScope: 0 }) | { aimlapiScope: 1 };

export type Projection = Series & Omit<Forecast, 'reason'> & {
  reason: Forecast['reason'] | 'stale_history' | 'adjustments_present';
  observedThrough: string;
  lastObservedAt: string;
  method: 'utc_daily_usage_run_rate' | 'utc_daily_reported_cost_run_rate' | 'utc_daily_metered_cost_run_rate' | 'shanghai_daily_reported_cost_run_rate' | 'pacific_daily_billed_cost_run_rate';
  reportingPeriod?: MoonshotForecastCoverage['reportingPeriod'] | VercelForecastCoverage['reportingPeriod'];
  resourceId: 'account';
  coverage: 'account';
};

const day = 86_400_000;
const seriesLimit = 100;
const sampleLimit = 31 * seriesLimit;
const isoDate = (date: Date | string) => (typeof date === 'string' ? date : date.toISOString()).slice(0, 10);

export interface ReportedForecastCoverage {
  state: 'ready' | 'no_connection' | 'ambiguous_scope' | 'waiting_for_period' | 'unavailable' | 'too_many';
  connection: {id:string;label:string} | null;
  expectedThrough: string | null;
  unavailableCurrencies: string[];
}

export interface UtcReportedForecastCoverage extends ReportedForecastCoverage {
  lastMonthBacktests?: UtcMonthEndBacktest[];
}

function matureForecastDays(rows:DailyCostReading[],maturity:number) {
  return rows.filter(({amount,observedAt,chargeEnd})=>amount.length<=228 && /^-?\d+(?:\.\d+)?$/.test(amount) &&
    Date.parse(observedAt)>=Date.parse(chargeEnd)+maturity);
}

async function loadReportedForecast(db: D1Database, provider: keyof typeof utcDailyReportedCostSources,
  now: Date, periodStart: string, periodEnd: string, connectionId?: string|null, scoped = false): Promise<{
  coverage: UtcReportedForecastCoverage;
  rows: Projection[];
  scopedRows?: ScopedUsageProjection[];
}> {
  if (connectionId === null) {
    return {coverage:{state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]},rows:[]};
  }
  const {providerId,metricId,sourceRef,maturityDays} = utcDailyReportedCostSources[provider];
  const source:UtcForecastSource = provider==='openai' ? 'openai_organization_cost' : 'oci_cost_analysis';
  const maturity = maturityDays * day;
  const matureThrough = isoDate(new Date(Date.parse(isoDate(now)) - maturity));
  const end = matureThrough > periodStart ? matureThrough : periodStart;
  const readEvidence=(start:string,end:string,id?:string)=>loadDailyCostEvidence(db,{
    provider:providerId,start,end,observedThrough:now.toISOString(),connectionId:id,includeReportedForecastIdentity:true
  });
  const evidence = await readEvidence(periodStart,end,connectionId);
  const {connection,reportedForecastIdentity} = evidence;
  const expectedThrough = connection && end > periodStart ? end : null;
  const coverage:UtcReportedForecastCoverage={state:'ready',connection,expectedThrough,unavailableCurrencies:[]};
  const empty = (state: ReportedForecastCoverage['state'], unavailableCurrencies: string[] = []) =>
    ({coverage:{...coverage,state,unavailableCurrencies},rows:[]});
  if (evidence.state !== 'ready') return empty(evidence.state);
  const samples = await loadUtcForecastSamples(db,evidence.connection.id,now);
  const payer = provider==='openai' && reportedForecastIdentity && (samples.daily.length || samples.previous.length)
    ? await openAIForecastScopeKey(evidence.connection.id,reportedForecastIdentity.generation)
    : reportedForecastIdentity?.billingAccountKey;
  const checkpoints = samples.previous.filter(sample=>sample.source===source && (!payer || sample.billingAccountKey===payer));
  if (matureThrough>=periodStart && checkpoints.length) {
    const previousStart=checkpoints[0]!.date.slice(0,7)+'-01';
    const prior=await readEvidence(previousStart,periodStart,evidence.connection.id)
      .catch(()=>{console.warn('reported_forecast_prior_evidence_unavailable');return null;});
    if (prior?.state==='ready') {
      const actual=matureForecastDays(prior.rows.filter(row=>row.forecastEligible),maturity);
      const priorPayer=provider==='oci' ? prior.reportedForecastIdentity?.billingAccountKey :
        prior.reportedForecastIdentity?.generation===reportedForecastIdentity?.generation ? payer : null;
      const scores=checkpoints.flatMap(sample=>scoreUtcMonthEndForecast(sample,source,priorPayer,
        sample.trainingObservedAt ? actual.filter(row=>row.observedAt>=sample.trainingObservedAt!) : actual) ?? [])
        .sort((left,right)=>left.forecast.currency.localeCompare(right.forecast.currency));
      if (scores.length) coverage.lastMonthBacktests=scores;
    }
  }
  if (expectedThrough === null) return empty('waiting_for_period');
  // The SDK saves canonical decimal text. Refuse damaged values and leave
  // room for the arithmetic on up to 31 days to increase the precision.
  const eligible = matureForecastDays(scoped ? evidence.rows.filter(row=>row.forecastEligible) : evidence.rows,maturity);
  const byCurrency = Map.groupBy(eligible,row=>row.currency);
  const unavailableCurrencies = evidence.currencies.filter(currency=>!byCurrency.has(currency));
  if (!eligible.length) return empty('unavailable',unavailableCurrencies);

  const scopedRows: ScopedUsageProjection[] = [];
  const rows = [...byCurrency].sort(([left],[right])=>left.localeCompare(right))
    .map(([currency,group]): Projection => {
      const last = group.at(-1)!;
      const lastObservedAt = group.reduce((latest,row)=>row.observedAt>latest ? row.observedAt : latest,last.observedAt);
      const days = group.map(({date,amount})=>({date,variable:{amount,currency}}));
      // Model the whole mature interval, even after an empty or incompatible replacement.
      const projected = forecastCost({periodStart,periodEnd,observedThrough:expectedThrough,days,fixed:{amount:'0',currency}});
      const backtest=scoreUtcDailyForecasts(samples.daily,source,payer,currency,group.filter(row=>row.forecastEligible));
      const row: Projection = {...projected,backtest,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
        providerId,metricId,currency,sourceRef,resourceId:'account',coverage:'account',
        method:'utc_daily_reported_cost_run_rate',observedThrough:isoDate(last.chargeEnd),lastObservedAt};
      if (scoped) scopedRows.push(withScopedUsageBreakdown(row,expectedThrough,group));
      return row;
    });
  return {coverage:{...coverage,unavailableCurrencies},rows,scopedRows};
}

async function loadAnthropicAccuracy(db:D1Database,now:Date,periodStart:string,today:string,connectionId?:string|null, scoped = false) {
  const coverage:UtcReportedForecastCoverage={state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]};
  const unavailable=(state:UtcReportedForecastCoverage['state'])=>({
    coverage:{...coverage,state},backtest:null,days:[] as DailyCostReading[],latestChargeEnd:undefined
  });
  if (connectionId===null) return unavailable('no_connection');
  const read=(start:string,end:string,id?:string,includeLatestChargeEnd?:true)=>loadDailyCostEvidence(db,{
    provider:'anthropic',start,end,connectionId:id,observedThrough:now.toISOString(),
    limitReportedAmount:true,includeReportedForecastIdentity:true,includeLatestChargeEnd
  });
  const evidence=await read(periodStart,today,connectionId,scoped ? true : undefined);
  coverage.connection=evidence.connection;
  if (evidence.state!=='ready') return unavailable(evidence.state);
  coverage.expectedThrough=today>periodStart ? today : null;
  const rows=matureForecastDays(evidence.rows.filter(row=>row.forecastEligible),0);
  if (evidence.currencies.length && !rows.length) coverage.unavailableCurrencies=evidence.currencies;
  coverage.state=today===periodStart ? 'waiting_for_period' : rows.length ? 'ready' : 'unavailable';
  const identity=evidence.reportedForecastIdentity;
  const modelEvidence = {days:rows,latestChargeEnd:evidence.latestChargeEnd};
  if (!identity) return {...modelEvidence,coverage,backtest:null};
  const saved=await loadUtcForecastSamples(db,evidence.connection.id,now);
  if (!saved.daily.length && !saved.previous.length) return {...modelEvidence,coverage,backtest:null};
  const source='anthropic_organization_analytics';
  const scope=await anthropicForecastScopeKey(evidence.connection.id,identity.generation);
  const checkpoint=saved.previous.find(sample=>sample.source===source && sample.currency==='USD' && sample.billingAccountKey===scope);
  const trainedAt=checkpoint?.trainingObservedAt;
  if (checkpoint && trainedAt) {
    const previousStart=checkpoint.date.slice(0,7)+'-01';
    const prior=await read(previousStart,periodStart,evidence.connection.id).catch(()=>{
      console.warn('anthropic_forecast_prior_evidence_unavailable');
      return null;
    });
    if (prior?.state==='ready' && prior.reportedForecastIdentity?.generation===identity.generation) {
      const verified=matureForecastDays(prior.rows.filter(row=>row.forecastEligible && row.observedAt>=trainedAt),0);
      const score=scoreUtcMonthEndForecast(checkpoint,source,scope,verified);
      if (score) coverage.lastMonthBacktests=[score];
    }
  }
  return {...modelEvidence,coverage,backtest:scoreUtcDailyForecasts(saved.daily,source,scope,'USD',rows)};
}

function variableRunRate(today: string, input: ForecastInput) {
  const calculated = forecastCost(input);
  // Tolerate one day of upstream reporting lag.
  return Date.parse(today) - Date.parse(input.observedThrough) > day
    ? { ...calculated, forecast: null, quality: 'unavailable' as const, reason: 'stale_history' as const,
        scenarioRange: null, backtest: null }
    : calculated;
}

async function loadScopedAnthropicForecast(db: D1Database, now: Date, periodStart: string, periodEnd: string, connectionId: string) {
  const today = isoDate(now);
  const {coverage,backtest,days,latestChargeEnd} = await loadAnthropicAccuracy(db,now,periodStart,today,connectionId,true);
  const last = days.at(-1);
  if (!coverage.connection || !last || !latestChargeEnd) return {coverage,rows:[]};
  const {providerId,metricId,currency,sourceRef} = utcDailyVariableCostSources[0];
  const modelObservedThrough = isoDate(latestChargeEnd);
  const calculated = variableRunRate(today,{
    periodStart,periodEnd,observedThrough:modelObservedThrough,
    days:days.map(({date,amount})=>({date,variable:{amount,currency}})),fixed:{amount:'0',currency}
  });
  const row: Projection = {...calculated,backtest,providerId,metricId,currency,sourceRef,
    connectionId:coverage.connection.id,connectionLabel:coverage.connection.label,
    resourceId:'account',coverage:'account',method:'utc_daily_usage_run_rate',
    observedThrough:isoDate(last.chargeEnd),
    lastObservedAt:days.reduce((latest,row)=>row.observedAt>latest ? row.observedAt : latest,last.observedAt)};
  return {coverage,rows:[withScopedUsageBreakdown(row,modelObservedThrough,days)]};
}

export async function loadScopedUsageForecast(db: D1Database, {providerId,connectionId,now = new Date()}: {
  providerId: ScopedUsageForecastProvider;
  connectionId: string;
  now?: Date;
}): Promise<{
  reportingPeriod: {timeZone:ScopedForecastTimeZone;periodStart:string;periodEnd:string};
  coverage: ReportedForecastCoverage & {lastMonthBacktests?:MonthEndForecastBacktest<ScopedForecastTimeZone>[]};
  rows: ScopedUsageProjection[];
}> {
  if (providerId==='moonshot') return loadScopedMoonshotCostForecast(db,now,connectionId);
  if (providerId==='vercel') {
    const result=await loadScopedVercelCostForecast(db,now,connectionId);
    const prior=result.coverage.lastMonthBacktest;
    return {...result,coverage:{...result.coverage,...(prior && {lastMonthBacktests:[prior]})}};
  }
  const periodStart = isoDate(now).slice(0,7)+'-01';
  const periodEnd = isoDate(new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,1)));
  const reportingPeriod = {timeZone:'UTC' as const,periodStart,periodEnd};
  if (!connectionId) {
    return {reportingPeriod,coverage:{state:'no_connection',connection:null,expectedThrough:null,unavailableCurrencies:[]},rows:[]};
  }
  if (providerId==='aimlapi') {
    return {reportingPeriod,...await loadScopedAimlapiCostForecast(db,now,periodStart,periodEnd,connectionId)};
  }
  if (providerId==='anthropic') {
    return {reportingPeriod,...await loadScopedAnthropicForecast(db,now,periodStart,periodEnd,connectionId)};
  }
  if (providerId==='cloudflare') {
    return {reportingPeriod,...await loadScopedCloudflareCostForecast(db,now,periodStart,periodEnd,connectionId)};
  }
  if (providerId==='github') {
    return {reportingPeriod,...await loadScopedGitHubCostForecast(db,now,periodStart,periodEnd,connectionId)};
  }
  if (providerId==='openrouter') {
    return {reportingPeriod,...await loadScopedOpenRouterCostForecast(db,now,periodStart,periodEnd,connectionId)};
  }
  const {coverage,scopedRows} = await loadReportedForecast(db,providerId,now,periodStart,periodEnd,connectionId,true);
  return {reportingPeriod,coverage,rows:scopedRows ?? []};
}

export interface ForecastOptions {
  now?: Date; connectionId?: string; aimlapiConnectionId?: string|null; anthropicConnectionId?: string|null; ociConnectionId?: string|null; openaiConnectionId?: string|null; cloudflareConnectionId?: string|null;
  moonshotConnectionId?: string|null; githubConnectionId?: string|null; openrouterConnectionId?: string|null; vercelConnectionId?: string|null;
}

export async function loadCurrentForecasts(db: D1Database, options: ForecastOptions = {}) {
  const now = options.now ?? new Date();
  const connectionId = options.connectionId?.toLowerCase();
  const today = isoDate(now);
  const periodStart = today.slice(0, 7) + '-01';
  const periodEnd = isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
  const midnight = (date: string) => date + 'T00:00:00.000Z';
  const aimlapiConnectionId=connectionId ?? options.aimlapiConnectionId;
  const aimlapiScope = aimlapiConnectionId === null ? '0' : `EXISTS (
    SELECT 1 FROM connections WHERE provider_id='aimlapi' AND status<>'paused' ${aimlapiConnectionId === undefined ? '' : 'AND id=?'}
  )`;
  const usageConnectionId=connectionId ?? options.anthropicConnectionId;
  const connectionFilter=usageConnectionId ? 'AND c.id = ?' : usageConnectionId===null ? 'AND 0' : '';
  // Rank the full provider revision stream before checking its provenance.
  // An older complete report cannot fill a day with a newer incompatible report.
  const usage = db.prepare(`
    WITH sources AS (
      SELECT value ->> '$.providerId' AS providerId, value ->> '$.metricId' AS metricId,
        value ->> '$.currency' AS currency, value ->> '$.mappingVersion' AS mappingVersion, value ->> '$.sourceRef' AS sourceRef
      FROM json_each(?)
    ), ranked AS (
      SELECT c.id AS connectionId, c.label AS connectionLabel, s.providerId, s.metricId, s.currency, s.sourceRef,
        m.charge_period_start AS periodStart, m.charge_period_end AS periodEnd, m.observed_at AS observedAt,
        CASE WHEN m.source_ref = s.sourceRef AND m.mapping_version = s.mappingVersion AND m.completeness = 'complete'
          AND m.billed_cost IS NULL AND m.source_revision BETWEEN m.charge_period_end AND m.observed_at
          THEN m.reported_cost END AS amount,
        DENSE_RANK() OVER (PARTITION BY c.id, s.metricId, s.currency, m.charge_period_start
          ORDER BY COALESCE(m.source_revision, m.observed_at) DESC, m.observed_at DESC) AS revision
      FROM sources s JOIN connections c ON c.provider_id = s.providerId
      CROSS JOIN cost_records m INDEXED BY cost_records_scope
      WHERE m.connection_id = c.id AND m.resource_id IS NULL AND m.scope = 'account' AND m.grain = 'daily'
        AND m.metric_id = s.metricId AND m.billing_currency = s.currency AND m.source_type = 'provider_api'
        AND m.observed_at BETWEEN ? AND ? AND m.charge_period_start >= ? AND m.charge_period_end <= ?
        AND m.charge_period_end <= m.observed_at AND substr(m.charge_period_start, 11) = 'T00:00:00.000Z'
        AND m.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ', m.charge_period_start, '+1 day') ${connectionFilter}
    ), usage_rows AS (
      SELECT connectionId, connectionLabel, providerId, metricId, currency, sourceRef, periodStart, periodEnd, observedAt,
        CASE WHEN COUNT(*) = 1 THEN MAX(amount) END AS amount
      FROM ranked WHERE revision = 1
      GROUP BY connectionId, connectionLabel, providerId, metricId, currency, sourceRef, periodStart, periodEnd, observedAt
      ORDER BY connectionId, metricId, currency, periodStart LIMIT ?
    )
    SELECT 0 AS aimlapiScope, usage_rows.* FROM usage_rows
    UNION ALL
    SELECT 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE ${aimlapiScope}
    ORDER BY aimlapiScope, connectionId, metricId, currency, periodStart`)
    .bind(JSON.stringify(utcDailyVariableCostSources), midnight(periodStart), now.toISOString(),
      midnight(periodStart), midnight(today), ...(usageConnectionId ? [usageConnectionId] : []), sampleLimit + 1,
      ...(typeof aimlapiConnectionId === 'string' ? [aimlapiConnectionId] : []))
    .all<VariableScanRow>();

  const [result,anthropic,oci,openai,cloudflare,moonshot,github,openrouter,vercel,aimlapi] = await Promise.all([
    usage,
    loadAnthropicAccuracy(db,now,periodStart,today,usageConnectionId),
    loadReportedForecast(db,'oci',now,periodStart,periodEnd,connectionId ?? options.ociConnectionId),
    loadReportedForecast(db,'openai',now,periodStart,periodEnd,connectionId ?? options.openaiConnectionId),
    loadCloudflareCostForecast(db,now,periodStart,periodEnd,connectionId ?? options.cloudflareConnectionId),
    loadMoonshotCostForecast(db,now,connectionId ?? options.moonshotConnectionId),
    loadGitHubCostForecast(db,now,periodStart,periodEnd,connectionId ?? options.githubConnectionId),
    loadOpenRouterCostForecast(db,now,periodStart,periodEnd,connectionId ?? options.openrouterConnectionId)
      .catch(():Awaited<ReturnType<typeof loadOpenRouterCostForecast>>=>{
        console.warn('OpenRouter month-end forecast evidence unavailable');
        return {coverage:{state:'unavailable',connection:null,expectedThrough:null,
          unavailableCurrencies:[],missingDates:[],adjustmentDates:[]},rows:[]};
      }),
    loadVercelCostForecast(db,now,connectionId ?? options.vercelConnectionId),
    // Fold presence into the existing scan, including when the usage series is empty.
    Promise.resolve(usage).then(({results}) => loadAimlapiCostForecast(db,now,periodStart,periodEnd,
      results.at(-1)?.aimlapiScope === 1 ? aimlapiConnectionId : null)
      .catch((): {coverage:AimlapiForecastCoverage;rows:Projection[]} => {
        console.warn('AI/ML API month-end forecast evidence unavailable');
        return {coverage:{state:'unavailable',connection:null,expectedThrough:null,unavailableCurrencies:[],missingDates:[]},rows:[]};
      }))
  ]);
  const cloudflareBillingCycle = cloudflare.coverage.connection
    ? await loadCloudflareNativeCycleForecast(db,now,cloudflare.coverage.connection.id) : null;
  const report = {periodStart,periodEnd,rows:[] as Projection[],truncated:false,
    anthropicCoverage:anthropic.coverage,ociCoverage:oci.coverage,openaiCoverage:openai.coverage,cloudflareCoverage:cloudflare.coverage,
    ...(cloudflareBillingCycle && {cloudflareBillingCycle}),
    moonshotCoverage:moonshot.coverage,githubCoverage:github.coverage,openrouterCoverage:openrouter.coverage,
    vercelCoverage:vercel.coverage,aimlapiCoverage:aimlapi.coverage};
  const usageRows = result.results.filter(row => row.aimlapiScope === 0);
  const groups = Map.groupBy(usageRows, row => JSON.stringify([row.connectionId, row.metricId, row.currency]));
  const reportedRows = [...oci.rows,...openai.rows,...cloudflare.rows,...moonshot.rows,...github.rows,...openrouter.rows,...vercel.rows,...aimlapi.rows];
  if (groups.size + reportedRows.length > seriesLimit || usageRows.length > sampleLimit) {
    return { ...report, truncated: true };
  }

  for (const group of groups.values()) {
    const last = group.at(-1)!;
    const { connectionId, connectionLabel, providerId, metricId, currency, sourceRef } = last;
    const observedThrough = isoDate(last.periodEnd);
    const lastObservedAt = group.reduce((latest,row) => row.observedAt > latest ? row.observedAt : latest, last.observedAt);
    const days = group.flatMap(({periodStart, amount}) => amount === null ? []
      : [{ date: isoDate(periodStart), variable: { amount, currency } }]);
    const projection = variableRunRate(today,{ periodStart, periodEnd, observedThrough, days, fixed: { amount:'0', currency } });
    report.rows.push({
      connectionId, connectionLabel, providerId, resourceId: 'account', metricId, currency, sourceRef, coverage: 'account',
      observedThrough, lastObservedAt, method: 'utc_daily_usage_run_rate', ...projection,
      backtest: providerId==='anthropic' ? (connectionId===anthropic.coverage.connection?.id ? anthropic.backtest : null) : projection.backtest
    });
  }
  report.rows.push(...reportedRows);
  return report;
}
