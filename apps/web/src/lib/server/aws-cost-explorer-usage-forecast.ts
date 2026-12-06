import { z } from 'zod';
import { awsCostExplorerDay, awsCostExplorerInput, nextUtcDay } from '../../../../../packages/plugin-sdk/src/aws-cost-explorer.ts';
import { previousUtcMonth, utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { ProviderError } from '../../../../../packages/plugin-sdk/src/types.ts';
import { addDecimal, forecastRatio, parseDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { forecastCost } from '../../../../../packages/pricing/src/index.ts';
import { loadAwsCostExplorer } from './aws-cost-explorer.ts';
import { awsCostExplorerUsageGrouping, partitionServiceAmounts, reportedCurrencies, type Day, type Grouping } from './aws-cost-explorer-partitions.ts';
import { countForecastDays, forecastCheckpointDays, shiftForecastDate } from './forecast-sample-model.ts';

export const awsCostExplorerUsageForecastScope = z.strictObject({connectionId:z.uuid()});

type Saved = Awaited<ReturnType<typeof loadAwsCostExplorer>>;
type Report = NonNullable<NonNullable<Saved>['report']>;
type Period = {periodStart:string;periodEnd:string};

type Projection = {
  observedDays:number;
  observedThrough:string;
  observedAmount:string;
  monthEndAmount:string;
  lowerAmount:string;
  upperAmount:string;
};
type Backtest = Period & {forecastDate:string;forecastAmount:string;actualAmount:string;absoluteError:string};
type Status = 'ready' | 'shortHistory' | 'stale' | 'missingEvidence' | 'adjustment';

export interface AwsCostExplorerUsageForecast extends Period {
  source:'aws-cost-explorer-primary-usage';
  method:'utc-daily-mean';
  observedAt:string;
  from:string;
  to:string;
  rows:Array<{currency:string;status:Status;projection:Projection|null;backtest:Backtest|null}>;
}

type DailyReading = {amount:string;adjustment:boolean};
type DailyTotals = Map<string,DailyReading>;
const observedTimestamp = z.iso.datetime().max(24);
const minimumDays = 3;
const maximumLagDays = 3;

function validReportRange(report:Report,now:Date) {
  if (!observedTimestamp.safeParse(report.observedAt).success || !Number.isFinite(now.getTime())) return false;
  const observedAt = new Date(report.observedAt);
  if (observedAt > now) return false;
  try {
    awsCostExplorerInput(report.from,report.to,report.grouping,observedAt);
  } catch (error) {
    if (error instanceof ProviderError) return false;
    throw error;
  }
  return true;
}

function dailyTotals(rows:Day[]|undefined,grouping:Grouping):DailyTotals|null {
  if (rows?.length !== 1 || rows[0]?.estimated !== false) return null;
  const day = rows[0];
  const grouped = partitionServiceAmounts(day,grouping);
  if (!grouped) return null;

  const totals = new Map<string,DailyReading>();
  for (const [currency,{amount}] of grouped.partitions) totals.set(currency,{amount,adjustment:false});
  if (grouped.adjustment) {
    for (const row of day.amounts) {
      if (row.amount.startsWith('-') && parseDecimal(row.amount).coefficient < 0n) totals.get(row.currency)!.adjustment = true;
    }
  }
  return totals;
}

function dailyEvidence(byDate:Map<string,Day[]>,grouping:Grouping,start:string,end:string) {
  const days:Array<DailyTotals|null> = [];
  for (let date=start; date<end; date=nextUtcDay(date)) days.push(dailyTotals(byDate.get(date),grouping));
  return days;
}

function currentProjection(currency:string,period:Period,through:string,today:string,days:Array<DailyTotals|null>):
  {status:Status;projection:Projection|null} {
  const readings = days.map(day=>day?.get(currency));
  if (!readings.every(reading=>reading !== undefined)) return {status:'missingEvidence',projection:null};
  if (readings.some(reading=>reading.adjustment)) return {status:'adjustment',projection:null};
  if (countForecastDays(through,today) > maximumLagDays) return {status:'stale',projection:null};
  if (readings.length < minimumDays) return {status:'shortHistory',projection:null};

  const model = forecastCost({...period,observedThrough:through,fixed:{amount:'0',currency},
    days:readings.map(({amount},index)=>({date:shiftForecastDate(period.periodStart,index),variable:{amount,currency}}))});
  if (!model.forecast || !model.scenarioRange) return {status:'missingEvidence',projection:null};
  return {status:'ready',projection:{
    observedDays:model.observedDays,
    observedThrough:shiftForecastDate(through,-1),
    observedAmount:readings.reduce((sum,{amount})=>addDecimal(sum,amount),'0'),
    monthEndAmount:model.forecast.amount,
    lowerAmount:model.scenarioRange.low.amount,
    upperAmount:model.scenarioRange.high.amount
  }};
}

function previousBacktest(currency:string,period:Period,days:Array<DailyTotals|null>):Backtest|null {
  const readings = days.map(day=>day?.get(currency));
  if (!readings.every(reading=>reading !== undefined) || readings.some(reading=>reading.adjustment)) return null;
  const observedDays = readings.length - forecastCheckpointDays;
  const observedAmount = readings.slice(0,observedDays).reduce((sum,{amount})=>addDecimal(sum,amount),'0');
  const forecastAmount = forecastRatio(observedAmount,readings.length,observedDays);
  const actualAmount = readings.slice(observedDays).reduce((sum,{amount})=>addDecimal(sum,amount),observedAmount);
  const difference = subtractDecimal(actualAmount,forecastAmount);
  return {...period,forecastDate:shiftForecastDate(period.periodEnd,-forecastCheckpointDays),
    forecastAmount,actualAmount,absoluteError:difference.startsWith('-') ? difference.slice(1) : difference};
}

function dateBounds({periodStart,periodEnd}:Period):Period {
  return {periodStart:periodStart.slice(0,10),periodEnd:periodEnd.slice(0,10)};
}

/** Review the active connection's saved Usage-only Cost Explorer report. */
export function reviewSavedAwsCostExplorerUsageForecast(saved:Saved, now:Date):AwsCostExplorerUsageForecast|null {
  const report = saved?.report;
  if (!saved?.available || !report || !awsCostExplorerUsageGrouping(report.grouping) || !Array.isArray(report.days) ||
      !validReportRange(report,now)) return null;

  const {from,to,observedAt,grouping} = report;
  const today = now.toISOString().slice(0,10);
  if (!awsCostExplorerDay(today)) return null;
  const current = dateBounds(utcCalendarMonth(today));
  if (!awsCostExplorerDay(current.periodEnd)) return null;
  const previous = dateBounds(previousUtcMonth(today));
  const byDate = new Map<string,Day[]>();
  const currencies = new Set<string>();
  for (const day of report.days) {
    if (!awsCostExplorerDay(day?.date) || day.date < from || day.date > to) return null;
    if (day.date < previous.periodStart) continue;
    const rows = byDate.get(day.date) ?? [];
    rows.push(day);
    byDate.set(day.date,rows);
    for (const currency of reportedCurrencies(day)) currencies.add(currency);
  }

  let through = nextUtcDay(to);
  // Only explicitly estimated single-day rows may be skipped inside the requested range.
  while (through > current.periodStart) {
    const lastDate = shiftForecastDate(through,-1);
    const lastDay = byDate.get(lastDate);
    if (lastDay?.length !== 1 || lastDay[0]?.estimated !== true) break;
    through = lastDate;
  }

  const currentDays = dailyEvidence(byDate,grouping,current.periodStart,through);
  const previousDays = from <= previous.periodStart && to >= shiftForecastDate(previous.periodEnd,-1)
    ? dailyEvidence(byDate,grouping,previous.periodStart,previous.periodEnd) : null;
  const rows = [...currencies].sort().map(currency=>({
    currency,
    ...currentProjection(currency,current,through,today,currentDays),
    backtest:previousDays && previousBacktest(currency,previous,previousDays)
  }));
  return {source:'aws-cost-explorer-primary-usage',method:'utc-daily-mean',observedAt,from,to,...current,rows};
}

export async function readAwsCostExplorerUsageForecast(db:D1Database,{connectionId}:z.infer<typeof awsCostExplorerUsageForecastScope>,now:Date) {
  return reviewSavedAwsCostExplorerUsageForecast(await loadAwsCostExplorer(db,connectionId.toLowerCase()),now);
}
