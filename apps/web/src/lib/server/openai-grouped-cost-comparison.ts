import type { OpenAiCostBreakdown, OpenAiCostDay, OpenAiCostRange } from '../../../../../packages/providers/openai/cost-breakdown.ts';
import { addDecimal, divideIntegerRatio, parseDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

export type OpenAiComparisonDays = 1 | 7 | 14;

interface QuantityDrivers {
  unit: string;
  previousQuantity: string;
  currentQuantity: string;
  previousAverage: string;
  currentAverage: string;
  quantityEffect: string;
  averageCostEffect: string;
  residual: string;
}
export interface GroupChange { name: string; previous: string; current: string; delta: string; quantityDrivers?: QuantityDrivers }
interface ComparisonCurrency {
  currency: string;
  previous: string | null;
  current: string | null;
  delta: string | null;
  detailState: 'matched' | 'unreconciled' | 'incomplete_totals';
  matched: number;
  groups: GroupChange[];
  other: string | null;
  residual: string | null;
}

interface GroupedCostComparison {
  state: 'insufficient_range' | 'too_many' | 'ready';
  days: OpenAiComparisonDays;
  previous: OpenAiCostRange | null;
  current: OpenAiCostRange | null;
  series: ComparisonCurrency[];
}

const maxCurrencies = 16;
const shownGroups = 20;
type Total = { count: number; amount: string; name: string; quantity: {value: string; unit: string} | null };
type CostSlot = OpenAiCostDay | undefined;

function total(rows: CostSlot[]) {
  let sum = '0';
  for (const row of rows) {
    if (row?.total == null) return null;
    sum = addDecimal(sum, row.total);
  }
  return sum;
}

function groupTotals(rows: CostSlot[], includeQuantity: boolean) {
  const totals = new Map<string, Total>();
  for (const row of rows) {
    for (const {name,amount,model,tokenType,quantity,quantityUnit} of row?.groups ?? []) {
      if (name === null) continue;
      const key = JSON.stringify([name,model ?? null,tokenType ?? null]);
      const current = totals.get(key) ?? {name,count:0,amount:'0',quantity:null};
      if (includeQuantity && quantity !== null && quantityUnit !== null && !amount.startsWith('-') &&
          parseDecimal(quantity).coefficient > 0n && (current.count === 0 || current.quantity?.unit === quantityUnit)) {
        current.quantity = {unit:quantityUnit,value:addDecimal(current.quantity?.value ?? '0',quantity)};
      } else {
        current.quantity = null;
      }
      current.count++;
      current.amount = addDecimal(current.amount, amount);
      totals.set(key, current);
    }
  }
  return totals;
}

function alignedCoefficients(previous: string, current: string) {
  const prior = parseDecimal(previous), recent = parseDecimal(current);
  const scale = Math.max(prior.scale,recent.scale);
  return {
    prior:prior.coefficient * 10n ** BigInt(scale-prior.scale),
    recent:recent.coefficient * 10n ** BigInt(scale-recent.scale),
    units:10n ** BigInt(scale),scale
  };
}

function explainQuantityChange(prior: Total, recent: Total, delta: string): QuantityDrivers | undefined {
  if (prior.quantity === null || recent.quantity === null || prior.quantity.unit !== recent.quantity.unit) return;
  const quantity = alignedCoefficients(prior.quantity.value,recent.quantity.value);
  const cost = alignedCoefficients(prior.amount,recent.amount);
  const precision = Math.min(36,Math.max(18,cost.scale));
  const previousAverage = divideIntegerRatio(cost.prior * quantity.units,quantity.prior * cost.units,36);
  const currentAverage = divideIntegerRatio(cost.recent * quantity.units,quantity.recent * cost.units,36);
  if ((cost.prior !== 0n && previousAverage === '0') || (cost.recent !== 0n && currentAverage === '0')) return;
  const denominator = quantity.prior * cost.units;
  // Use the old average for the quantity change and the new quantity for the average change.
  // Form the ratios before rounding so a small rounded average cannot erase a large contribution.
  const quantityEffect = divideIntegerRatio((quantity.recent-quantity.prior) * cost.prior,denominator,precision);
  const averageCostEffect = divideIntegerRatio(cost.recent * quantity.prior - cost.prior * quantity.recent,denominator,precision);
  if ([previousAverage,currentAverage,quantityEffect,averageCostEffect].some(value=>value.length > 511)) return;
  return {
    unit:prior.quantity.unit,previousQuantity:prior.quantity.value,currentQuantity:recent.quantity.value,
    previousAverage,currentAverage,quantityEffect,averageCostEffect,
    residual:subtractDecimal(delta,addDecimal(quantityEffect,averageCostEffect))
  };
}

function absolute(value: string) {
  return value.startsWith('-') ? value.slice(1) : value;
}

export function compareCurrency(currency: string, before: CostSlot[], after: CostSlot[], includeQuantity: boolean): ComparisonCurrency {
  const previous = total(before);
  const current = total(after);
  const delta = previous === null || current === null ? null : subtractDecimal(current, previous);
  const base = {currency,previous,current,delta,matched:0,groups:[],other:null,residual:delta};
  if (delta === null) return {...base,detailState:'incomplete_totals'};
  if ([...before,...after].some(day=>day?.status !== 'matched')) return {...base,detailState:'unreconciled'};

  const earlier = groupTotals(before,includeQuantity);
  const later = groupTotals(after,includeQuantity);
  const groups: {change: GroupChange; prior: Total; recent: Total}[] = [];
  let explained = '0';
  for (const [key,prior] of earlier) {
    const recent = later.get(key);
    if (!recent || prior.count !== before.length || recent.count !== after.length) continue;
    const groupDelta = subtractDecimal(recent.amount, prior.amount);
    explained = addDecimal(explained, groupDelta);
    groups.push({change:{name:prior.name,previous:prior.amount,current:recent.amount,delta:groupDelta},prior,recent});
  }

  groups.sort(({change:a},{change:b})=>{
    const difference = subtractDecimal(absolute(b.delta),absolute(a.delta));
    return difference === '0' ? a.name.localeCompare(b.name) : difference.startsWith('-') ? -1 : 1;
  });
  const shown = groups.slice(0,shownGroups).map(({change,prior,recent})=>{
    const quantityDrivers = includeQuantity ? explainQuantityChange(prior,recent,change.delta) : undefined;
    return quantityDrivers ? {...change,quantityDrivers} : change;
  });
  const omitted = groups.slice(shownGroups);
  return {...base,detailState:'matched',matched:groups.length,groups:shown,
    other:omitted.length ? omitted.reduce((sum,{change})=>addDecimal(sum,change.delta),'0') : null,
    residual:subtractDecimal(delta,explained)};
}

/** Compares adjacent, equally long UTC periods within the same fetched organization report. */
export function compareOpenAiGroupedCosts(report: OpenAiCostBreakdown, days: OpenAiComparisonDays): GroupedCostComparison {
  const selected = report.days.slice(-2 * days);
  if (selected.length !== 2 * days) return {state:'insufficient_range',days,previous:null,current:null,series:[]};

  const previous = {from:selected[0]!.day,to:selected[days-1]!.day};
  const current = {from:selected[days]!.day,to:selected.at(-1)!.day};
  const codes = new Set(selected.flatMap(day=>day.currencies.map(row=>row.currency)));
  if (codes.size > maxCurrencies) return {state:'too_many',days,previous,current,series:[]};

  const series = [...codes].sort().map(code=>{
    const rows = selected.map(day=>day.currencies.find(row=>row.currency === code));
    return compareCurrency(code,rows.slice(0,days),rows.slice(days),report.grouping === 'line_item');
  });
  return {state:'ready',days,previous,current,series};
}
