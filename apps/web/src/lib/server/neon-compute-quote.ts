import { addDecimal, divideDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { readNeonComputeEvidence } from '../../../../../packages/providers/src/neon-compute-evidence.ts';

type Evidence = Extract<Awaited<ReturnType<typeof readNeonComputeEvidence>>, {state:'ready'}>;
type Usd = {amount:string;currency:'USD'};

export const neonComputeRateEffectiveDate = '2025-11-03';
const sourceUrl = 'https://neon.com/blog/major-compute-price-reduction-on-neon';
const usdPerCuHour = {launch:'0.106',scale:'0.222'} as const;
const usd = (amount: string): Usd => ({amount,currency:'USD'});

export interface NeonComputeQuote {
  method: 'neon_compute_public_list_price';
  start: string;
  end: string;
  periodStart: string;
  periodEnd: string | null;
  plan: 'launch' | 'scale';
  observedAt: string;
  rate: Usd & {effectiveDate:string;sourceUrl:string};
  total: {projectCount:number;cuSeconds:string;estimatedCost:Usd};
  projects: {id:string;cuSeconds:string;estimatedCost:Usd}[];
  daily: {date:string;cuSeconds:string;estimatedCost:Usd}[];
}

function allocate<T extends {cuSeconds:string}>(rows: T[], amountPerHour: string) {
  let cuSeconds = '0';
  let amount = '0';
  const detail = rows.map(row => {
    cuSeconds = addDecimal(cuSeconds,row.cuSeconds);
    const cumulative = divideDecimal(multiplyDecimal(cuSeconds,amountPerHour),'3600');
    // Allocate any rounding residual in stable order so each breakdown reconciles to the same total.
    const estimatedCost = usd(subtractDecimal(cumulative,amount));
    amount = cumulative;
    return {...row,estimatedCost};
  });
  return {detail,cuSeconds,estimatedCost:usd(amount)};
}

export function neonComputeQuote(evidence: Evidence, window: {start:string;end:string}, observedAt: string): NeonComputeQuote {
  const {plan,periodStart,periodEnd} = evidence;
  const amountPerHour = usdPerCuHour[plan];
  const dailyAmounts = new Map<string,string>();
  const projectAmounts = [...evidence.projects].sort((a,b)=>a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(project => {
    let cuSeconds = '0';
    for (const day of project.daily) {
      cuSeconds = addDecimal(cuSeconds,day.cuSeconds);
      dailyAmounts.set(day.date,addDecimal(dailyAmounts.get(day.date) ?? '0',day.cuSeconds));
    }
    return {id:project.id,cuSeconds};
  });
  const projects = allocate(projectAmounts,amountPerHour);
  const daily = allocate([...dailyAmounts.keys()].sort().map(date=>({date,cuSeconds:dailyAmounts.get(date)!})),amountPerHour);
  return {
    method:'neon_compute_public_list_price',...window,periodStart,periodEnd,plan,observedAt,
    rate:{...usd(amountPerHour),effectiveDate:neonComputeRateEffectiveDate,sourceUrl},
    total:{projectCount:projects.detail.length,cuSeconds:projects.cuSeconds,estimatedCost:projects.estimatedCost},
    projects:projects.detail,daily:daily.detail
  };
}
