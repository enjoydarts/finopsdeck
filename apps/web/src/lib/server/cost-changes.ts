import { compareCostChanges, getCostChangeWindows, type CostChangePeriod } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { loadDailyCostEvidence, loadOciCostDetails, type DailyCostReading } from './daily-cost-evidence.ts';
import { addDisplayConversions } from './fx.ts';
export const costChangeProviders = ['oci','anthropic'] as const;
export { costChangePeriods } from '../../../../../packages/pricing/src/cost-changes.ts';
type Provider = typeof costChangeProviders[number];
type State = 'no_connection' | 'ambiguous_scope' | 'unavailable' | 'ready' | 'too_many';
const dayMilliseconds = 86_400_000;
const comparisonBytesLimit = 64 * 1024;
const maximumRateAgeDays = 7;
// MCP represents this report as both JSON text and structured content.
const reportFits = (report: unknown) => new TextEncoder().encode(JSON.stringify(report)).byteLength <= comparisonBytesLimit;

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

  const evidence = await loadDailyCostEvidence(db,{
    provider,start:windows.previous.start,end:windows.current.end,observedThrough:now.toISOString(),
    exclude:{start:windows.previous.end,end:windows.current.start},includeProjects:true
  });
  if (evidence.state !== 'ready') return empty(evidence.state,evidence.connection);
  const {rows,connection} = evidence;
  const {comparisons,gaps} = compareCostChanges(windows,rows);
  const observedCurrencies = new Set(rows.map(row => row.currency));
  const absentCurrencies = evidence.currencies.filter(currency => !observedCurrencies.has(currency));
  let report = {
    provider,period,windows,connection,state:comparisons.length ? 'ready' as const : 'unavailable' as const,
    comparisons,gaps:[...gaps,...absentCurrencies.map(currency => ({currency,currentObservedDays:0,previousObservedDays:0}))]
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

async function compareExchangeRates(db: D1Database, rows: DailyCostReading[], native: NativeComparison[],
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

async function addOciBreakdown(db: D1Database, connectionId: string, rows: DailyCostReading[], currencies: Set<string>) {
  const comparable = rows.filter(row => currencies.has(row.currency));
  const details = await loadOciCostDetails(db,connectionId,comparable);
  if (!details) return null;
  const dimensions = comparable.map((row,index) => {
    const detail = details[index]!;
    return {...row,services:detail.filter(item => item.kind === 'service'),resources:detail.filter(item => item.kind === 'resource')};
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
