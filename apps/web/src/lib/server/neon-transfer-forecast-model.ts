import { divideIntegerRatio } from '../../../../../packages/pricing/src/decimal.ts';
import type { NeonCycleBoundary } from './neon-compute-cycle-model.ts';
import { neonTransferQuote, type NeonTransferQuote, type NetworkTransferReading } from './neon-transfer-quote.ts';

const method = 'neon_public_transfer_trailing_seven_day_mean_v1';
const sampleDays = 7;
const allowance = 500_000_000_000n;
const day = 86_400_000;
const midnight = 'T00:00:00.000Z';
type Usd = {amount:string;currency:'USD'};
const usd = (amount:string):Usd=>({amount,currency:'USD'});
type Reason = 'unconfirmed_boundary'|'stale_evidence'|'incomplete_history'|'insufficient_days';
type ProjectForecast = {
  state:'ready';id:string;observedBytes:string;remainingAllowanceBytes:string;utilizationPercent:string;
  dailyMeanBytes:string;predictedExceedDate:string|null;observedExceedDate:string|null;
  dateRange:{earliest:string|null;latest:string|null};projectedOverage:Usd;overageRange:{low:Usd;high:Usd};
};
export type NeonTransferForecast = {state:'unavailable';reason:Reason} | {
  state:'ready';method:typeof method;periodStart:string;periodEnd:string;observedAt:string;boundaryEvidenceAt:string;
  observedStart:string;observedEnd:string;observedDays:number;remainingDays:number;sampleDays:typeof sampleDays;
  allowanceBytes:string;rate:Usd;rateCheckedOn:string;rateSourceUrl:string;projectedOverage:Usd|null;
  projects:(ProjectForecast|{id:string;state:'unavailable'})[];
};
export interface NeonTransferBacktest {
  method:typeof method;periodStart:string;periodEnd:string;observedAt:string;checkpointDate:string;
  sampleDays:typeof sampleDays;rate:Usd;
  projects:{
    id:string;predictedExceedDate:string|null;actualExceedDate:string|null;absoluteDayError:number|null;
    predictedOverage:Usd;actualOverage:Usd;absoluteCostError:Usd;
    outcome:'both_exceeded'|'both_within'|'missed'|'false_alarm';
  }[];
}

