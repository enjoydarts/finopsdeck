import { divideIntegerRatio } from '../../../../../packages/pricing/src/decimal.ts';

type StorageSample = {observedAt:string;usedBytes:string};
type Rate = {growth:bigint;elapsed:bigint};
export type NeonFreeStorageForecast =
  | {state:'exhausted'|'insufficient_evidence'|'no_growth'|'beyond_horizon'}
  | {state:'estimated';estimatedAt:string;earliestAt:string;latestAt:string|null};

const projectLimit = 1_000_000_000n;
const organizationLimit = 20_000_000_000n;
const hour = 3_600_000;
const horizon = 30 * 24 * hour;

export function neonFreeStorageUtilization(usedBytes:string,scope:'project'|'organization') {
  const limit = scope === 'project' ? projectLimit : organizationLimit;
  const used = BigInt(usedBytes);
  return {
    usedBytes,limitBytes:limit.toString(),remainingBytes:(used < limit ? limit - used : 0n).toString(),
    percentUsed:divideIntegerRatio(used * 100n,limit,18)
  };
}

function sampleAt(value:string) {
  const time = Date.parse(value);
  return value.length === 24 && Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function slower(left:Rate,right:Rate) {
  return left.growth * right.elapsed < right.growth * left.elapsed;
}

/** Input is one project's verified logical size history, in observation order. */
export function neonFreeStorageForecast(current:StorageSample,samples:readonly StorageSample[],now:Date):NeonFreeStorageForecast {
  const insufficient = {state:'insufficient_evidence'} as const;
  const observedAt = sampleAt(current.observedAt);
  if (!(observedAt <= now.getTime() && now.getTime()-observedAt <= 2*hour)) return insufficient;
  const currentBytes = BigInt(current.usedBytes);
  if (currentBytes >= projectLimit) return {state:'exhausted'};
  if (samples.length < 3) return insufficient;

  let first:{time:number;bytes:bigint}|undefined;
  let previous:typeof first;
  let fastest:Rate|undefined;
  let slowest:Rate|undefined;
  for (const {observedAt:sampleTime,usedBytes} of samples) {
    const time = sampleAt(sampleTime);
    if (!/^(?:0|[1-9]\d*)$/.test(usedBytes) || !Number.isFinite(time) || time > observedAt) return insufficient;
    const bytes = BigInt(usedBytes);
    if (previous) {
      if (previous.time >= time) return insufficient;
      const rate = {growth:bytes - previous.bytes,elapsed:BigInt(time - previous.time)};
      if (!fastest || slower(fastest,rate)) fastest = rate;
      if (!slowest || slower(rate,slowest)) slowest = rate;
    }
    previous = {time,bytes};
    first ??= previous;
  }
  if (!first || !previous || !fastest || !slowest || previous.time !== observedAt ||
      previous.bytes !== currentBytes || observedAt-first.time < 48*hour) return insufficient;

  const growth = currentBytes - first.bytes;
  if (growth <= 0n) return {state:'no_growth'};
  const remaining = projectLimit - currentBytes;
  const crossing = (rate:Rate) => {
    if (rate.growth <= 0n) return null;
    const delay = (remaining * rate.elapsed + rate.growth - 1n) / rate.growth;
    return delay <= BigInt(horizon) ? new Date(observedAt + Number(delay)).toISOString() : null;
  };
  const estimatedAt = crossing({growth,elapsed:BigInt(observedAt-first.time)});
  if (estimatedAt === null) return {state:'beyond_horizon'};
  return {state:'estimated',estimatedAt,earliestAt:crossing(fastest)!,latestAt:crossing(slowest)};
}
