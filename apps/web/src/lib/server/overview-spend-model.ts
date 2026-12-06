import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { DailyCostEvidenceReport } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';

export interface OverviewSpendWindow {
  from: string;
  to: string;
  timeZone: 'UTC' | 'America/Los_Angeles' | 'Asia/Shanghai';
}

type OverviewSpendDay = {date:string; amount:string; observedAt:string};

export interface OverviewSpendSeries {
  currency: string;
  total: string | null;
  observedTotal: string | null;
  observedDays: number;
  missingDates: string[];
  pendingDates: string[];
  lastObservedAt: string | null;
  days: OverviewSpendDay[];
}

type DateIssue = 'invalid_range' | 'window_too_long' | 'no_complete_days';
type SpendSummaryState = 'ready' | 'partial' | 'unavailable' | 'too_many' | 'missing_currency';

export interface OverviewSpendReport {
  state: SpendSummaryState | DateIssue | 'choose_connection' | 'no_connection' | 'unsupported_source' |
    'unsupported_section' | 'ambiguous_scope';
  providerId: string | null;
  connection: {id:string; label:string} | null;
  basis: 'billed' | 'reported' | null;
  window: OverviewSpendWindow | null;
  project: {id:string; name:string} | null;
  productMetricId?: string;
  allocationGapDays?:number;
  pendingDates?:string[];
  series: OverviewSpendSeries[];
}

const dayMs = 86_400_000;
const maximumDays = 32;
const maximumCurrencies = 8;
const nativeCurrencies = new Set(Intl.supportedValuesOf('currency'));

const dateAt = (time: number) => new Date(time).toISOString().slice(0,10);
const dayCount = (from: string,to: string) => 1+(Date.parse(to)-Date.parse(from))/dayMs;
const validDate = (value: unknown): value is string => historyDate(value) && value >= '0001-01-01';
// Source readers convert inclusive dates to exclusive ends within the four-digit civil calendar.
const validEndDate = (value: unknown): value is string => validDate(value) && value < '9999-12-31';

export function overviewSpendDateRange(filters: {from?:string; to?:string},
  {today,readyEnd,timeZone}: {today:string; readyEnd:string; timeZone:OverviewSpendWindow['timeZone']}
): {state:'ready'; window:OverviewSpendWindow; readyEnd:string} | {state:DateIssue; window:OverviewSpendWindow|null} {
  if (!validDate(today) || !validDate(readyEnd) || readyEnd > today ||
      (filters.from !== undefined && !validDate(filters.from)) ||
      (filters.to !== undefined && !validEndDate(filters.to))) {
    return {state:'invalid_range',window:null};
  }

  const from = filters.from ?? (filters.to ?? today).slice(0,7)+'-01';
  if (filters.to === undefined && from >= readyEnd) return {state:'no_complete_days',window:null};
  const to = filters.to ?? dateAt(Date.parse(readyEnd)-dayMs);
  if (from > to) return {state:'invalid_range',window:null};

  const window = {from,to,timeZone};
  if (dayCount(from,to) > maximumDays) return {state:'window_too_long',window};
  return {state:'ready',window,readyEnd};
}

function validObservedAt(value: string) {
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function normalizedAmount(value: string) {
  // Bound both decimal dimensions so the pricing parser can combine differently sized operands.
  return typeof value === 'string' && /^-?\d{1,250}(?:\.\d{1,250})?$/.test(value)
    ? addDecimal('0',value) : null;
}

export function summarizeOverviewSpend(window: OverviewSpendWindow,readyEnd: string,evidence: DailyCostEvidenceReport,
  currency?: string): {state:SpendSummaryState; series:OverviewSpendSeries[]} {
  if (evidence.state === 'too_many') return {state:'too_many',series:[]};
  if (evidence.state !== 'ready' || !validDate(window.from) || !validEndDate(window.to) ||
      !validDate(readyEnd) || window.from > window.to) return {state:'unavailable',series:[]};
  if (dayCount(window.from,window.to) > maximumDays) return {state:'too_many',series:[]};

  const readings = new Map<string, Map<string, OverviewSpendDay | null>>();
  for (const code of evidence.currencies) {
    if (nativeCurrencies.has(code)) readings.set(code,new Map());
  }
  for (const row of evidence.rows) {
    if (!nativeCurrencies.has(row.currency) || !validDate(row.date) || row.date < window.from || row.date > window.to ||
        row.date >= readyEnd) continue;
    const dates = readings.get(row.currency) ?? new Map<string, OverviewSpendDay | null>();
    readings.set(row.currency,dates);

    // Repeated evidence makes the day ambiguous even if one candidate fails validation.
    const amount = dates.has(row.date) ? null : normalizedAmount(row.amount);
    dates.set(row.date,amount !== null && validObservedAt(row.observedAt)
      ? {date:row.date,amount,observedAt:row.observedAt} : null);
  }

  if (currency !== undefined && !readings.has(currency)) return {state:'missing_currency',series:[]};
  const currencies = currency === undefined ? [...readings.keys()].sort() : [currency];
  if (currencies.length > maximumCurrencies) return {state:'too_many',series:[]};

  const dates = Array.from({length:dayCount(window.from,window.to)},(_,index)=>dateAt(Date.parse(window.from)+index*dayMs));
  const matureDates = dates.filter(date=>date < readyEnd);
  const pendingDates = dates.filter(date=>date >= readyEnd);
  const series = currencies.map((currency): OverviewSpendSeries => {
    const readingsByDate = readings.get(currency);
    const days: OverviewSpendDay[] = [];
    const missingDates: string[] = [];
    let total = '0';
    let lastObservedAt: string | null = null;

    for (const date of matureDates) {
      const day = readingsByDate?.get(date);
      if (!day) {
        missingDates.push(date);
        continue;
      }

      days.push(day);
      total = addDecimal(total,day.amount);
      if (lastObservedAt === null || day.observedAt > lastObservedAt) lastObservedAt = day.observedAt;
    }

    return {currency,total:missingDates.length || pendingDates.length ? null : total,
      observedTotal:days.length ? total : null,observedDays:days.length,missingDates,pendingDates,lastObservedAt,days};
  });

  if (!series.some(entry=>entry.observedDays)) return {state:'unavailable',series};
  return {state:series.every(entry=>entry.total !== null) ? 'ready' : 'partial',series};
}