const date = (time:number)=>new Date(time).toISOString().slice(0,10);
const positive = (value:bigint)=>value > 0n ? value : 0n;
const abs = (value:bigint)=>value < 0n ? -value : value;
function instant(value:unknown) {
  if (typeof value !== 'string' || value.length !== 24) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function period(startAt:string,endAt:string|null) {
  const start = instant(startAt), end = instant(endAt);
  if (start % day !== 0 || end % day !== 0) return null;
  const length = (end-start)/day;
  return length >= sampleDays && length <= 31 ? {start,end,length} : null;
}

function sameReading(saved:NetworkTransferReading,expected:NetworkTransferReading) {
  return saved?.expected === expected.expected && saved.reported === expected.reported &&
    saved.observedBytes === expected.observedBytes && saved.state === expected.state &&
    saved.billableBytes === expected.billableBytes && (expected.estimatedCost === null ? saved.estimatedCost === null :
      saved.estimatedCost?.amount === expected.estimatedCost.amount && saved.estimatedCost.currency === 'USD');
}

type ProjectHistory = {id:string;bytes:bigint[]|null};
function history(quote:NeonTransferQuote,start:number,end:number):ProjectHistory[]|null {
  if (quote.plan !== 'launch' && quote.plan !== 'scale' || quote.start !== date(start) || quote.end !== date(end) ||
      !Array.isArray(quote.daily) || quote.daily.length !== (end-start)/day ||
      !Array.isArray(quote.projects) || !quote.projects.length || quote.projects.length > 50 ||
      quote.publicAllowanceBytes !== allowance.toString() || quote.publicRate !== '0.09' ||
      quote.rateSourceUrl !== 'https://neon.com/docs/introduction/plans#public-network-transfer' ||
      !Number.isFinite(instant(quote.rateCheckedOn + midnight))) return null;
  for (const [i,point] of quote.daily.entries()) if (point?.date !== date(start + i * day)) return null;

  const ids = new Set<string>();
  const evidence = [];
  const histories:ProjectHistory[] = [];
  for (const project of quote.projects) {
    if (typeof project?.id !== 'string' || !/^[a-z0-9-]{1,60}$/.test(project.id) || ids.has(project.id)) return null;
    ids.add(project.id);
    const series = project.publicDailyBytes;
    if (!Array.isArray(series) || series.length !== quote.daily.length) return null;
    const bytes:bigint[] = [];
    const daily = [];
    for (const [i,value] of series.entries()) {
      if (value !== null) {
        if (typeof value !== 'string' || value.length > 240 || !/^(0|[1-9]\d*)$/.test(value)) return null;
        bytes.push(BigInt(value));
      }
      daily.push({date:quote.daily[i]!.date,cuSeconds:null,storage:{},transfer:{publicBytes:value,privateBytes:null}});
    }
    evidence.push({id:project.id,daily});
    histories.push({id:project.id,bytes:bytes.length === series.length ? bytes : null});
  }

  // Reuse the quote's public allowance and missing-data rules to reconcile the stored
  // series, per-day and per-project readings. Private transfer has no public allowance.
  const rebuilt = neonTransferQuote({state:'ready',plan:quote.plan,periodStart:quote.periodStart,
    periodEnd:quote.periodEnd,projects:evidence},{start:quote.start,end:quote.end},quote.observedAt);
  if (!rebuilt || !sameReading(quote.publicTransfer,rebuilt.publicTransfer) ||
      !rebuilt.daily.every((point,i)=>sameReading(quote.daily[i]!.publicTransfer,point.publicTransfer))) return null;
  const saved = new Map(quote.projects.map(project=>[project.id,project]));
  for (const project of rebuilt.projects) {
    const original = saved.get(project.id)!;
    if (project.remainingPublicAllowanceBytes !== original.remainingPublicAllowanceBytes ||
        !sameReading(original.publicTransfer,project.publicTransfer)) return null;
  }
  return histories;
}

function observedUsage(bytes:bigint[],start:number) {
  let total = 0n;
  let exceeded:number|null = null;
  for (const [i,value] of bytes.entries()) {
    total += value;
    if (exceeded === null && total > allowance) exceeded = start + i * day;
  }
  return {total,exceeded};
}

type Usage = ReturnType<typeof observedUsage>;
// Rates and projected excess use a common denominator of seven. Comparing the
// numerators preserves sub-byte means and the strict allowance boundary.
function scenario(usage:Usage,weekBytes:bigint,checkpoint:number,remainingDays:number) {
  const remaining = (allowance - usage.total) * 7n;
  const excess = positive(weekBytes * BigInt(remainingDays) - remaining);
  let exceeded = usage.exceeded;
  if (exceeded === null && excess > 0n) {
    exceeded = checkpoint + Number(remaining / weekBytes) * day;
  }
  return {excess,exceeded};
}

const cost = (sevenths:bigint)=>usd(divideIntegerRatio(sevenths * 9n,7n * 100_000_000_000n,18));
const dateOrNull = (time:number|null)=>time === null ? null : date(time);
const sum = (values:bigint[])=>values.reduce((total,value)=>total+value,0n);

export function neonTransferForecast(quote:NeonTransferQuote,boundary:NeonCycleBoundary|null,now:Date):NeonTransferForecast {
  const term = boundary && period(boundary.periodStart,boundary.periodEnd);
  const issued = now.getTime();
  if (!boundary || !term || quote.periodEnd !== null || quote.periodStart !== boundary.periodStart ||
      !(term.start <= issued && issued < term.end)) return {state:'unavailable',reason:'unconfirmed_boundary'};
  const today = Math.floor(issued/day)*day;
  const observed = instant(quote.observedAt), checked = instant(boundary.evidenceAt);
  if (!(today <= observed && observed <= checked && checked <= issued && issued - checked <= 2 * 3_600_000)) {
    return {state:'unavailable',reason:'stale_evidence'};
  }
  const rows = history(quote,term.start,today);
  if (!rows) return {state:'unavailable',reason:'incomplete_history'};
  if (quote.daily.length < sampleDays) return {state:'unavailable',reason:'insufficient_days'};

  const projects:Extract<NeonTransferForecast,{state:'ready'}>['projects'] = [];
  const remainingDays = (term.end-today)/day;
  let projectedExcess = 0n, complete = 0;
  for (const {id,bytes} of rows) {
    if (!bytes) {
      projects.push({id,state:'unavailable'});
      continue;
    }
    const usage = observedUsage(bytes,term.start);
    const week = bytes.slice(-sampleDays);
    const weekBytes = sum(week);
    const mean = scenario(usage,weekBytes,today,remainingDays);
    const slow = scenario(usage,week.reduce((a,b)=>a < b ? a : b)*7n,today,remainingDays);
    const fast = scenario(usage,week.reduce((a,b)=>a > b ? a : b)*7n,today,remainingDays);
    projects.push({
      state:'ready',id,observedBytes:usage.total.toString(),remainingAllowanceBytes:positive(allowance-usage.total).toString(),
      utilizationPercent:divideIntegerRatio(usage.total*100n,allowance,18),dailyMeanBytes:divideIntegerRatio(weekBytes,7n,18),
      observedExceedDate:dateOrNull(usage.exceeded),predictedExceedDate:dateOrNull(mean.exceeded),
      dateRange:{earliest:dateOrNull(fast.exceeded),latest:dateOrNull(slow.exceeded)},
      projectedOverage:cost(mean.excess),overageRange:{low:cost(slow.excess),high:cost(fast.excess)}
    });
    projectedExcess += mean.excess;
    complete++;
  }
  if (!complete) return {state:'unavailable',reason:'incomplete_history'};
  return {
    state:'ready',method,periodStart:boundary.periodStart,periodEnd:boundary.periodEnd,observedAt:quote.observedAt,
    boundaryEvidenceAt:boundary.evidenceAt,observedStart:quote.start,observedEnd:quote.end,observedDays:quote.daily.length,
    remainingDays,sampleDays,allowanceBytes:quote.publicAllowanceBytes,rate:usd(quote.publicRate),
    rateCheckedOn:quote.rateCheckedOn,rateSourceUrl:quote.rateSourceUrl,
    projectedOverage:complete === rows.length ? cost(projectedExcess) : null,projects
  };
}

export function neonTransferBacktest(quote:NeonTransferQuote,now:Date):NeonTransferBacktest|null {
  const term = period(quote.periodStart,quote.periodEnd);
  const observed = instant(quote.observedAt);
  if (!quote.periodEnd || !term || term.length <= sampleDays || !(term.end <= observed && observed <= now.getTime())) return null;
  const rows = history(quote,term.start,term.end);
  if (!rows) return null;

  const checkpoint = term.start + sampleDays * day;
  const projects:NeonTransferBacktest['projects'] = [];
  for (const {id,bytes} of rows) {
    if (!bytes) continue;
    const training = observedUsage(bytes.slice(0,sampleDays),term.start);
    const predicted = scenario(training,training.total,checkpoint,term.length-sampleDays);
    const actual = observedUsage(bytes,term.start);
    const actualExcess = positive(actual.total-allowance)*7n;
    projects.push({
      id,predictedExceedDate:dateOrNull(predicted.exceeded),actualExceedDate:dateOrNull(actual.exceeded),
      absoluteDayError:predicted.exceeded !== null && actual.exceeded !== null ? Math.abs(predicted.exceeded-actual.exceeded)/day : null,
      predictedOverage:cost(predicted.excess),actualOverage:cost(actualExcess),absoluteCostError:cost(abs(predicted.excess-actualExcess)),
      outcome:predicted.exceeded === null ? (actual.exceeded === null ? 'both_within' : 'missed') :
        (actual.exceeded === null ? 'false_alarm' : 'both_exceeded')
    });
  }
  return projects.length ? {method,periodStart:quote.periodStart,periodEnd:quote.periodEnd,
    checkpointDate:date(checkpoint),sampleDays,observedAt:quote.observedAt,rate:usd(quote.publicRate),projects} : null;
}
