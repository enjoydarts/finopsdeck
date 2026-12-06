import { minimumBaselineDays } from '../../../../../packages/pricing/src/anomalies.ts';
import type { CostChangeReading } from '../../../../../packages/pricing/src/cost-changes.ts';
import { anthropicAnalyticsCostRef, ociCostAnalysisRef, openaiOrganizationCostRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { projectRulesAt, uniqueAimlapiProjectCharge } from './project-history.ts';
import { filterOciComparisonPeers } from './oci-comparison-peer-evidence.ts';
import { activeOpenRouterLedgerDay, isOpenRouterLedgerAmount, openRouterActivityMetric, openRouterActivitySourceRef } from './openrouter-activity-evidence.ts';

export const dailyCostReportLimit = 512;
const detailLimit = 2500;
const previewServiceLimit = 384;
const previewSnapshotBytes = 2 * 1024 * 1024;
const previewServiceBytes = 128 * 1024;
const projectRulesLimit = 128;
const midnight = (date: string) => date + 'T00:00:00.000Z';

interface LedgerRow {
  accountCount: number;
  inputOverflow: number;
  ociPayerCount: number;
  connectionId: string | null;
  connectionLabel: string | null;
  billingAccountKey: string | null;
  sourceRecordKey: string | null;
  sourceRevision: string | null;
  date: string | null;
  currency: string | null;
  amount: string | null;
  observedAt: string | null;
  chargeStart: string | null;
  chargeEnd: string | null;
  rules: string;
  forecastGeneration: number | null;
}

export interface DailyCostReading extends CostChangeReading {
  sourceRecordKey: string;
  observedAt: string;
  chargeStart: string;
  chargeEnd: string;
  forecastEligible?: true;
}

// Each complete native currency uses the same pair of UTC windows. Read a day's
// rules once even when several currencies reference that cutoff.
export async function loadDailyProjectRules(db: D1Database, connectionId: string, receipts: readonly DailyCostReading[],
  rejectDuplicateAimlapiDays = false) {
  const ends = [...new Set(receipts.map(row => row.chargeEnd))];
  const dateInputs = rejectDuplicateAimlapiDays
    ? [...new Map(receipts.map(row=>[row.chargeEnd,[row.chargeStart,row.chargeEnd,row.sourceRecordKey]])).values()]
    : ends;
  const chargeEnd = rejectDuplicateAimlapiDays ? "value->>'$[1]'" : 'value';
  const chargeIdentity = rejectDuplicateAimlapiDays ? ",value->>'$[0]' AS chargeStart,value->>'$[2]' AS sourceKey" : '';
  const uniqueCharge = rejectDuplicateAimlapiDays
    ? `WHERE ${uniqueAimlapiProjectCharge('?2','cutoffs.chargeStart','cutoffs.chargeEnd','cutoffs.sourceKey')}` : '';
  const {results} = await db.prepare(`
    WITH cutoffs AS (SELECT ${chargeEnd} AS chargeEnd,strftime('%Y-%m-%dT%H:%M:%fZ',${chargeEnd},'-0.001 seconds') AS cutoff${chargeIdentity}
      FROM json_each(?1))
    SELECT chargeEnd,${projectRulesAt('?2','cutoffs.cutoff',projectRulesLimit + 1)} AS rules FROM cutoffs ${uniqueCharge}
  `).bind(JSON.stringify(dateInputs),connectionId).all<{chargeEnd:string;rules:string}>();
  return new Map(results.map(({chargeEnd,rules}) => {
    const projects: DailyCostReading['projects'] = JSON.parse(rules);
    return [chargeEnd,projects.length > projectRulesLimit ? null : projects];
  }));
}

type Connection = {id: string; label: string};
type UnavailableState = 'no_connection' | 'ambiguous_scope' | 'too_many';

export type DailyCostEvidenceReport = {
  rows: DailyCostReading[];
  currencies: string[];
  currentCurrencies?: string[];
  previousCurrencies?: string[];
  latestChargeEnd?: string;
  reportedForecastIdentity?: { generation:number; billingAccountKey:string|null };
} & (
  {state: 'ready'; connection: Connection} |
  {state: UnavailableState; connection: Connection | null}
);

// Callers use this only when their receipt query excludes the days between both cuts.
export function evidenceWindowCurrencies(currentStart:string|undefined,
  witnessed:Iterable<{date:string|null;currency?:string|null}>,
  {fixedCurrency,implicitCurrentCurrency}:{fixedCurrency?:string;implicitCurrentCurrency?:string}={}) {
  if (currentStart === undefined) return {};
  const current = new Set(implicitCurrentCurrency ? [implicitCurrentCurrency] : []), previous = new Set<string>();
  for (const {date,currency:code} of witnessed) {
    const currency = fixedCurrency ?? code;
    if (date && currency) (date >= currentStart ? current : previous).add(currency);
  }
  return {currentCurrencies:[...current].sort(),previousCurrencies:[...previous].sort()};
}

type DailyCostProvider = 'oci' | 'anthropic' | 'openai' | 'openrouter';

// Both the account review and the scheduled write guard must rank all native currencies before
// deciding which receipt is comparable. The caller supplies scope(count,id) and SQL expressions.
export function dailyCostLedgerCtes(provider:DailyCostProvider,
  {metric,start,through,end,mapping,ref,exclude='',canonicalObservedAt,boundedForecast,openAiComparison}: {
    metric:string;start:string;through:string;end:string;mapping:string;ref:string;exclude?:string;canonicalObservedAt?:true;
    boundedForecast?:true;openAiComparison?:true
  }) {
  const oci = provider === 'oci', openai = provider === 'openai', openrouter = provider === 'openrouter';
  // Lexical as-of comparisons and revision ranks require the persisted UTC representation.
  const canonicalTime = (alias:'m'|'absent') => canonicalObservedAt
    ? `AND ${alias}.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.observed_at,'+0 days')` : '';
  // Only comparison consumers require a mature OpenAI receipt. Keep this in the
  // winning-value gate so a newer incomplete or tied receipt still holds its rank.
  const openAiMaturity = openAiComparison
    ? `AND m.charge_period_start = strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_start,'+0 days')
      AND strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_end,'+${utcDailyReportedCostSources.openai.maturityDays} days') <= m.observed_at`
    : '';
  const reportGate = oci
    ? `m.billing_account_key IS NOT NULL
      AND strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_end,'+2 days') <= m.observed_at
      AND m.observed_at = MAX(m.observed_at) OVER (PARTITION BY m.charge_period_start)
      AND NOT EXISTS (SELECT 1 FROM oci_cost_empty_receipts empty
        WHERE empty.connection_id = m.connection_id AND empty.charge_day = substr(m.charge_period_start,1,10)
          AND empty.observed_at BETWEEN m.observed_at AND ${through})`
    : openai ? `m.observed_at = MAX(m.observed_at) OVER (PARTITION BY m.charge_period_start)
      AND COUNT(*) OVER (PARTITION BY m.charge_period_start,m.observed_at) = 1
      ${openAiMaturity}
      AND NOT EXISTS (SELECT 1 FROM openai_daily_cost_absences absent
        WHERE absent.connection_id = m.connection_id AND absent.charge_day = substr(m.charge_period_start,1,10)
          AND absent.observed_at BETWEEN m.observed_at AND ${through} ${canonicalTime('absent')})`
    : openrouter ? `m.billing_account_key IS NULL
      AND m.source_record_key=json_array('${openRouterActivityMetric}','account','USD',m.charge_period_start,m.charge_period_end)
      AND ${activeOpenRouterLedgerDay(through)}` : 'm.source_revision BETWEEN m.charge_period_end AND m.observed_at';
  const revisionOrder = provider === 'anthropic'
    ? 'COALESCE(m.source_revision,m.observed_at) DESC,m.observed_at DESC' : 'm.observed_at DESC';
  const boundedOci = oci && boundedForecast;
  const boundedAnthropic = provider==='anthropic' && boundedForecast;
  const bounded = openai || boundedOci || boundedAnthropic;
  const index = openai ? 'cost_records_openai_charge_days' : boundedOci ? 'oci_cost_anomaly_scope_by_day' :
    boundedAnthropic ? 'anthropic_forecast_cost_by_day' : 'cost_records_scope';

  return `inputs AS ${bounded ? 'MATERIALIZED' : ''} (
      SELECT m.rowid AS receipt,m.connection_id,m.source_record_key,m.billing_account_key,m.billing_currency,m.observed_at,m.metric_id,
        m.charge_period_start,m.charge_period_end,m.mapping_version,m.source_ref,m.completeness,m.billed_cost,m.reported_cost,m.source_revision
      FROM scope s CROSS JOIN cost_records m INDEXED BY ${index}
      WHERE s.count = 1 AND m.connection_id = s.id AND m.resource_id IS NULL
        AND m.metric_id = ${metric} AND m.source_type = 'provider_api' AND m.scope = 'account' AND m.grain = 'daily'
        ${openai ? "AND m.metric_id = 'openai.daily_cost'" : ''}
        ${boundedOci ? "AND m.metric_id = 'oci.daily_cost'" : ''}
        ${boundedAnthropic ? "AND m.metric_id = 'anthropic.daily_cost'" : ''}
        AND m.billing_currency GLOB '[A-Z][A-Z][A-Z]' ${provider === 'anthropic' || openrouter ? "AND m.billing_currency = 'USD'" : ''}
        AND m.observed_at BETWEEN ${start} AND ${through}
        ${canonicalTime('m')}
        AND m.charge_period_start >= ${start} AND m.charge_period_start < ${end}
        ${exclude}
        AND substr(m.charge_period_start,11) = 'T00:00:00.000Z'
        AND m.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_start,'+1 day')
        AND m.charge_period_end <= m.observed_at
      ${bounded ? `LIMIT ${dailyCostReportLimit + 1}` : ''}
    ), ranked AS (
      SELECT m.receipt,m.connection_id,m.source_record_key,m.billing_account_key,m.billing_currency,m.observed_at,m.charge_period_start,m.charge_period_end,
        m.source_revision,
        strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_end,'-0.001 seconds') AS cutoff,
        CASE WHEN m.mapping_version = ${mapping} AND m.source_ref = ${ref} AND m.completeness = 'complete'
          AND m.billed_cost IS NULL AND ${reportGate} THEN m.reported_cost END AS amount,
        DENSE_RANK() OVER (PARTITION BY m.billing_currency,m.charge_period_start ORDER BY ${revisionOrder}) AS revision
      FROM inputs m
    )`;
}

type LedgerOptions = {
  provider: DailyCostProvider; start: string; end: string; observedThrough: string;
  canonicalObservedAt?: true; limitReportedAmount?: true; limitInput?: true;
  exclude?: {start: string; end: string}; currentStart?: string; includeProjects?: boolean; connectionId?: string; projectId?: string;
  includeReportedForecastIdentity?: true; includeLatestChargeEnd?: true;
};

export async function loadDailyCostEvidence(db: D1Database, options:LedgerOptions):Promise<DailyCostEvidenceReport> {
  return readDailyCostEvidence(db,options);
}

export async function loadOpenAiComparisonEvidence(db:D1Database,options:Omit<LedgerOptions,'provider'>):Promise<DailyCostEvidenceReport> {
  const evidence = await readDailyCostEvidence(db,{...options,provider:'openai',canonicalObservedAt:true,limitReportedAmount:true},'openai');
  // Retain currencies witnessed by ineligible receipts for gap reporting.
  return {...evidence,rows:evidence.rows.filter(({amount})=>/^-?\d+(?:\.\d+)?$/.test(amount))};
}

export async function loadOciComparisonEvidence(db:D1Database,options:Omit<LedgerOptions,'provider'>):Promise<DailyCostEvidenceReport> {
  const {comparisonPayer,...evidence}=await readDailyCostEvidence(db,{...options,provider:'oci',canonicalObservedAt:true,
    limitReportedAmount:true,limitInput:true},'oci');
  if (evidence.state!=='ready') return evidence;
  const local=evidence.rows.filter(row=>/^-?\d+(?:\.\d+)?$/.test(row.amount) &&
    Number.isFinite(Date.parse(row.date)) && new Date(row.date).toISOString().slice(0,10)===row.date);
  // Legacy named payer metadata remains locally readable. Cross-connection assertions
  // require the saved tenancy digest from the provider cost mapping.
  if (!local.length || !comparisonPayer || !/^[a-f0-9]{64}$/.test(comparisonPayer)) return {...evidence,rows:local};
  const rows=await filterOciComparisonPeers(db,evidence.connection.id,comparisonPayer,options.observedThrough,local,dailyCostReportLimit);
  return rows===null ? {state:'too_many',connection:evidence.connection,currencies:[],rows:[]} : {...evidence,rows};
}

async function readDailyCostEvidence(db:D1Database,options:LedgerOptions,comparison?:'openai'|'oci'):
Promise<DailyCostEvidenceReport & {comparisonPayer?:string}> {
  const {provider,start,end,observedThrough,exclude,includeProjects,connectionId,projectId,includeReportedForecastIdentity} = options;
  const oci = provider === 'oci';
  const openai = provider === 'openai';
  const openrouter = provider === 'openrouter';
  const limitInput=options.limitInput || includeReportedForecastIdentity;
  const empty = (state: UnavailableState, connection: Connection | null = null) =>
    ({state,connection,rows:[],currencies:[]});
  const sourceRef = oci ? ociCostAnalysisRef : openai ? openaiOrganizationCostRef : openrouter ? openRouterActivitySourceRef : anthropicAnalyticsCostRef;
  // Apply the size check to the winning amount so an oversized revision cannot revive an older receipt.
  const amount = options.limitReportedAmount
    ? "CASE WHEN typeof(r.amount)='text' AND length(CAST(r.amount AS BLOB))<=228 THEN r.amount END" : 'r.amount';
  const projectParameter = connectionId === undefined ? '?10' : '?11';
  const rules = projectId !== undefined
    ? `CASE WHEN r.amount IS NOT NULL THEN ${projectRulesAt('r.connection_id','r.cutoff',2,projectParameter)} ELSE '[]' END`
    : includeProjects
    ? `CASE WHEN r.amount IS NOT NULL THEN ${projectRulesAt('r.connection_id','r.cutoff',projectRulesLimit + 1)} ELSE '[]' END`
    : "'[]'";

  // Rank before checking the report's eligibility. A newer unavailable
  // revision must not revive an older eligible amount for the same date.
  const {results} = await db.prepare(`
    WITH accounts AS (SELECT id,label,generation FROM connections WHERE provider_id = ?1
      ${connectionId === undefined ? '' : 'AND id = ?10'} ORDER BY id LIMIT 2),
    scope AS (SELECT count(*) AS count,MIN(id) AS id FROM accounts),
    ${dailyCostLedgerCtes(provider,{metric:'?4',start:'?5',through:'?6',end:'?7',mapping:'?2',ref:'?3',
      canonicalObservedAt:options.canonicalObservedAt,boundedForecast:limitInput,openAiComparison:comparison==='openai' ? true : undefined,
      exclude:'AND (m.charge_period_start < ?8 OR m.charge_period_start >= ?9)'})}
    SELECT s.count AS accountCount,a.id AS connectionId,a.label AS connectionLabel,r.billing_account_key AS billingAccountKey,
      ${openai || limitInput && (oci || provider==='anthropic') ? `(SELECT COUNT(*) > ${dailyCostReportLimit} FROM inputs)` : '0'} AS inputOverflow,
      ${comparison==='oci' ? `(SELECT count(DISTINCT billing_account_key) FROM inputs WHERE mapping_version=?2 AND source_ref=?3
        AND billing_account_key IS NOT NULL AND billed_cost IS NULL) AS ociPayerCount,` : ''}
      r.source_record_key AS sourceRecordKey,r.source_revision AS sourceRevision,
      ${includeReportedForecastIdentity ? 'a.generation' : 'NULL'} AS forecastGeneration,
      substr(r.charge_period_start,1,10) AS date,r.billing_currency AS currency,${amount} AS amount,r.observed_at AS observedAt,
      r.charge_period_start AS chargeStart,r.charge_period_end AS chargeEnd,
      ${rules} AS rules
    FROM scope s LEFT JOIN accounts a ON a.id = s.id AND s.count = 1
      LEFT JOIN ranked r ON r.revision = 1
    ORDER BY r.charge_period_start,r.billing_currency LIMIT ${dailyCostReportLimit + 1}
  `).bind(provider,provider + (openrouter ? '/2' : '/1'),sourceRef,openrouter ? openRouterActivityMetric : provider + '.daily_cost',midnight(start),observedThrough,
    midnight(end),midnight(exclude?.start ?? end),midnight(exclude?.end ?? end),...(connectionId === undefined ? [] : [connectionId]),
    ...(projectId === undefined ? [] : [projectId])).all<LedgerRow>();

  const account = results[0]!;
  if (account.accountCount === 0) return empty('no_connection');
  const payers = oci ? new Set(results.flatMap(row=>row.billingAccountKey ? [row.billingAccountKey] : [])) : null;
  if (account.accountCount !== 1) return empty('ambiguous_scope');
  const connection = {id:account.connectionId!,label:account.connectionLabel!};
  if (comparison==='oci' && account.inputOverflow) return empty('too_many',connection);
  if ((payers?.size ?? 0)>1 || comparison==='oci' && account.ociPayerCount>1) {
    return empty('ambiguous_scope',comparison==='oci' && connectionId!==undefined ? connection : null);
  }
  if (account.inputOverflow || results.length > dailyCostReportLimit) return empty('too_many',connection);

  function canonicalInstant(value:string|null) {
    return value?.length===24 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
  }
  const byDay = Map.groupBy(results,row => JSON.stringify([row.date,row.currency]));
  const rows: DailyCostReading[] = [...byDay.values()].flatMap(([row,duplicate]) => !row || duplicate || row.amount === null ||
    openrouter && !isOpenRouterLedgerAmount(row.amount,row.observedAt) ? [] : [{
    date:row.date!,currency:row.currency!,amount:row.amount,projects:JSON.parse(row.rules),sourceRecordKey:row.sourceRecordKey!,
    chargeStart:row.chargeStart!,chargeEnd:row.chargeEnd!,observedAt:row.observedAt!,
    ...(includeReportedForecastIdentity && row.chargeStart===midnight(row.date!) && canonicalInstant(row.observedAt) &&
      row.sourceRecordKey===JSON.stringify([provider+'.daily_cost','account',row.currency,row.chargeStart,row.chargeEnd]) &&
      (provider==='anthropic' ? canonicalInstant(row.sourceRevision) && row.billingAccountKey===null :
        row.sourceRevision===null && (oci ? /^[a-f0-9]{64}$/.test(row.billingAccountKey ?? '') : openai && row.billingAccountKey===null)) &&
      {forecastEligible:true as const})
  }]);
  if (includeProjects) {
    const capped=new Set(rows.filter(row=>row.projects.length>projectRulesLimit).map(row=>row.currency));
    if (capped.size && comparison!=='oci') return empty('too_many',connection);
    // Withhold partial allocations for the currency while retaining its reported totals.
    for (const row of rows) if (capped.has(row.currency)) row.projects=[];
  }
  const currencies = [...new Set(results.flatMap(row => row.currency ? [row.currency] : []))].sort();
  // A rejected winning revision still establishes the latest published interval.
  const latestChargeEnd = options.includeLatestChargeEnd ? results.at(-1)?.chargeEnd : null;
  return {state:'ready',connection,rows,currencies,
    ...(comparison==='oci' && {comparisonPayer:payers?.values().next().value}),...(latestChargeEnd && {latestChargeEnd}),...evidenceWindowCurrencies(options.currentStart,results),...(includeReportedForecastIdentity && account.forecastGeneration!==null &&
    {reportedForecastIdentity:{generation:account.forecastGeneration,billingAccountKey:payers?.values().next().value ?? null}})};
}

export interface OciCostDetail {
  kind: 'service' | 'resource';
  id: string;
  label: string;
  amount: string;
}

type OciDimension = Omit<OciCostDetail,'label'> & {position: number};
type OciDetailRow = OciDimension | {position: number; id: null; amount: null; kind: null};

function dimensionLabel(id: string) {
  const value = id.slice(id.indexOf('/') + 1);
  try { return decodeURIComponent(value); }
  catch { return value; }
}

export async function loadOciCostDetails(db: D1Database, connectionId: string,
  receipts: readonly DailyCostReading[], mode?: 'dashboardServices'): Promise<OciCostDetail[][] | null> {
  if (!receipts.length) return [];
  const servicesOnly = mode === 'dashboardServices';
  const limit = servicesOnly ? previewServiceLimit : detailLimit;
  const eligible = servicesOnly ? 'in_budget' : 'matched';
  const legacy = (table: 'observations' | 'metric_current') => `
    SELECT d.position,m.resource_id,m.value,
      CASE m.metric_id WHEN 'oci.daily_service_cost' THEN 'service' ELSE 'resource' END
    FROM ${eligible} d CROSS JOIN ${table} m ${table === 'observations' ? 'INDEXED BY observations_by_connection_time' : ''}
    WHERE NOT d.saved AND m.connection_id = ?2 AND m.observed_at = d.receipt AND m.currency = d.currency
      AND m.period_start = d.start AND m.period_end = d.end AND m.source = 'api' AND m.quality = 'actual'
      AND m.completeness = 'complete' AND m.coverage = 'resource' AND m.kind = 'cost' AND m.unit = 'money'
      AND ((m.metric_id = 'oci.daily_service_cost' AND m.resource_id GLOB 'service/?*')
        ${servicesOnly ? '' : "OR (m.metric_id = 'oci.daily_resource_cost' AND m.resource_id GLOB 'resource/?*')"})
      ${table === 'metric_current' ? `AND NOT EXISTS (
        SELECT 1 FROM observations archived INDEXED BY observations_snapshot_period
        WHERE archived.connection_id = m.connection_id AND archived.resource_id = m.resource_id
          AND archived.metric_id = m.metric_id AND archived.currency = m.currency AND archived.observed_at = m.observed_at
          AND archived.period_start = m.period_start AND archived.period_end = m.period_end AND archived.value = m.value
          AND archived.source = 'api' AND archived.quality = 'actual' AND archived.completeness = 'complete'
          AND archived.coverage = 'resource' AND archived.kind = 'cost' AND archived.unit = 'money'
      )` : ''}
  `;
  const detailRows = `
    ${servicesOnly ? '' : 'SELECT position,NULL AS id,NULL AS amount,NULL AS kind FROM matched WHERE saved AND details IS NULL UNION ALL'}
    SELECT d.position,m.value ->> '$[1]' AS id,m.value ->> '$[2]' AS amount,m.value ->> '$[0]' AS kind
    FROM ${eligible} d CROSS JOIN json_each(d.details) m
    ${servicesOnly ? "WHERE m.value ->> '$[0]' = 'service'" : ''}
    UNION ALL ${legacy('observations')}
    UNION ALL ${legacy('metric_current')}
    LIMIT ${limit + 1}`;
  // Saved NULL can indicate invalid data as well as overflow. In the service preview
  // it leaves that receipt empty. Only measured limits yield the NULL overflow sentinel.
  const boundedServices = `
    , input_size AS MATERIALIZED (
      SELECT COALESCE(SUM(length(CAST(details AS BLOB))),0) > ${previewSnapshotBytes} AS exceeded FROM matched
    ), in_budget AS (
      SELECT d.* FROM input_size CROSS JOIN matched d WHERE NOT exceeded
    ), detail_rows AS MATERIALIZED (${detailRows}), output_size AS (
      SELECT COALESCE(SUM(length(CAST(id AS BLOB)) + length(CAST(amount AS BLOB))),0) > ${previewServiceBytes} AS exceeded
      FROM detail_rows
    )
    SELECT d.* FROM output_size CROSS JOIN detail_rows d WHERE NOT exceeded
    UNION ALL SELECT 0,NULL,NULL,NULL FROM input_size,output_size WHERE input_size.exceeded OR output_size.exceeded`;
  const {results} = await db.prepare(`
    WITH receipts AS (
      SELECT CAST(key AS INTEGER) AS position,value ->> '$[0]' AS start,value ->> '$[1]' AS end,
        value ->> '$[2]' AS currency,value ->> '$[3]' AS receipt,value ->> '$[4]' AS source_key FROM json_each(?1)
    ), matched AS MATERIALIZED (
      SELECT d.*,s.observed_at IS NOT NULL AS saved,s.details
      FROM receipts d LEFT JOIN oci_cost_detail_receipts s ON s.connection_id = ?2
        AND s.source_record_key = d.source_key AND s.observed_at = d.receipt
    )
    ${servicesOnly ? boundedServices : detailRows}
  `).bind(JSON.stringify(receipts.map(({chargeStart,chargeEnd,currency,observedAt,sourceRecordKey}) =>
    [chargeStart,chargeEnd,currency,observedAt,sourceRecordKey])),connectionId).all<OciDetailRow>();
  if (results.length > limit) return null;

  const byPosition = new Map<number, Map<string, OciCostDetail | null>>();
  for (const {position,id,kind,amount} of results) {
    if (id === null) return null;
    const entries = byPosition.get(position) ?? new Map<string,OciCostDetail | null>();
    const key = kind + ':' + id;
    const previous = entries.get(key);
    if (previous === undefined) entries.set(key,{kind,id,amount,label:dimensionLabel(id)});
    else if (previous?.amount !== amount) entries.set(key,null);
    byPosition.set(position,entries);
  }
  return receipts.map((_,index) => {
    const entries = [...(byPosition.get(index)?.values() ?? [])];
    // A disputed legacy service prevents treating a partially identified day as complete.
    if (servicesOnly && entries.includes(null)) return [];
    return entries.filter(entry => entry !== null);
  });
}

/** Read all receipt fingerprints and their candidate-matched amounts from one SQLite snapshot. */
export async function loadOciScheduledCostDetails(db: D1Database, connectionId: string,
  receipts: readonly DailyCostReading[], candidatePosition: number, candidateLimit: number) {
  type Result = {position:number; saved:number | null; candidate:number | null;
    kind:OciCostDetail['kind'] | null; id:string | null; amount:string | null};
  const {results} = await db.prepare(`
    WITH receipts AS MATERIALIZED (
      SELECT CAST(r.key AS INTEGER) AS position,r.value ->> '$[0]' AS source_key,r.value ->> '$[1]' AS receipt,
        s.observed_at IS NOT NULL AS saved,json_array_length(s.details) AS size
      FROM json_each(?1) r LEFT JOIN oci_cost_detail_receipts s
        ON s.connection_id = ?2 AND s.source_record_key = r.value ->> '$[0]' AND s.observed_at = r.value ->> '$[1]'
    ), eligible AS (
      SELECT COUNT(*) FROM receipts HAVING SUM(size) <= ${detailLimit} AND MAX(CASE WHEN position = ?3 THEN size END) BETWEEN 1 AND ?4
        AND COUNT(CASE WHEN saved AND size IS NULL THEN 1 END) = 0 AND COUNT(CASE WHEN size > 0 THEN 1 END) > ?5
    ), candidates AS MATERIALIZED (
      SELECT j.key AS candidate,j.value ->> '$[0]' AS kind,j.value ->> '$[1]' AS id,j.value ->> '$[2]' AS amount
      FROM eligible CROSS JOIN receipts r CROSS JOIN oci_cost_detail_receipts s
        ON s.connection_id = ?2 AND s.source_record_key = r.source_key AND s.observed_at = r.receipt
      CROSS JOIN json_each(s.details) j WHERE r.position = ?3
    )
    SELECT position,saved,NULL AS candidate,NULL AS kind,NULL AS id,NULL AS amount FROM receipts
    UNION ALL SELECT ?3,NULL,candidate,kind,id,amount FROM candidates
    UNION ALL SELECT r.position,NULL,c.candidate,NULL,NULL,j.value ->> '$[2]'
      FROM receipts r CROSS JOIN oci_cost_detail_receipts s CROSS JOIN json_each(s.details) j
      JOIN candidates c ON c.id = j.value ->> '$[1]' AND c.kind = j.value ->> '$[0]'
      WHERE EXISTS (SELECT 1 FROM candidates) AND r.position <> ?3 AND s.connection_id = ?2
        AND s.source_record_key = r.source_key AND s.observed_at = r.receipt
  `).bind(JSON.stringify(receipts.map(r => [r.sourceRecordKey,r.observedAt])),connectionId,candidatePosition,
    candidateLimit,minimumBaselineDays).all<Result>();
  const candidates = new Map<number,{kind:OciCostDetail['kind'];id:string;label:string}>();
  const stored = new Set<number>();
  for (const row of results) {
    if (row.saved) stored.add(row.position);
    if (row.id !== null) candidates.set(row.candidate!,{kind:row.kind!,id:row.id,label:dimensionLabel(row.id)});
  }
  if (!candidates.size) return null;
  const days = receipts.map(r => ({date:r.date,rows:[] as OciCostDetail[]}));
  for (const row of results) {
    if (row.candidate !== null) days[row.position]!.rows.push({...candidates.get(row.candidate)!,amount:row.amount!});
  }
  return {days,receipts:receipts.map((r,i):[string,string,boolean] => [r.sourceRecordKey,r.observedAt,stored.has(i)])};
}
