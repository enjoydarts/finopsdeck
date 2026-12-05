import type { CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { OpenAiCostDay } from '../../../../../packages/providers/openai/cost-breakdown.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { historyDate } from './history.ts';
import { readOpenAiComparisonArchives, type OpenAiCostArchive, type OpenAiCostArchiveSummary } from './openai-cost-archive.ts';
import { compareCurrency, type GroupChange } from './openai-grouped-cost-comparison.ts';

type ArchiveSeries =
  | {state:'ready';currency:string;previous:string;current:string;delta:string;matched:number;
      groups:GroupChange[];other:string|null;residual:string}
  | {state:'incomplete';currency:string;missingDates:string[];changedDates:string[]};

export type OpenAiArchivedCostChanges =
  | {state:'unavailable'|'too_many'|'different_grouping'}
  | {state:'ready';summary:OpenAiCostArchiveSummary;previousSummary?:OpenAiCostArchiveSummary;series:ArchiveSeries[]};

const dayMs = 86_400_000;
const dayCount = ({start,end}:CostChangeWindows['previous']) => (Date.parse(end) - Date.parse(start)) / dayMs;

function evidenceIn(window:CostChangeWindows['previous'],archive:OpenAiCostArchive) {
  const days = new Map(archive.report.days.map(day=>[day.day,day.currencies]));
  const start = Date.parse(window.start);
  return Array.from({length:dayCount(window)},(_,index)=>{
    const date = new Date(start + index * dayMs).toISOString().slice(0,10);
    return {date,currencies:days.get(date)};
  });
}

export async function loadOpenAiArchivedCostChanges(db:D1Database,connectionId:string,archiveId:string,
  windows:CostChangeWindows,rows:readonly DailyCostReading[],currencies:readonly string[],asOf:string,
  previousArchiveId?:string):Promise<OpenAiArchivedCostChanges> {
  const {previous,current} = windows;
  if (![previous.start,previous.end,current.start,current.end].every(historyDate) ||
      previous.start >= previous.end || current.start >= current.end || previous.end > current.start ||
      !Number.isFinite(Date.parse(asOf)) || Date.parse(current.end) > Date.parse(asOf)) return {state:'unavailable'};
  const codes = [...new Set(currencies)].sort();
  if (dayCount(previous) + dayCount(current) > 62 || codes.length > 16) return {state:'too_many'};

  const archives = await readOpenAiComparisonArchives(db,connectionId,archiveId,previousArchiveId);
  if (!archives || Date.parse(archives.current.summary.readAt) > Date.parse(asOf) ||
      Date.parse(archives.previous.summary.readAt) > Date.parse(asOf)) return {state:'unavailable'};
  const summary = archives.current.summary;
  if (summary.grouping !== archives.previous.summary.grouping) return {state:'different_grouping'};
  const previousDays = evidenceIn(previous,archives.previous);
  const days = [...previousDays,...evidenceIn(current,archives.current)];
  const byCurrency = Map.groupBy(rows,row=>row.currency);
  const series:ArchiveSeries[] = [];

  for (const currency of codes) {
    const ledger = Map.groupBy(byCurrency.get(currency) ?? [],row=>row.date);
    const matchedDays:OpenAiCostDay[] = [];
    const missingDates:string[] = [], changedDates:string[] = [];
    for (const {date,currencies} of days) {
      // The archive decoder verifies a unique matched partition and exact equality with its saved receipt.
      const day = currencies?.find(row=>row.currency === currency);
      const [receipt,duplicate] = ledger.get(date) ?? [];
      if (!receipt || duplicate || day?.status !== 'matched' || day.total === null) missingDates.push(date);
      else if (subtractDecimal(day.total,receipt.amount) !== '0') changedDates.push(date);
      else matchedDays.push(day);
    }
    if (missingDates.length || changedDates.length) {
      series.push({state:'incomplete',currency,missingDates,changedDates});
      continue;
    }
    const comparison = compareCurrency(currency,matchedDays.slice(0,previousDays.length),matchedDays.slice(previousDays.length),
      summary.grouping === 'line_item');
    const {previous:prior,current:recent,delta,matched,groups,other,residual} = comparison;
    if (prior === null || recent === null || delta === null || residual === null) return {state:'unavailable'};
    series.push({state:'ready',currency,previous:prior,current:recent,delta,matched,groups,other,residual});
  }
  return {state:'ready',summary,...(previousArchiveId === undefined ? {} : {previousSummary:archives.previous.summary}),series};
}
