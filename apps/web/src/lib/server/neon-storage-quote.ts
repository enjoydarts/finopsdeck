import { addDecimal, formatDecimal, multiplyDecimal, parseDecimal, type Decimal } from '../../../../../packages/pricing/src/decimal.ts';
import { neonPaidStorageMeters, type NeonPaidStorageMeter, type NeonPaidEstimateEvidence } from '../../../../../packages/providers/src/neon-compute-evidence.ts';

type Evidence = Extract<NeonPaidEstimateEvidence, {state:'ready'}>;
type Usd = {amount:string;currency:'USD'};
type MeterTally = Decimal & {reported:number};

const emptyTallies = ():MeterTally[] => neonPaidStorageMeters.map(()=>({coefficient:0n,scale:0,reported:0}));

function addTo(tally:MeterTally, value:Decimal, reported:number) {
  if (tally.scale < value.scale) {
    tally.coefficient *= 10n ** BigInt(value.scale - tally.scale);
    tally.scale = value.scale;
  }
  tally.coefficient += value.scale === tally.scale ? value.coefficient : value.coefficient * 10n ** BigInt(tally.scale - value.scale);
  tally.reported += reported;
}

const ratePerGbMonth = {
  root_branch_bytes_month:'0.35',child_branch_bytes_month:'0.35',instant_restore_bytes_month:'0.20',
  snapshot_storage_bytes_month:'0.09',object_storage_bytes_month:'0.023'
} satisfies Record<NeonPaidStorageMeter,string>;

export interface NeonStorageComponent {
  meter: NeonPaidStorageMeter;
  rate: string;
  reported: number;
  expected: number;
  observedByteMonths: string | null;
  estimatedCost: Usd | null;
}

export interface NeonStorageQuote {
  start: string;
  end: string;
  periodStart: string;
  periodEnd: string | null;
  plan: 'launch' | 'scale';
  observedAt: string;
  /** Selected usage is repriced at the public list rates checked on this date. */
  rateCheckedOn: string;
  rateSourceUrl: string;
  total: Usd | null;
  components: NeonStorageComponent[];
  projects: {id:string;components:NeonStorageComponent[]}[];
  daily: {date:string;components:NeonStorageComponent[]}[];
}

function summarize(tallies:MeterTally[],expected:number):NeonStorageComponent[] {
  return neonPaidStorageMeters.map((meter,index)=>{
    const rate = ratePerGbMonth[meter];
    const {coefficient,scale,reported} = tallies[index]!;
    const observedByteMonths = reported ? formatDecimal(coefficient,scale) : null;
    // Use decimal SI gigabytes and preserve every source digit, including sub-byte-month usage.
    const estimatedCost = observedByteMonths !== null && reported === expected
      ? {amount:multiplyDecimal(observedByteMonths,multiplyDecimal(rate,'0.000000001')),currency:'USD' as const}
      : null;
    return {meter,rate,reported,expected,observedByteMonths,estimatedCost};
  });
}

export function neonStorageQuote(evidence:Evidence,window:{start:string;end:string},observedAt:string):NeonStorageQuote|null {
  const {plan,periodStart,periodEnd} = evidence;
  const organization = emptyTallies();
  const byDate = new Map<string,{tallies:MeterTally[];expected:number}>();
  let expected = 0;
  const projects = [...evidence.projects].sort((a,b)=>a.id.localeCompare(b.id,'en')).map(({id,daily})=>{
    const project = emptyTallies();
    expected += daily.length;
    for (const {date,storage} of daily) {
      let bucket = byDate.get(date);
      if (!bucket) {
        bucket = {tallies:emptyTallies(),expected:0};
        byDate.set(date,bucket);
      }
      bucket.expected++;
      for (const [index,meter] of neonPaidStorageMeters.entries()) {
        const bytes = storage[meter];
        if (bytes === undefined) continue;
        const value = parseDecimal(bytes);
        addTo(project[index]!,value,1);
        addTo(bucket.tallies[index]!,value,1);
      }
    }
    for (const [index,tally] of project.entries()) addTo(organization[index]!,tally,tally.reported);
    return {id,components:summarize(project,daily.length)};
  });
  if (!organization.some(tally=>tally.reported > 0)) return null;
  const components = summarize(organization,expected);
  const total = components.reduce<Usd|null>((sum,{estimatedCost})=>sum && estimatedCost
    ? {amount:addDecimal(sum.amount,estimatedCost.amount),currency:'USD'} : null,{amount:'0',currency:'USD'});
  return {
    ...window,plan,periodStart,periodEnd,observedAt,total,components,
    rateCheckedOn:'2026-12-06',rateSourceUrl:'https://neon.com/docs/introduction/plans#object-storage',
    projects,
    daily:[...byDate.entries()].sort(([a],[b])=>a.localeCompare(b,'en'))
      .map(([date,bucket])=>({date,components:summarize(bucket.tallies,bucket.expected)}))
  };
}
