import type { DailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

export const maxAimlapiActiveModelIncidents=32;

export interface AimlapiModelIncidentReading {
  modelId:string;
  label:string;
  amount:string|null;
  previousAmount:string|null;
  previousObservedAt:string|null;
  assessment:DailyCostAnomaly|null;
  semantic:string;
}

export interface AimlapiActiveModelIncident {
  incidentId:string;
  modelId:string;
  lastDay:string;
  lastConnectionId:string;
  generation:number;
  lastReceiptAt:string;
  recoveryThreshold:string;
  healthyDays:number;
}

function atOrBelow(amount:string|null,threshold:string) {
  if (amount===null || amount.startsWith('-')) return false;
  const difference=subtractDecimal(amount,threshold);
  return difference==='0' || difference.startsWith('-');
}

export function planAimlapiModelIncidents({day,connectionId,generation}:{day:string;connectionId:string;generation:number},
  models:readonly AimlapiModelIncidentReading[],active:readonly AimlapiActiveModelIncident[]) {
  const previousDay=new Date(Date.parse(day)-86_400_000).toISOString().slice(0,10);
  const byModel=new Map(active.map(row=>[row.modelId,row]));
  let activeCount=active.length;
  const changes:{incidentId:string;modelId:string;healthyDays:number;anomalous:boolean}[]=[];
  const openings:{modelId:string;label:string;expected:string;delta:string;assessment:DailyCostAnomaly;semantic:string}[]=[];

  for (const {modelId,label,amount,previousAmount,previousObservedAt,assessment,semantic} of models) {
    if (amount===null) continue;
    const anomalous=assessment!==null && assessment.kind!=='normal' && assessment.kind!=='unavailable';
    const incident=byModel.get(modelId);
    if (incident) {
      if (incident.lastDay>=day) continue;
      const healthy=atOrBelow(amount,incident.recoveryThreshold);
      const consecutive=incident.lastDay===previousDay && incident.lastConnectionId===connectionId && incident.generation===generation &&
        previousObservedAt!==null && previousObservedAt>=incident.lastReceiptAt && atOrBelow(previousAmount,incident.recoveryThreshold);
      const healthyDays=healthy ? (consecutive ? incident.healthyDays : 0)+1 : 0;
      if (healthyDays===2) activeCount--;
      changes.push({incidentId:incident.incidentId,modelId,healthyDays,anomalous:anomalous && !healthy});
    } else if (anomalous && assessment.expected!==null && assessment.expected[0]!=='-' && assessment.observed===amount) {
      const delta=subtractDecimal(amount,assessment.expected);
      if (delta!=='0' && !delta.startsWith('-')) openings.push({modelId,label,expected:assessment.expected,delta,assessment,semantic});
    }
  }

  openings.sort((a,b)=>{
    const difference=subtractDecimal(b.delta,a.delta);
    return difference==='0' ? a.modelId.localeCompare(b.modelId) : difference.startsWith('-') ? -1 : 1;
  });
  return {changes,openings:openings.slice(0,Math.max(0,maxAimlapiActiveModelIncidents-activeCount))};
}
