import type { OpenAiCostBreakdown, OpenAiCostDay, OpenAiCostRange } from '../../../../../packages/providers/openai/cost-breakdown.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

export type OpenAiComparisonDays = 1 | 7 | 14;

interface GroupChange { name: string; previous: string; current: string; delta: string }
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
type Total = { count: number; amount: string };
type CostSlot = OpenAiCostDay | undefined;

function total(rows: CostSlot[]) {
  let sum = '0';
  for (const row of rows) {
    if (row?.total == null) return null;
    sum = addDecimal(sum, row.total);
  }
  return sum;
}

function groupTotals(rows: CostSlot[]) {
  const totals = new Map<string, Total & { name: string }>();
  for (const row of rows) {
    for (const {name,amount,model,tokenType} of row?.groups ?? []) {
      if (name === null) continue;
      const key = JSON.stringify([name,model ?? null,tokenType ?? null]);
      const current = totals.get(key) ?? { name, count: 0, amount: '0' };
      current.count++;
      current.amount = addDecimal(current.amount, amount);
      totals.set(key, current);
    }
  }
  return totals;
}

function absolute(value: string) {
  return value.startsWith('-') ? value.slice(1) : value;
}

function compareCurrency(currency: string, before: CostSlot[], after: CostSlot[]): ComparisonCurrency {
  const previous = total(before);
  const current = total(after);
  const delta = previous === null || current === null ? null : subtractDecimal(current, previous);
  const base = {currency,previous,current,delta,matched:0,groups:[],other:null,residual:delta};
  if (delta === null) return {...base,detailState:'incomplete_totals'};
  if ([...before,...after].some(day=>day?.status !== 'matched')) return {...base,detailState:'unreconciled'};

  const earlier = groupTotals(before);
  const later = groupTotals(after);
  const groups:GroupChange[] = [];
  let explained = '0';
  for (const [key,prior] of earlier) {
    const recent = later.get(key);
    if (!recent || prior.count !== before.length || recent.count !== after.length) continue;
    const groupDelta = subtractDecimal(recent.amount, prior.amount);
    explained = addDecimal(explained, groupDelta);
    groups.push({name:prior.name,previous:prior.amount,current:recent.amount,delta:groupDelta});
  }

  groups.sort((a,b)=>{
    const difference = subtractDecimal(absolute(b.delta),absolute(a.delta));
    return difference === '0' ? a.name.localeCompare(b.name) : difference.startsWith('-') ? -1 : 1;
  });
  const omitted = groups.slice(shownGroups);
  return {...base,detailState:'matched',matched:groups.length,groups:groups.slice(0,shownGroups),
    other:omitted.length ? omitted.reduce((sum,group)=>addDecimal(sum,group.delta),'0') : null,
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
    return compareCurrency(code,rows.slice(0,days),rows.slice(days));
  });
  return {state:'ready',days,previous,current,series};
}
