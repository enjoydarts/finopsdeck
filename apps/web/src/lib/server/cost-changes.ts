import { compareCostChanges, getCostChangeWindows, type CostChangePeriod, type CostChangeReading } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { anthropicAnalyticsCostRef, ociCostAnalysisRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { addDisplayConversions } from './fx.ts';
import { projectRulesAt } from './project-history.ts';

export const costChangeProviders = ['oci','anthropic'] as const;
export { costChangePeriods } from '../../../../../packages/pricing/src/cost-changes.ts';
type Provider = typeof costChangeProviders[number];
type State = 'no_connection' | 'ambiguous_scope' | 'unavailable' | 'ready' | 'too_many';
const dayMilliseconds = 86_400_000;
const reportLimit = 512;
const detailLimit = 2500;
const projectRulesLimit = 128;
const comparisonBytesLimit = 64 * 1024;
const maximumRateAgeDays = 7;
const midnight = (date: string) => date + 'T00:00:00.000Z';
// MCP represents this report as both JSON text and structured content.
const reportFits = (report: unknown) => new TextEncoder().encode(JSON.stringify(report)).byteLength <= comparisonBytesLimit;

interface LedgerRow {
  accountCount: number;
  connectionId: string | null;
  connectionLabel: string | null;
  billingAccountKey: string | null;
  date: string | null;
  currency: string | null;
  amount: string | null;
  observedAt: string | null;
  chargeStart: string | null;
  chargeEnd: string | null;
  rules: string;
}

interface AcceptedReading extends CostChangeReading {
  observedAt: string;
  chargeStart: string;
  chargeEnd: string;
}

type NativeComparison = ReturnType<typeof compareCostChanges>['comparisons'][number];
type ExchangeRateEvidence = { date: string; rateDate: string; rate: string; source: string };
type ExchangeComparison = { currency: string } & (
  { state: 'missing_rate'; missingDates: string[] } |
  { state: 'ready'; current: string; previous: string; delta: string; constantRateDelta: string; fxEffect: string;
    referenceDate: string; rates: ExchangeRateEvidence[] }
);

interface ExchangeReport {
  currency: string;
  state: 'ready' | 'too_many';
  comparisons: ExchangeComparison[];
}

export async function loadCostChanges(db: D1Database, options: {
  provider: Provider; period: CostChangePeriod; now?: Date; displayCurrency?: string;
}) {
  const {provider,period,now = new Date(),displayCurrency} = options;
  const oci = provider === 'oci';
  // OCI says reports can take up to 48 hours to appear. Close a comparison at
  // the latest UTC boundary old enough for that reporting schedule.
  const windows = getCostChangeWindows(period,new Date(now.getTime() - (oci ? 2 * dayMilliseconds : 0)));
  const requestedFx: ExchangeReport | undefined = displayCurrency ? {currency:displayCurrency,state:'ready',comparisons:[]} : undefined;
  const empty = (state: State, connection: {id:string;label:string} | null = null) =>
    ({provider,period,windows,state,connection,comparisons:[],gaps:[],fx:requestedFx});
  if (!windows) return empty('unavailable');

  const sourceRef = oci ? ociCostAnalysisRef : anthropicAnalyticsCostRef;
  const reportGate = oci
    ? `m.billing_account_key IS NOT NULL
      AND strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_end,'+2 days') <= m.observed_at
      AND m.observed_at = MAX(m.observed_at) OVER (PARTITION BY m.charge_period_start)`
    : "m.source_revision BETWEEN m.charge_period_end AND m.observed_at";
  const revisionOrder = oci ? 'm.observed_at DESC' : 'COALESCE(m.source_revision,m.observed_at) DESC,m.observed_at DESC';

  // Rank before checking the report's eligibility. A newer unavailable
  // revision must not revive an older eligible amount for the same date.
  const {results} = await db.prepare(`
    WITH accounts AS (SELECT id,label FROM connections WHERE provider_id = ?1 ORDER BY id LIMIT 2),
    scope AS (SELECT count(*) AS count,MIN(id) AS id FROM accounts),
    ranked AS (
      SELECT m.connection_id,m.billing_account_key,m.billing_currency,m.observed_at,m.charge_period_start,m.charge_period_end,
        strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_end,'-0.001 seconds') AS cutoff,
        CASE WHEN m.mapping_version = ?2 AND m.source_ref = ?3 AND m.completeness = 'complete'
          AND m.billed_cost IS NULL AND ${reportGate} THEN m.reported_cost END AS amount,
        DENSE_RANK() OVER (PARTITION BY m.billing_currency,m.charge_period_start ORDER BY ${revisionOrder}) AS revision
      FROM scope s CROSS JOIN cost_records m INDEXED BY cost_records_scope
      WHERE s.count = 1 AND m.connection_id = s.id AND m.resource_id IS NULL
        AND m.metric_id = ?4 AND m.source_type = 'provider_api' AND m.scope = 'account' AND m.grain = 'daily'
        AND m.billing_currency GLOB '[A-Z][A-Z][A-Z]' ${oci ? '' : "AND m.billing_currency = 'USD'"}
        AND m.observed_at BETWEEN ?5 AND ?6
        AND m.charge_period_start >= ?5 AND m.charge_period_start < ?7
        AND (m.charge_period_start < ?8 OR m.charge_period_start >= ?9)
        AND substr(m.charge_period_start,11) = 'T00:00:00.000Z'
        AND m.charge_period_end = strftime('%Y-%m-%dT%H:%M:%fZ',m.charge_period_start,'+1 day')
        AND m.charge_period_end <= m.observed_at
    )
    SELECT s.count AS accountCount,a.id AS connectionId,a.label AS connectionLabel,r.billing_account_key AS billingAccountKey,
      substr(r.charge_period_start,1,10) AS date,r.billing_currency AS currency,r.amount,r.observed_at AS observedAt,
      r.charge_period_start AS chargeStart,r.charge_period_end AS chargeEnd,
      CASE WHEN r.amount IS NOT NULL THEN ${projectRulesAt('r.connection_id','r.cutoff',projectRulesLimit + 1)} ELSE '[]' END AS rules
    FROM scope s LEFT JOIN accounts a ON a.id = s.id AND s.count = 1
      LEFT JOIN ranked r ON r.revision = 1
    ORDER BY r.charge_period_start,r.billing_currency LIMIT ${reportLimit + 1}
  `).bind(provider,provider + '/1',sourceRef,provider + '.daily_cost',midnight(windows.previous.start),now.toISOString(),
    midnight(windows.current.end),midnight(windows.previous.end),midnight(windows.current.start)).all<LedgerRow>();

  const account = results[0]!;
  if (account.accountCount === 0) return empty('no_connection');
  if (account.accountCount !== 1 || oci && new Set(results.flatMap(row => row.billingAccountKey ? [row.billingAccountKey] : [])).size > 1) {
    return empty('ambiguous_scope');
  }
  const connection = {id:account.connectionId!,label:account.connectionLabel!};
  if (results.length > reportLimit) return empty('too_many',connection);

  const byDay = Map.groupBy(results,row => JSON.stringify([row.date,row.currency]));
  const rows: AcceptedReading[] = [...byDay.values()].flatMap(([row,duplicate]) => !row || duplicate || row.amount === null ? [] : [{
    date:row.date!,currency:row.currency!,amount:row.amount,projects:JSON.parse(row.rules),
    chargeStart:row.chargeStart!,chargeEnd:row.chargeEnd!,observedAt:row.observedAt!
  }]);
  if (rows.some(row => row.projects.length > projectRulesLimit)) return empty('too_many',connection);
  const {comparisons,gaps} = compareCostChanges(windows,rows);
  const observedCurrencies = new Set(rows.map(row => row.currency));
  const absentCurrencies = new Set(results.flatMap(row => row.currency && !observedCurrencies.has(row.currency) ? [row.currency] : []));
  let report = {
    provider,period,windows,connection,state:comparisons.length ? 'ready' as const : 'unavailable' as const,
    comparisons,gaps:[...gaps,...[...absentCurrencies].map(currency => ({currency,currentObservedDays:0,previousObservedDays:0}))]
      .sort((a,b) => a.currency.localeCompare(b.currency)),
    fx: undefined as ExchangeReport | undefined
  };
  if (!reportFits(report)) return empty('too_many',connection);
  if (oci && comparisons.length) {
    const currencies = new Set(comparisons.map(row => row.currency));
    const enriched = await addOciBreakdown(db,connection.id,rows,currencies);
    if (enriched) {
      const detailReport = {...report,comparisons:compareCostChanges(windows,enriched).comparisons};
      if (reportFits(detailReport)) report = detailReport;
    }
  }
  if (!requestedFx) return report;
  const exceeded = {...report,fx:{...requestedFx,state:'too_many' as const}};
  // Reserve room for the status before reading rates. Preserve dimension data
  // even when its size leaves no room for the optional exchange comparison.
  if (!reportFits(exceeded)) return report;
  const inDisplayCurrency = {...report,fx:{
    ...requestedFx,
    comparisons:await compareExchangeRates(db,rows,comparisons,requestedFx.currency,windows.previous.end,now)
  }};
  return reportFits(inDisplayCurrency) ? inDisplayCurrency : exceeded;
}

async function compareExchangeRates(db: D1Database, rows: AcceptedReading[], native: NativeComparison[],
  target: string, previousEnd: string, now: Date): Promise<ExchangeComparison[]> {
  const comparable = native.filter(row => row.currency !== target);
  const currencies = new Set(comparable.map(row => row.currency));
  const points = rows.filter(row => currencies.has(row.currency))
    .map(row => ({ ...row, value:row.amount, periodEnd:row.chargeEnd }));
  const converted = await addDisplayConversions(db,points,target,{now,maximumRateAgeDays});
  const byCurrency = Map.groupBy(converted,row => row.currency);

  return comparable.map(({currency,delta}) => {
    const rates: ExchangeRateEvidence[] = [];
    const missingDates: string[] = [];
    let current = '0';
    let previous = '0';
    for (const {date,displayConversion} of byCurrency.get(currency) ?? []) {
      const rate = displayConversion?.rate;
      const convertedAmount = displayConversion?.converted?.amount;
      if (!rate || convertedAmount === undefined) {
        missingDates.push(date);
        continue;
      }
      rates.push({date,rateDate:rate.date,rate:rate.rate,source:rate.source});
      if (date < previousEnd) previous = addDecimal(previous,convertedAmount);
      else current = addDecimal(current,convertedAmount);
    }
    if (missingDates.length) return {currency,state:'missing_rate',missingDates};
    // Only complete native series reach this point. The rows are already ordered
    // by charge day, so the last previous day exists even across unequal months.
    const reference = rates.findLast(row => row.date < previousEnd)!;
    const constantRateDelta = multiplyDecimal(delta,reference.rate);
    const displayDelta = subtractDecimal(current,previous);
    return {currency,state:'ready',current,previous,delta:displayDelta,constantRateDelta,
      fxEffect:subtractDecimal(displayDelta,constantRateDelta),referenceDate:reference.date,rates};
  });
}

interface OciDimension {
  position: number;
  id: string;
  amount: string;
  kind: 'service' | 'resource';
}

function dimensionLabel(id: string) {
  const value = id.slice(id.indexOf('/') + 1);
  try { return decodeURIComponent(value); }
  catch { return value; }
}

async function addOciBreakdown(db: D1Database, connectionId: string, rows: AcceptedReading[], currencies: Set<string>) {
  const comparable = rows.filter(row => currencies.has(row.currency));
  const {results} = await db.prepare(`
    WITH receipts AS (
      SELECT CAST(key AS INTEGER) AS position,value ->> '$[0]' AS start,value ->> '$[1]' AS end,
        value ->> '$[2]' AS currency,value ->> '$[3]' AS receipt FROM json_each(?)
    )
    SELECT d.position,m.resource_id AS id,m.value AS amount,
      CASE m.metric_id WHEN 'oci.daily_service_cost' THEN 'service' ELSE 'resource' END AS kind
    FROM receipts d CROSS JOIN observations m INDEXED BY observations_by_connection_time
    WHERE m.connection_id = ? AND m.observed_at = d.receipt AND m.currency = d.currency
      AND m.period_start = d.start AND m.period_end = d.end AND m.source = 'api' AND m.quality = 'actual'
      AND m.completeness = 'complete' AND m.coverage = 'resource' AND m.kind = 'cost' AND m.unit = 'money'
      AND ((m.metric_id = 'oci.daily_service_cost' AND m.resource_id GLOB 'service/?*') OR
        (m.metric_id = 'oci.daily_resource_cost' AND m.resource_id GLOB 'resource/?*'))
    LIMIT ${detailLimit + 1}
  `).bind(JSON.stringify(comparable.map(({chargeStart,chargeEnd,currency,observedAt}) =>
    [chargeStart,chargeEnd,currency,observedAt])),connectionId).all<OciDimension>();
  if (results.length > detailLimit) return null;

  const byPosition = Map.groupBy(results,row => row.position);
  const dimensions = comparable.map((row,index) => {
    const detail = byPosition.get(index) ?? [];
    const pick = (kind: OciDimension['kind']) => detail.filter(row => row.kind === kind)
      .map(({id,amount}) => ({id,amount,label:dimensionLabel(id)}));
    return {...row,services:pick('service'),resources:pick('resource')};
  });
  // A currency-only fallback deliberately leaves older detail readings in the
  // dashboard. Require detail on each paired date before assigning its change.
  for (const group of Map.groupBy(dimensions,row => row.currency).values()) {
    if (group.some(row => row.services.length === 0)) for (const row of group) row.services = [];
    if (group.some(row => row.resources.length === 0)) for (const row of group) row.resources = [];
  }
  // Preserve all ineligible currencies so the comparison still reports gaps.
  const byDay = new Map(dimensions.map(row => [JSON.stringify([row.date,row.currency]),row]));
  return rows.map(row => byDay.get(JSON.stringify([row.date,row.currency])) ?? row);
}
