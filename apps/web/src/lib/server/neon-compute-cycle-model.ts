import { addDecimal, divideDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { NeonComputeQuote } from './neon-compute-quote.ts';

export type NeonCycleBoundary = {periodStart:string;periodEnd:string;evidenceAt:string};
type Usd = NeonComputeQuote['total']['estimatedCost'];
type Reason = 'unconfirmed_boundary'|'stale_evidence'|'incomplete_history'|'insufficient_days';
const method = 'neon_compute_cycle_daily_mean_v1';

export interface NeonCycleProjection {
  state:'ready';
  method:typeof method;
  quoteMethod:NeonComputeQuote['method'];
  plan:NeonComputeQuote['plan'];
  rate:NeonComputeQuote['rate'];
  projectIds:string[];
  periodStart:string;
  periodEnd:string;
  issuedAt:string;
  quoteObservedAt:string;
  boundaryEvidenceAt:string;
  observedStart:string;
  observedEnd:string;
  observedDays:number;
  remainingDays:number;
  observed:Usd;
  remaining:Usd;
  forecast:Usd;
  scenarioRange:{low:Usd;high:Usd};
}
export type NeonCycleForecast = NeonCycleProjection | {state:'unavailable';reason:Reason};
export interface NeonCycleScore {
  periodStart:string;
  periodEnd:string;
  issuedAt:string;
  observedAt:string;
  predicted:Usd;
  actual:Usd;
  absoluteError:Usd;
}

const day = 86_400_000;
const midnight = 'T00:00:00.000Z';
const usd = (amount:string):Usd => ({amount,currency:'USD'});

function timestamp(value:string) {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function midnightTime(value:string) {
  return value.endsWith(midnight) ? timestamp(value) : NaN;
}

function projectIds(quote:NeonComputeQuote) {
  const ids = quote.projects.map(project=>project.id).sort();
  return ids.length && ids.length === quote.total.projectCount && new Set(ids).size === ids.length ? ids : null;
}

function completeDays(quote:NeonComputeQuote,start:number,end:number) {
  if (quote.start + midnight !== new Date(start).toISOString() || quote.end + midnight !== new Date(end).toISOString() ||
      quote.daily.length !== (end-start)/day) return false;
  let total = '0';
  for (const [index,point] of quote.daily.entries()) {
    if (point.date !== new Date(start + index * day).toISOString().slice(0,10) ||
        !/^(?:0|[1-9]\d*)$/.test(point.cuSeconds) || point.cuSeconds.length > 240) return false;
    total = addDecimal(total,point.cuSeconds);
  }
  return total === quote.total.cuSeconds;
}

export function neonComputeCycleForecast(quote:NeonComputeQuote,boundary:NeonCycleBoundary|null,now:Date):NeonCycleForecast {
  if (!boundary || quote.periodEnd !== null || boundary.periodStart !== quote.periodStart) {
    return {state:'unavailable',reason:'unconfirmed_boundary'};
  }
  const start = midnightTime(boundary.periodStart);
  const end = midnightTime(boundary.periodEnd);
  const issued = now.getTime();
  if (!(start <= issued && issued < end)) return {state:'unavailable',reason:'unconfirmed_boundary'};

  const today = Math.floor(issued / day) * day;
  const observed = timestamp(quote.observedAt);
  const checked = timestamp(boundary.evidenceAt);
  if (!(today <= observed && observed <= checked && checked <= issued && issued - checked <= 2 * 3_600_000)) {
    return {state:'unavailable',reason:'stale_evidence'};
  }
  const ids = projectIds(quote);
  if (!ids || !completeDays(quote,start,today)) return {state:'unavailable',reason:'incomplete_history'};
  const observedDays = quote.daily.length;
  if (observedDays < 7) return {state:'unavailable',reason:'insufficient_days'};
  const remainingDays = (end - today) / day;

  let low = quote.daily[0]!.cuSeconds, high = low;
  for (const {cuSeconds} of quote.daily) {
    if (subtractDecimal(cuSeconds,low).startsWith('-')) low = cuSeconds;
    if (subtractDecimal(high,cuSeconds).startsWith('-')) high = cuSeconds;
  }
  // Keep the mean as a ratio of CU-seconds. Round once per cycle total at the quote's USD precision.
  const cycleCost = (sampleSeconds:string,sampleDays:number) => {
    const seconds = addDecimal(multiplyDecimal(quote.total.cuSeconds,String(sampleDays)),
      multiplyDecimal(sampleSeconds,String(remainingDays)));
    return usd(divideDecimal(multiplyDecimal(seconds,quote.rate.amount),String(3600 * sampleDays)));
  };
  const forecast = cycleCost(quote.total.cuSeconds,observedDays);
  const observedCost = quote.total.estimatedCost;
  return {
    state:'ready',method,quoteMethod:quote.method,plan:quote.plan,rate:{...quote.rate},projectIds:ids,
    periodStart:boundary.periodStart,periodEnd:boundary.periodEnd,issuedAt:now.toISOString(),
    quoteObservedAt:quote.observedAt,boundaryEvidenceAt:boundary.evidenceAt,observedStart:quote.start,observedEnd:quote.end,
    observedDays,remainingDays,observed:{...observedCost},remaining:usd(subtractDecimal(forecast.amount,observedCost.amount)),forecast,
    scenarioRange:{low:cycleCost(low,1),high:cycleCost(high,1)}
  };
}

export function scoreNeonComputeCycleForecast(issued:NeonCycleProjection,closedQuote:NeonComputeQuote):NeonCycleScore|null {
  const start = midnightTime(issued.periodStart);
  const end = midnightTime(issued.periodEnd);
  const issueTime = timestamp(issued.issuedAt);
  const observation = timestamp(closedQuote.observedAt);
  if (!(start <= issueTime && issueTime < end && end <= observation) ||
      issued.periodStart !== closedQuote.periodStart || issued.periodEnd !== closedQuote.periodEnd ||
      issued.method !== method || issued.quoteMethod !== closedQuote.method || issued.plan !== closedQuote.plan) return null;
  const rate = closedQuote.rate;
  if (issued.rate.currency !== rate.currency || issued.rate.amount !== rate.amount ||
      issued.rate.effectiveDate !== rate.effectiveDate || issued.rate.sourceUrl !== rate.sourceUrl) return null;
  const ids = projectIds(closedQuote);
  if (!ids || ids.length !== issued.projectIds.length || ids.some((id,index)=>id !== issued.projectIds[index]) ||
      !completeDays(closedQuote,start,end)) return null;

  const actual = closedQuote.total.estimatedCost;
  const delta = subtractDecimal(actual.amount,issued.forecast.amount);
  return {
    periodStart:issued.periodStart,periodEnd:issued.periodEnd,issuedAt:issued.issuedAt,observedAt:closedQuote.observedAt,
    predicted:{...issued.forecast},actual:{...actual},absoluteError:usd(delta.replace(/^-/,''))
  };
}
