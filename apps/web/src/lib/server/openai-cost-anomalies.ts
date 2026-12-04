import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import { loadDailyCostEvidence, type DailyCostReading } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';

const dayMilliseconds = 86_400_000;
export const openAIAnomalyLookbackDays = 28;
export const openAIAnomalyCurrencyLimit = 16;
const source = utcDailyReportedCostSources.openai;
const validAmount = /^-?\d+(?:\.\d+)?$/;

export interface OpenAICostAnomalySeries {
  receiptState: 'available' | 'adjustment' | 'early' | 'unavailable';
  observedAt: string | null;
  readings: Array<{ date: string; amount: string; observedAt: string }>;
  assessment: DailyCostAnomaly;
}

export interface OpenAICostAnomalyReport {
  provider: 'openai';
  basis: 'reported_cost';
  date: string;
  sourceRef: string;
  state: 'assessed' | 'unavailable' | 'no_connection' | 'ambiguous_scope' | 'too_many';
  connection: { id: string; label: string } | null;
  series: OpenAICostAnomalySeries[];
}

export function openAICostAnomalyDate(value: unknown, now: Date) {
  if (!Number.isFinite(now.getTime())) return null;
  const latest = new Date(now.getTime() - (source.maturityDays + 1) * dayMilliseconds).toISOString().slice(0,10);
  const date = value === undefined ? latest : value;
  return historyDate(date) && date >= '0000-01-29' && date <= latest ? date : null;
}

export type OpenAIAnomalyReading = Pick<DailyCostReading,'date'|'amount'|'observedAt'|'chargeEnd'>;

function validReading(row: OpenAIAnomalyReading) {
  return historyDate(row.date) && Number.isFinite(Date.parse(row.observedAt)) &&
    row.amount.length <= 228 && validAmount.test(row.amount);
}

function oldEnough(row: OpenAIAnomalyReading) {
  return Date.parse(row.observedAt) >= Date.parse(row.chargeEnd) + source.maturityDays * dayMilliseconds;
}

export function assessOpenAICurrency(date:string,currency:string,rows:readonly OpenAIAnomalyReading[],
  {minimumAbsoluteIncrease,minimumRelativeIncreaseBps}:DailyCostAnomalyThresholds):OpenAICostAnomalySeries {
  const group = rows.filter(validReading);
  const candidate = group.find(row=>row.date===date);
  const readings = group.filter(oldEnough).map(({date,amount,observedAt})=>({date,amount,observedAt}));
  const assessment = evaluateDailyCostAnomaly({
    date, currency, samples: readings, minimumAbsoluteIncrease, minimumRelativeIncreaseBps
  });
  const receiptState = !candidate ? 'unavailable' : !oldEnough(candidate) ? 'early'
    : assessment.reason === 'excluded_adjustment' ? 'adjustment' : 'available';
  return {receiptState,observedAt:candidate?.observedAt ?? null,readings,assessment};
}

export async function loadOpenAICostAnomalies(db: D1Database, now: Date, selection: {
  connectionId?: string; date?: string;
} = {}): Promise<OpenAICostAnomalyReport> {
  const date = openAICostAnomalyDate(selection.date,now);
  if (!date) throw new RangeError('invalid_date');
  const day = Date.parse(date);
  const start = new Date(day - openAIAnomalyLookbackDays*dayMilliseconds).toISOString().slice(0,10);
  const end = new Date(day + dayMilliseconds).toISOString().slice(0,10);
  const { state, connection, currencies, rows } = await loadDailyCostEvidence(db, {
    provider: 'openai', start, end, observedThrough: now.toISOString(), connectionId: selection.connectionId
  });
  const base = { provider: 'openai', basis: 'reported_cost', date, sourceRef: source.sourceRef, connection } as const;
  if (state !== 'ready') return { ...base, state, series: [] };
  if (!currencies.length) return { ...base, state: 'unavailable', series: [] };
  if (currencies.length > openAIAnomalyCurrencyLimit) return { ...base, state: 'too_many', series: [] };
  const rules = new Map((await loadCostAnomalyThresholds(db,currencies)).map(rule=>[rule.currency,rule]));
  const byCurrency = Map.groupBy(rows,row=>row.currency);
  const series = currencies.map((currency): OpenAICostAnomalySeries => {
    const group = byCurrency.get(currency) ?? [];
    return assessOpenAICurrency(date,currency,group,rules.get(currency) ?? defaultCostAnomalyThresholds);
  });
  return {...base,state:'assessed',series};
}
