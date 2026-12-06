import { addDecimal, formatDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { NeonPaidEstimateEvidence } from '../../../../../packages/providers/src/neon-compute-evidence.ts';

type Evidence = Extract<NeonPaidEstimateEvidence,{state:'ready'}>;
type Usd = {amount:string;currency:'USD'};

export interface NetworkTransferReading {
  observedBytes:string|null;
  reported:number;
  expected:number;
  state:'ready'|'opening_required'|'incomplete'|'not_applicable';
  billableBytes:string|null;
  estimatedCost:Usd|null;
}

type Readings = {publicTransfer:NetworkTransferReading;privateTransfer:NetworkTransferReading};
export interface NeonTransferQuote extends Readings {
  start:string;
  end:string;
  periodStart:string;
  periodEnd:string|null;
  plan:'launch'|'scale';
  observedAt:string;
  /** All selected usage is repriced at the public list rates checked on this date. */
  rateCheckedOn:string;
  rateSourceUrl:string;
  publicAllowanceBytes:string;
  publicRate:string;
  privateRate:string|null;
  total:Usd|null;
  projects:({
    id:string;
    remainingPublicAllowanceBytes:string|null;
    /** Public byte counts indexed by daily date. Older stored quotes omit this series. */
    publicDailyBytes?:(string|null)[];
  }&Readings)[];
  daily:({date:string}&Readings)[];
}

const publicAllowance = 500_000_000_000n;
const publicCentsPerGb = 9n;
const privateCentsPerGb = 1n;

type Tally = {observed:bigint;reported:number;expected:number;billable:bigint|null};
const emptyTally = ():Tally=>({observed:0n,reported:0,expected:0,billable:0n});
const emptyScope = ()=>({public:emptyTally(),private:emptyTally()});
type Scope = ReturnType<typeof emptyScope>;

function accumulate(target:Tally,sample:Tally) {
  target.observed += sample.observed;
  target.reported += sample.reported;
  target.expected += sample.expected;
  target.billable = target.billable === null || sample.billable === null ? null : target.billable + sample.billable;
}

function observation(bytes:bigint|null,billable:bigint|null):Tally {
  return {observed:bytes ?? 0n,reported:bytes === null ? 0 : 1,expected:1,billable};
}

function reading(tally:Tally,centsPerGb:bigint|null,openingRequired:boolean):NetworkTransferReading {
  if (centsPerGb === null) return {state:'not_applicable',observedBytes:null,reported:0,expected:0,billableBytes:null,estimatedCost:null};
  const {reported,expected,billable} = tally;
  return {
    state:openingRequired ? 'opening_required' : billable === null ? 'incomplete' : 'ready',
    observedBytes:reported ? tally.observed.toString() : null,reported,expected,
    billableBytes:billable?.toString() ?? null,
    // A cent per decimal gigabyte is 10^-11 USD per byte.
    estimatedCost:billable === null ? null : {amount:formatDecimal(billable * centsPerGb,11),currency:'USD'}
  };
}

export function neonTransferQuote(evidence:Evidence,window:{start:string;end:string},observedAt:string):NeonTransferQuote|null {
  const {plan,periodStart,periodEnd} = evidence;
  const openingRequired = periodStart !== window.start + 'T00:00:00.000Z';
  const privateRate = plan === 'scale' ? privateCentsPerGb : null;
  const summarize = (scope:Scope):Readings=>({
    publicTransfer:reading(scope.public,publicCentsPerGb,openingRequired),
    privateTransfer:reading(scope.private,privateRate,false)
  });
  const organization = emptyScope();
  const byDate = new Map<string,Scope>();
  const projects = [...evidence.projects].sort((a,b)=>a.id.localeCompare(b.id,'en')).map(({id,daily})=>{
    const project = emptyScope();
    let remainingAtMost = publicAllowance;
    let hasGap = false;
    // The evidence reader emits each selected UTC day in order, including unreported days.
    for (const {date,transfer} of daily) {
      let bucket = byDate.get(date);
      if (!bucket) {
        bucket = emptyScope();
        byDate.set(date,bucket);
      }
      const publicBytes = transfer.publicBytes === null ? null : BigInt(transfer.publicBytes);
      let billable:bigint|null = null;
      if (publicBytes === null) {
        hasGap = true;
      } else if (!openingRequired) {
        // Unreported usage may have consumed more of the allowance. A zero upper bound is exact.
        const includedAtMost = publicBytes < remainingAtMost ? publicBytes : remainingAtMost;
        if (!hasGap || remainingAtMost === 0n || publicBytes === 0n) billable = publicBytes - includedAtMost;
        remainingAtMost -= includedAtMost;
      }
      const publicSample = observation(publicBytes,billable);
      accumulate(project.public,publicSample);
      accumulate(bucket.public,publicSample);
      if (privateRate !== null) {
        const privateBytes = transfer.privateBytes === null ? null : BigInt(transfer.privateBytes);
        const privateSample = observation(privateBytes,privateBytes);
        accumulate(project.private,privateSample);
        accumulate(bucket.private,privateSample);
      }
    }
    accumulate(organization.public,project.public);
    accumulate(organization.private,project.private);
    const balanceKnown = !openingRequired && (!hasGap || remainingAtMost === 0n);
    return {id,...summarize(project),remainingPublicAllowanceBytes:balanceKnown ? remainingAtMost.toString() : null,
      publicDailyBytes:daily.map(sample=>sample.transfer.publicBytes)};
  });
  if (!organization.public.reported && !organization.private.reported) return null;
  const {publicTransfer,privateTransfer} = summarize(organization);
  let total = publicTransfer.estimatedCost;
  if (privateRate !== null) {
    total = total && privateTransfer.estimatedCost ? {amount:addDecimal(total.amount,privateTransfer.estimatedCost.amount),currency:'USD'} : null;
  }
  return {
    ...window,periodStart,periodEnd,plan,observedAt,
    rateCheckedOn:'2026-12-06',rateSourceUrl:'https://neon.com/docs/introduction/plans#public-network-transfer',
    publicAllowanceBytes:publicAllowance.toString(),publicRate:formatDecimal(publicCentsPerGb,2),
    privateRate:privateRate === null ? null : formatDecimal(privateRate,2),
    total,publicTransfer,privateTransfer,projects,
    daily:[...byDate].sort(([a],[b])=>a.localeCompare(b,'en')).map(([date,scope])=>({date,...summarize(scope)}))
  };
}
