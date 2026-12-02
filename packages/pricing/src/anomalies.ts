import { addDecimal, multiplyDecimal, shareBps, subtractDecimal } from './decimal.ts';

export interface DailyCostSample {
  date: string;
  /** Exact native-currency amount or null for an unavailable or ineligible reading. */
  amount: string | null;
}

export interface DailyCostAnomalyThresholds {
  minimumAbsoluteIncrease: string;
  minimumRelativeIncreaseBps: number;
}

export interface DailyCostAnomalyInput extends DailyCostAnomalyThresholds {
  /** Closed UTC charge date in YYYY-MM-DD form. */
  date: string;
  currency: string;
  /** One comparable canonical revision per UTC date. The caller resolves currency, scope, and provenance. */
  samples: readonly DailyCostSample[];
}

export interface DailyCostAnomaly {
  kind: 'normal' | 'unavailable' | 'new_spend' | 'spike' | 'sustained_increase';
  reason: 'within_thresholds' | 'missing_candidate' | 'excluded_adjustment' | 'insufficient_baseline'
    | 'zero_baseline' | 'thresholds_exceeded' | 'consecutive_increases';
  date: string;
  currency: string;
  /** Exact native amount and integer basis points used for this assessment. */
  thresholds: DailyCostAnomalyThresholds;
  observed: string | null;
  /** Median of comparable baseline amounts. */
  expected: string | null;
  delta: string | null;
  /** Median absolute deviation from the expected amount. */
  mad: string | null;
  /** The end is exclusive. Missing or ineligible dates are omitted from usableDays. */
  baseline: { start: string; end: string; usableDays: number };
  /** Observed amounts supporting an anomaly in chronological order. */
  evidence: ReadonlyArray<{ date: string; amount: string }>;
}

const dayMilliseconds = 86_400_000;
const lookbackDays = 28;
export const minimumBaselineDays = 7;

function utcDate(day: number): string {
  return new Date(day * dayMilliseconds).toISOString().split('T')[0]!;
}

function dayNumber(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError('invalid_date');
  const timestamp = Date.parse(date + 'T00:00:00.000Z');
  const day = timestamp / dayMilliseconds;
  if (!Number.isFinite(day) || utcDate(day) !== date) throw new RangeError('invalid_date');
  return day;
}

function compare(left: string, right: string): number {
  const difference = subtractDecimal(left, right);
  return difference === '0' ? 0 : difference.startsWith('-') ? -1 : 1;
}

function median(values: readonly string[]): string {
  const ordered = values.toSorted(compare);
  const middle = Math.floor(ordered.length / 2);
  const high = ordered[middle]!;
  return ordered.length % 2 ? high : multiplyDecimal(addDecimal(ordered[middle - 1]!, high), '0.5');
}

function usable(amount: string | null | undefined): amount is string {
  return typeof amount === 'string' && !amount.startsWith('-');
}

interface Comparison {
  expected: string;
  delta: string;
  mad: string;
  exceeds: boolean;
}

function compareWithBaseline(values: readonly string[], observed: string, minimumAbsoluteIncrease: string,
  minimumRelativeIncreaseBps: number): Comparison {
  const expected = median(values);
  const delta = subtractDecimal(observed, expected);
  const mad = median(values.map((amount) => {
    const deviation = subtractDecimal(amount, expected);
    return deviation.startsWith('-') ? deviation.slice(1) : deviation;
  }));
  const exceeds = compare(delta, '0') > 0 && compare(delta, minimumAbsoluteIncrease) >= 0
    && compare(delta, shareBps(expected, minimumRelativeIncreaseBps)) >= 0
    && (mad === '0' || compare(delta, multiplyDecimal(mad, '3')) >= 0);
  return { expected, delta, mad, exceeds };
}

/**
 * Compare an eligible day with the preceding 28 UTC dates. The caller must
 * select closed days from one source, scope, monetary axis and currency, and
 * use null for known corrections, taxes and other incomparable amounts.
 * Negative adjustments and missing days never become baseline zeroes.
 * Duplicate dates must be resolved before evaluation.
 */
export function evaluateDailyCostAnomaly(input: DailyCostAnomalyInput): DailyCostAnomaly {
  const { date, currency, minimumRelativeIncreaseBps } = input;
  if (currency.length !== 3 || !/^[A-Z]{3}$/.test(currency)) throw new RangeError('invalid_currency');
  const minimumAbsoluteIncrease = addDecimal(input.minimumAbsoluteIncrease, '0');
  if (minimumAbsoluteIncrease.startsWith('-') || !Number.isSafeInteger(minimumRelativeIncreaseBps)
    || minimumRelativeIncreaseBps < 0) throw new RangeError('invalid_threshold');

  const target = dayNumber(date);
  const start = target - lookbackDays;
  const byDay = new Map<number, string | null>();
  for (const sample of input.samples) {
    const day = dayNumber(sample.date);
    if (byDay.has(day)) throw new RangeError('duplicate_daily_sample');
    byDay.set(day, sample.amount === null ? null : addDecimal(sample.amount, '0'));
  }

  const observed = byDay.get(target) ?? null;
  const precedingAmounts = Array.from({ length: lookbackDays }, (_, offset) => byDay.get(start + offset));
  const baseline = precedingAmounts.filter(usable);
  const base = { date, currency, observed, thresholds: { minimumAbsoluteIncrease, minimumRelativeIncreaseBps } };
  const describedBaseline = (end: number, usableDays: number) => ({ start: utcDate(start), end: utcDate(end), usableDays });
  if (!usable(observed) || baseline.length < minimumBaselineDays) return {
    ...base, kind: 'unavailable',
    reason: observed === null ? 'missing_candidate' : !usable(observed) ? 'excluded_adjustment' : 'insufficient_baseline',
    expected: null, delta: null, mad: null, baseline: describedBaseline(target, baseline.length), evidence: []
  };

  const { expected, delta, mad, exceeds } = compareWithBaseline(baseline, observed, minimumAbsoluteIncrease, minimumRelativeIncreaseBps);
  const daily = { ...base, expected, delta, mad, baseline: describedBaseline(target, baseline.length) };
  const candidate = { date, amount: observed };
  if (exceeds && baseline.every((amount) => amount === '0')) {
    return { ...daily, kind: 'new_spend', reason: 'zero_baseline', evidence: [candidate] };
  }

  // Compare the entire run to a fixed pre-run baseline within the target day’s lookback.
  // Only the final day has to pass all gates so that a gradual rise can be detected.
  const first = byDay.get(target - 2);
  const second = byDay.get(target - 1);
  const earlier = precedingAmounts.slice(0, -2).filter(usable);
  if (usable(first) && usable(second) && earlier.length >= minimumBaselineDays
    && compare(first, second) <= 0 && compare(second, observed) <= 0) {
    const run = compareWithBaseline(earlier, observed, minimumAbsoluteIncrease, minimumRelativeIncreaseBps);
    if (run.exceeds && compare(first, run.expected) > 0) return {
      ...base, kind: 'sustained_increase', reason: 'consecutive_increases',
      expected: run.expected, delta: run.delta, mad: run.mad,
      baseline: describedBaseline(target - 2, earlier.length),
      evidence: [{ date: utcDate(target - 2), amount: first }, { date: utcDate(target - 1), amount: second }, candidate]
    };
  }

  return exceeds
    ? { ...daily, kind: 'spike', reason: 'thresholds_exceeded', evidence: [candidate] }
    : { ...daily, kind: 'normal', reason: 'within_thresholds', evidence: [] };
}
