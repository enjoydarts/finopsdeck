import { formatDecimal, parseDecimal, type Decimal } from './decimal.ts';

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

function median(values: bigint[]): bigint {
  values.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const middle = Math.floor(values.length / 2);
  const high = values[middle]!;
  return values.length % 2 ? high : (values[middle - 1]! + high) / 2n;
}

function compareWithBaseline(values: bigint[], observed: bigint, absolute: bigint, relativeBps: bigint) {
  const expected = median(values);
  const delta = observed - expected;
  const mad = median(values.map(amount => amount < expected ? expected - amount : amount - expected));
  const exceeds = delta > 0n && delta >= absolute && delta * 10_000n >= expected * relativeBps && delta >= mad * 3n;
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
  const absolute = parseDecimal(input.minimumAbsoluteIncrease);
  if (absolute.coefficient < 0n || !Number.isSafeInteger(minimumRelativeIncreaseBps)
    || minimumRelativeIncreaseBps < 0) throw new RangeError('invalid_threshold');

  const target = dayNumber(date);
  const start = target - lookbackDays;
  const byDay = new Map<number, Decimal | null>();
  let inputScale = absolute.scale;
  for (const sample of input.samples) {
    const day = dayNumber(sample.date);
    if (byDay.has(day)) throw new RangeError('duplicate_daily_sample');
    const amount = sample.amount === null ? null : parseDecimal(sample.amount);
    byDay.set(day, amount);
    if (day >= start && day <= target && amount && amount.coefficient >= 0n) inputScale = Math.max(inputScale, amount.scale);
  }

  // Two spare decimal places keep both the even median and the median of its deviations exact.
  const scale = inputScale + 2;
  const align = (amount: Decimal) => amount.coefficient * (10n ** BigInt(scale - amount.scale));
  const baseline: bigint[] = [];
  for (let day = start; day < target; day++) {
    const amount = byDay.get(day);
    if (amount && amount.coefficient >= 0n) baseline.push(align(amount));
  }
  const candidateAmount = byDay.get(target);
  const observed = candidateAmount ? formatDecimal(candidateAmount.coefficient, candidateAmount.scale) : null;
  const thresholds = { minimumAbsoluteIncrease: formatDecimal(absolute.coefficient, absolute.scale), minimumRelativeIncreaseBps };
  const base = { date, currency, observed, thresholds };
  const describedBaseline = (end: number, usableDays: number) => ({ start: utcDate(start), end: utcDate(end), usableDays });
  if (!candidateAmount || candidateAmount.coefficient < 0n || baseline.length < minimumBaselineDays) return {
    ...base, kind: 'unavailable',
    reason: !candidateAmount ? 'missing_candidate' : candidateAmount.coefficient < 0n ? 'excluded_adjustment' : 'insufficient_baseline',
    expected: null, delta: null, mad: null, baseline: describedBaseline(target, baseline.length), evidence: []
  };

  const candidate = { date, amount: observed! };
  const cutoff = align(absolute);
  const relativeBps = BigInt(minimumRelativeIncreaseBps);
  const current = align(candidateAmount);
  const describe = (comparison: ReturnType<typeof compareWithBaseline>, end: number, count: number) => ({
    ...base, expected: formatDecimal(comparison.expected, scale), delta: formatDecimal(comparison.delta, scale),
    mad: formatDecimal(comparison.mad, scale), baseline: describedBaseline(end, count)
  });
  // Compare the entire run to a fixed pre-run baseline within the target day’s lookback.
  // Only the final day has to pass all gates so that a gradual rise can be detected.
  const first = byDay.get(target - 2);
  const second = byDay.get(target - 1);
  if (first && first.coefficient >= 0n && second && second.coefficient >= 0n && baseline.length >= minimumBaselineDays + 2) {
    const firstValue = baseline[baseline.length - 2]!;
    const secondValue = baseline[baseline.length - 1]!;
    if (firstValue > 0n && firstValue <= secondValue && secondValue <= current) {
      const earlier = baseline.slice(0, -2);
      const run = compareWithBaseline(earlier, current, cutoff, relativeBps);
      if (run.exceeds && firstValue > run.expected) return {
        ...describe(run, target - 2, earlier.length), kind: 'sustained_increase', reason: 'consecutive_increases',
        evidence: [{ date: utcDate(target - 2), amount: formatDecimal(firstValue, scale) },
          { date: utcDate(target - 1), amount: formatDecimal(secondValue, scale) }, candidate]
      };
    }
  }

  const comparison = compareWithBaseline(baseline, current, cutoff, relativeBps);
  const daily = describe(comparison, target, baseline.length);
  if (comparison.exceeds && baseline.every(amount => amount === 0n)) {
    return { ...daily, kind: 'new_spend', reason: 'zero_baseline', evidence: [candidate] };
  }
  return comparison.exceeds
    ? { ...daily, kind: 'spike', reason: 'thresholds_exceeded', evidence: [candidate] }
    : { ...daily, kind: 'normal', reason: 'within_thresholds', evidence: [] };
}
