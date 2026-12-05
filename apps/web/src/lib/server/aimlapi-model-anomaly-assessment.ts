import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';

type VerifiedModelDay = Pick<DailyCostReading,'date'|'amount'|'resources'>;
type AimlapiModelAnomalyFinding = {id:string;label:string;assessment:DailyCostAnomaly};
export type AimlapiModelAnomalyAssessment =
  | {state:'unavailable'|'too_many'}
  | {state:'ready';present:number;comparable:number;anomalous:number;findings:AimlapiModelAnomalyFinding[]};

export const maxAimlapiModelAnomalyCandidates = 32;
const maximumFindings = 5;

/** Resource amounts come from the same verified USD receipts as the account amount. */
export function assessAimlapiModelAnomalies(date:string,thresholds:DailyCostAnomalyThresholds,
  days:readonly VerifiedModelDay[]):AimlapiModelAnomalyAssessment {
  const candidates = days.find(day=>day.date===date)?.resources;
  if (!candidates) return {state:'unavailable'};
  if (candidates.length>maxAimlapiModelAnomalyCandidates) return {state:'too_many'};

  const byDate = days.map(({date,amount,resources})=>({
    date,
    values:resources && new Map(resources.map(model=>[model.id,model.amount])),
    fullyAttributed:resources !== undefined && subtractDecimal(amount,resources.reduce((sum,model)=>addDecimal(sum,model.amount),'0'))==='0'
  }));
  let comparable=0;
  const findings:AimlapiModelAnomalyFinding[]=[];
  for (const {id,label} of candidates) {
    const samples=byDate.map(day=>({date:day.date,amount:day.values?.get(id) ?? (day.fullyAttributed ? '0' : null)}));
    const assessment=evaluateDailyCostAnomaly({date,currency:'USD',...thresholds,samples});
    if (assessment.kind==='unavailable') continue;
    comparable++;
    if (assessment.kind!=='normal') findings.push({id,label,assessment});
  }
  findings.sort((a,b)=>{
    const difference=subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return difference==='0' ? a.id.localeCompare(b.id) : difference.startsWith('-') ? -1 : 1;
  });
  return {state:'ready',present:candidates.length,comparable,anomalous:findings.length,findings:findings.slice(0,maximumFindings)};
}
