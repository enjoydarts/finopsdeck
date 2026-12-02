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
  /** Unique in-window dates with a single valid observation in the forecast currency. */
  observedDays: number;
  /** Period totals if every remaining day's variable cost equals the observed minimum or maximum. */
  scenarioRange: { low: Money; high: Money } | null;
  /** Retrospective one-day variable-cost error after at least three earlier complete days. */
  backtest: { scoredDays: number; meanAbsoluteError: Money } | null;
}

export function forecastCost(input: ForecastInput): Forecast {
  const start = dateDay(input.periodStart);
  const end = dateDay(input.periodEnd);
  const through = dateDay(input.observedThrough);
  if (end <= start || through < start || through > end) throw new RangeError('invalid_period');
  const fixed = money(input.fixed);
  const elapsed = through - start;
  let reason: Forecast['reason'] | null = elapsed < 3 ? 'insufficient_days'
    : input.days.length !== elapsed ? 'incomplete_history' : null;
  const amounts = new Map<number, string | null>();
  for (const day of input.days) {
    try {
      const dayIndex = dateDay(day.date);
      if (dayIndex < start || dayIndex >= through) {
        reason ??= 'incomplete_history';
        continue;
      }
      if (amounts.has(dayIndex)) {
        amounts.set(dayIndex, null);
        reason ??= 'incomplete_history';
        continue;
      }
      amounts.set(dayIndex, null);
      const charge = money(day.variable);
      if (charge.currency === fixed.currency) amounts.set(dayIndex, charge.amount);
      else reason ??= 'mixed_currencies';
    } catch (error) {
      // An already unavailable projection can still count the other valid days.
      if (!reason || !(error instanceof RangeError)) throw error;
    }
  }
  if (reason) {
    const observedDays = [...amounts.values()].filter(amount => amount !== null).length;
    return { forecast:null, quality:'unavailable', reason, observedDays, scenarioRange:null, backtest:null };
  }

  let variable = '0';
  let min = amounts.get(start)!;
  let max = min;
  let totalError = '0';
  for (let i = 0; i < elapsed; i++) {
    const actual = amounts.get(start + i)!;
    if (i >= 3) {
      // Score the same rounded prediction that the model could have issued on the previous day.
      const predicted = forecastRatio(variable, 1, i);
      const error = subtractDecimal(actual, predicted);
      totalError = addDecimal(totalError, error.startsWith('-') ? error.slice(1) : error);
    }
    variable = addDecimal(variable, actual);
    if (subtractDecimal(actual, min).startsWith('-')) min = actual;
    if (subtractDecimal(max, actual).startsWith('-')) max = actual;
  }
  const inCurrency = (amount: string): Money => ({ amount, currency:fixed.currency });
  const subtotal = addDecimal(variable, fixed.amount);
  const remaining = String(end - through);
  const scenario = (daily: string) => inCurrency(addDecimal(subtotal, multiplyDecimal(daily, remaining)));
  const scoredDays = elapsed - 3;
  return {
    forecast:inCurrency(addDecimal(forecastRatio(variable, end - start, elapsed), fixed.amount)),
    quality:'forecast', reason:'projected', observedDays:elapsed,
    scenarioRange:{ low:scenario(min), high:scenario(max) },
    backtest:scoredDays ? { scoredDays, meanAbsoluteError:inCurrency(forecastRatio(totalError, 1, scoredDays)) } : null
  };
}
