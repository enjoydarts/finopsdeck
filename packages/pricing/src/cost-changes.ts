import { allocateMoney, addDecimal, subtractDecimal, type Weight } from './index.ts';
import { divideDecimal } from './decimal.ts';

export const costChangePeriods = ['day', 'week', 'monthToDate', 'month'] as const;
export type CostChangePeriod = typeof costChangePeriods[number];
type Window = { start: string; end: string };
export type CostChangeWindows = { current: Window; previous: Window };
type Component = { id: string; label: string; amount: string };
interface NativeCostReading {
  date: string;
  currency: string;
  amount: string;
}
export interface CostChangeReading extends NativeCostReading {
  projects: readonly (Weight & { projectName: string })[];
  services?: readonly Component[];
  resources?: readonly Component[];
}

const day = 86_400_000;
const isoDate = (time: number) => new Date(time).toISOString().slice(0, 10);
const windowOf = (start: number, end: number): Window => ({ start: isoDate(start), end: isoDate(end) });

/** The exclusive cutoff is a UTC day. Month-to-date stays in the current UTC month despite reporting lag. */
export function getCostChangeWindows(period: CostChangePeriod, now: Date, reportingLagDays = 0): CostChangeWindows | null {
  const time = now.getTime();
  if (!Number.isFinite(time) || !Number.isSafeInteger(reportingLagDays) || reportingLagDays < 0) return null;
  const today = Math.floor(time / day) * day;
  const end = today - reportingLagDays * day;
  if (period === 'day' || period === 'week') {
    const length = period === 'day' ? day : 7 * day;
    const start = end - length;
    return { current: windowOf(start, end), previous: windowOf(start - length, start) };
  }
  const month = new Date(period === 'monthToDate' ? today : end);
  const start = month.setUTCDate(1);
  const previous = month.setUTCMonth(month.getUTCMonth() - 1);
  if (period === 'month') {
    const earlier = month.setUTCMonth(month.getUTCMonth() - 1);
    return { current: windowOf(previous, start), previous: windowOf(earlier, previous) };
  }
  const elapsed = Math.min(end - start, start - previous);
  return elapsed > 0 ? { current: windowOf(start, start + elapsed), previous: windowOf(previous, previous + elapsed) } : null;
}

type Side = keyof CostChangeWindows;
type Totals = Record<Side, string>;
type Change = Totals & { delta: string };
type Dimension = { items: (Change & { id: string; label: string })[]; residual: Change };
type Comparison = Change & { currency: string; projects: Dimension; services: Dimension; resources: Dimension };
type Gap = { currency: string; currentObservedDays: number; previousObservedDays: number };

const change = ({ current, previous }: Totals): Change => ({ current, previous, delta: subtractDecimal(current, previous) });
const emptyTotals = (): Totals => ({ current: '0', previous: '0' });

function breakdown(readings: readonly CostChangeReading[], sides: ReadonlyMap<string, Side>, total: Totals,
  components: (reading: CostChangeReading) => readonly Component[]): Dimension {
  const items = new Map<string, Totals & { id: string; label: string }>();
  const residual = { ...total };
  // Readings are in charge-date order, so the newest observed name wins.
  for (const reading of readings) {
    const side = sides.get(reading.date)!;
    for (const { id, label, amount } of components(reading)) {
      const item = items.get(id) ?? { id, label, ...emptyTotals() };
      item.label = label;
      item[side] = addDecimal(item[side], amount);
      items.set(id, item);
      residual[side] = subtractDecimal(residual[side], amount);
    }
  }
  return {
    items: [...items.keys()].sort().map(id => {
      const item = items.get(id)!;
      return { id, label: item.label, ...change(item) };
    }),
    residual: change(residual)
  };
}

function projectShares(reading: CostChangeReading): Component[] {
  const { projects } = allocateMoney({ currency: reading.currency, amount: reading.amount }, reading.projects);
  return projects.map((project, index) => ({
    id: project.projectId, label: reading.projects[index]!.projectName, amount: project.amount
  }));
}

function comparableCosts<Reading extends NativeCostReading>(windows: CostChangeWindows, readings: readonly Reading[]) {
  const complete: { currency: string; total: Totals; readings: Reading[] }[] = [];
  const gaps: Gap[] = [];
  const sides = new Map<string, Side>();
  const expected = { previous: 0, current: 0 };
  for (const side of ['previous', 'current'] as const) {
    const { start, end } = windows[side];
    for (let time = Date.parse(start); time < Date.parse(end); time += day) {
      sides.set(isoDate(time), side);
      expected[side]++;
    }
  }
  const currencies = Map.groupBy(readings.filter(row => sides.has(row.date)), row => row.currency);
  for (const currency of [...currencies.keys()].sort()) {
    const byDate = Map.groupBy(currencies.get(currency)!, row => row.date);
    const usable = [...byDate.values()].filter(rows => rows.length === 1).map(rows => rows[0]!);
    const currentObservedDays = usable.filter(row => sides.get(row.date) === 'current').length;
    const previousObservedDays = usable.length - currentObservedDays;
    if (currentObservedDays !== expected.current || previousObservedDays !== expected.previous) {
      gaps.push({ currency, currentObservedDays, previousObservedDays });
      continue;
    }
    usable.sort((a, b) => a.date.localeCompare(b.date));
    const total = emptyTotals();
    for (const row of usable) {
      const side = sides.get(row.date)!;
      total[side] = addDecimal(total[side], row.amount);
    }
    complete.push({ currency, total, readings: usable });
  }
  return { complete, gaps, sides };
}

/** Compare a single canonical account and monetary axis, retaining each original currency separately. */
export function compareCostChanges(windows: CostChangeWindows, readings: readonly CostChangeReading[]) {
  const { complete, gaps, sides } = comparableCosts(windows, readings);
  const comparisons: Comparison[] = complete.map(({ currency, total, readings }) => ({
    currency, ...change(total),
    projects: breakdown(readings, sides, total, projectShares),
    services: breakdown(readings, sides, total, row => row.services ?? []),
    resources: breakdown(readings, sides, total, row => row.resources ?? [])
  }));
  return { comparisons, gaps };
}

export function compareNativeCostChanges(windows: CostChangeWindows, readings: readonly NativeCostReading[]) {
  const { complete, gaps } = comparableCosts(windows, readings);
  const comparisons = complete.map(({ currency, total, readings }) => {
    const totals = change(total);
    return {
      currency, ...totals,
      relativeChange: totals.previous === '0' || totals.previous.startsWith('-')
        // Four ratio decimals equal the dashboard's two percentage decimals. Round from the exact operands once.
        ? null : divideDecimal(totals.delta, totals.previous, 4),
      samples: readings.map(({ date, amount }) => ({ date, amount }))
    };
  });
  return { comparisons, gaps };
}
