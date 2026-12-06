import { divideIntegerRatio } from '../../../../../packages/pricing/src/decimal.ts';

export interface NeonFreeComputeSample {
  observedAt:string;
  usedCuSeconds:string;
}

export interface NeonFreeComputeSnapshot extends NeonFreeComputeSample {
  periodStart:string;
  periodEnd:string;
  configuredLimitCuSeconds:string|null;
}

export type NeonFreeComputeForecast =
  | {state:'exhausted'|'insufficient_evidence'|'no_growth'|'outside_cycle'}
  | {state:'estimated';estimatedAt:string;earliestAt:string;latestAt:string|null};

export type NeonFreeComputeModel =
  | {state:'unavailable';reason:'invalid_snapshot'|'stale_snapshot'}
  | {
    state:'ready';periodStart:string;resetAt:string;observedAt:string;
    usedCuSeconds:string;limitCuSeconds:string;remainingCuSeconds:string;percentUsed:string;
    configuredLimitCuSeconds:string|null;forecast:NeonFreeComputeForecast;
  };

// https://neon.com/docs/introduction/plans — 100 CU-hours per project per billing period.
// https://neon.com/docs/introduction/usage-calculations#tracking-usage-on-the-free-plan — approximate project counter.
const allowance = 360000n;
const hour = 3_600_000;

function counter(value:unknown):bigint|null {
  return typeof value === 'string' && value.length <= 240 && /^(?:0|[1-9]\d*)$/.test(value) ? BigInt(value) : null;
}

function observedTime(value:string):number {
  if (typeof value !== 'string' || value.length !== 24) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

// Observations and reported crossing dates are millisecond instants. The first millisecond on
// or after an exact native boundary preserves inclusive starts and exclusive ends on that grid.
export function neonFreeBoundaryTime(value:string):number {
  if (typeof value !== 'string') return NaN;
  const parts = /^(.*\.\d{3})(\d{0,6})Z$/.exec(value);
  if (!parts || parts[2]!.endsWith('0')) return NaN;
  return observedTime(parts[1] + 'Z') + (parts[2] ? 1 : 0);
}

type Rate = {growth:bigint;elapsed:bigint};
function slower(left:Rate,right:Rate):boolean {
  return left.growth * right.elapsed < right.growth * left.elapsed;
}

function forecast(samples:readonly NeonFreeComputeSample[],start:number,end:number,observed:number,used:bigint,remaining:bigint):NeonFreeComputeForecast {
  if (remaining === 0n) return {state:'exhausted'};
  const insufficient = {state:'insufficient_evidence'} as const;
  if (samples.length < 3) return insufficient;

  let first:{time:number;used:bigint}|undefined;
  let previous:typeof first;
  let fastest:Rate|undefined;
  let slowest:Rate|undefined;
  for (const sample of samples) {
    const time = observedTime(sample?.observedAt);
    const amount = counter(sample?.usedCuSeconds);
    if (!(start <= time && time <= observed) || amount === null) return insufficient;
    if (previous) {
      if (time <= previous.time || amount < previous.used) return insufficient;
      const interval = {growth:amount - previous.used,elapsed:BigInt(time - previous.time)};
      if (!slowest || slower(interval,slowest)) slowest = interval;
      if (!fastest || slower(fastest,interval)) fastest = interval;
    }
    previous = {time,used:amount};
    first ??= previous;
  }
  if (!first || !previous || !fastest || !slowest || previous.time !== observed || previous.used !== used ||
    observed - first.time < 48 * hour) return insufficient;

  const growth = used - first.used;
  if (growth === 0n) return {state:'no_growth'};
  // Keep the rate as an integer ratio until the first millisecond at or after crossing.
  function crossing(rate:Rate):string|null {
    if (rate.growth === 0n) return null;
    const delay = (remaining * rate.elapsed + rate.growth - 1n) / rate.growth;
    if (delay >= BigInt(end - observed)) return null;
    return new Date(observed + Number(delay)).toISOString();
  }
  const estimatedAt = crossing({growth,elapsed:BigInt(observed - first.time)});
  if (estimatedAt === null) return {state:'outside_cycle'};
  // The fastest interval reaches the allowance at least as early as the duration-weighted mean.
  return {state:'estimated',estimatedAt,earliestAt:crossing(fastest)!,latestAt:crossing(slowest)};
}

/** Samples are the complete ordered series for this verified Free project, generation, native cycle and configuration. */
export function neonFreeComputeModel(snapshot:NeonFreeComputeSnapshot,samples:readonly NeonFreeComputeSample[],now:Date):NeonFreeComputeModel {
  const start = neonFreeBoundaryTime(snapshot.periodStart);
  const end = neonFreeBoundaryTime(snapshot.periodEnd);
  const observed = observedTime(snapshot.observedAt);
  const issued = now.getTime();
  const used = counter(snapshot.usedCuSeconds);
  const configured = counter(snapshot.configuredLimitCuSeconds);
  if (used === null || (configured === null && snapshot.configuredLimitCuSeconds !== null) ||
    !(start <= observed && observed < end) || !Number.isFinite(issued)) {
    return {state:'unavailable',reason:'invalid_snapshot'};
  }
  if (issued < observed || issued >= end || issued - observed > 2 * hour) return {state:'unavailable',reason:'stale_snapshot'};
  const remaining = used < allowance ? allowance - used : 0n;
  return {
    state:'ready',periodStart:snapshot.periodStart,resetAt:snapshot.periodEnd,observedAt:snapshot.observedAt,
    usedCuSeconds:used.toString(),limitCuSeconds:allowance.toString(),remainingCuSeconds:remaining.toString(),
    percentUsed:divideIntegerRatio(used * 100n,allowance,18),configuredLimitCuSeconds:configured ? configured.toString() : null,
    forecast:forecast(samples,start,end,observed,used,remaining)
  };
}
