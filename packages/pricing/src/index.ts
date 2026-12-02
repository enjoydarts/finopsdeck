import { addDecimal, forecastRatio, multiplyDecimal, shareBps, subtractDecimal } from './decimal.ts';
export { addDecimal, multiplyDecimal, subtractDecimal } from './decimal.ts';
export { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyInput, type DailyCostSample } from './anomalies.ts';

export interface Money { amount: string; currency: string }
export interface FxRate { base: string; quote: string; rate: string; date: string; source: string }
export interface Weight { projectId: string; weightBps: number }

function checkedCurrency(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) throw new RangeError('invalid_currency');
  return currency;
}

function money(value: Money): Money {
  return { amount: addDecimal(value.amount, '0'), currency: checkedCurrency(value.currency) };
}

function dateDay(date: string): number {
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new RangeError('invalid_date');
  const millis = Date.parse(date + 'T00:00:00.000Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== date) throw new RangeError('invalid_date');
  return millis / 86_400_000;
}

/** Supply distinct source records for the same reporting period and coverage. */
export function totalByCurrency(rows: readonly Money[]): Money[] {
  const totals = new Map<string, string>();
  for (const row of rows) {
    const {amount, currency} = money(row);
    totals.set(currency, addDecimal(totals.get(currency) ?? '0', amount));
  }
  return [...totals.keys()].sort().map(currency => ({ currency, amount: totals.get(currency)! }));
}

export function allocateMoney(total: Money, weights: readonly Weight[]) {
  const original = money(total);
  const seen = new Set<string>();
  let assigned = 0;
  const projects = weights.map(({projectId, weightBps}) => {
    if (typeof projectId !== 'string' || !projectId.trim() || seen.has(projectId)) throw new RangeError('invalid_project');
    if (!Number.isSafeInteger(weightBps) || weightBps < 0 || assigned + weightBps > 10_000) throw new RangeError('invalid_weight');
    seen.add(projectId);
    assigned += weightBps;
    return { projectId, currency: original.currency, amount: shareBps(original.amount, weightBps) };
  });
  return { projects, unallocated: { currency: original.currency, amount: shareBps(original.amount, 10_000 - assigned) } };
}

export interface Conversion {
  original: Money;
  converted: Money | null;
  rate: FxRate | null;
  reason: 'same_currency' | 'exact_date' | 'prior_rate' | 'missing_rate';
}

export function convertMoney(value: Money, toCurrency: string, asOfDate: string, rate?: FxRate): Conversion {
  const original = money(value);
  checkedCurrency(toCurrency);
  dateDay(asOfDate);
  if (original.currency === toCurrency) return { original, converted: {...original}, rate: null, reason:'same_currency' };
  const missing: Conversion = { original, converted:null, rate:null, reason:'missing_rate' };
  if (!rate || rate.base !== original.currency || rate.quote !== toCurrency) return missing;
  dateDay(rate.date);
  if (rate.date > asOfDate) return missing;
  const factor = addDecimal(rate.rate,'0');
  if (typeof rate.source !== 'string' || !rate.source.trim() || factor === '0' || factor.startsWith('-')) throw new RangeError('invalid_rate');
  const converted = { amount:multiplyDecimal(original.amount, factor), currency:toCurrency };
  return { original, converted, rate:{...rate,rate:factor}, reason:rate.date === asOfDate ? 'exact_date' : 'prior_rate' };
}

export interface ForecastInput {
  /** UTC dates [periodStart, periodEnd); observedThrough is the first unobserved day. */
  periodStart: string;
  periodEnd: string;
  observedThrough: string;
  /** One fully observed variable charge per UTC day. Explicit zero means confirmed zero. */
  days: readonly { date: string; variable: Money }[];
  /** Entire period's fixed fee in the same currency, excluded from all daily inputs. */
  fixed: Money;
}
export interface Forecast {
  forecast: Money | null;
  quality: 'forecast' | 'unavailable';
  reason: 'projected' | 'insufficient_days' | 'incomplete_history' | 'mixed_currencies';
}

export function forecastCost(input: ForecastInput): Forecast {
  const start = dateDay(input.periodStart);
  const end = dateDay(input.periodEnd);
  const through = dateDay(input.observedThrough);
  if (end <= start || through < start || through > end) throw new RangeError('invalid_period');
  const fixed = money(input.fixed);
  const missing = (reason: Forecast['reason']): Forecast => ({forecast:null,quality:'unavailable',reason});
  const elapsed = through - start;
  if (elapsed < 3) return missing('insufficient_days');
  if (input.days.length !== elapsed) return missing('incomplete_history');
  let variable = '0';
  const dates = new Set<string>();
  for (const day of input.days) {
    const dayIndex = dateDay(day.date);
    if (dayIndex < start || dayIndex >= through || dates.has(day.date)) return missing('incomplete_history');
    const charge = money(day.variable);
    if (charge.currency !== fixed.currency) return missing('mixed_currencies');
    dates.add(day.date);
    variable = addDecimal(variable,charge.amount);
  }
  const amount = addDecimal(forecastRatio(variable, end - start, elapsed), fixed.amount);
  return {forecast:{amount,currency:fixed.currency}, quality:'forecast', reason:'projected'};
}
