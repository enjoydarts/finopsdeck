import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { maximumModelBytes, maximumModelTuples, modelResources, validAimlapiAmount } from './aimlapi-cost-evidence.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';

export interface AimlapiMonitoringDay {
  date:string;
  amount:string|null;
  observedAt:string|null;
  resources?:DailyCostReading['resources'];
  fullyAttributed:boolean;
}

// The account predicate and optional model projection must use the same durable
// conflict cutoff. Include future revisions in the guard, even though the
// classifier cannot use them as positive receipts at the current cutoff.
export function aimlapiModelWindowCtes(asOf:string) {
  return `aimlapi_model_day AS MATERIALIZED (
    SELECT d.date,json_array(d.date,e.amount,e.observedAt,json(e.charges)) AS receipt,
      coalesce(json_array_length(e.charges),0) AS tuples
    FROM days d LEFT JOIN evidence e ON e.date=d.date
      AND d.date>=min(date(${asOf},'start of month','-1 month'),date(${asOf},'-29 days'))
  ), aimlapi_model_window AS MATERIALIZED (
    SELECT CASE WHEN sum(length(CAST(receipt AS BLOB)))+count(*)+1>${maximumModelBytes}
      OR sum(tuples)>${maximumModelTuples} THEN 'too_many'
      ELSE json_group_array(json(receipt) ORDER BY date) END AS modelSignature FROM aimlapi_model_day
  )`;
}

export function decodeAimlapiModelWindow(signature:string,asOf:string):AimlapiMonitoringDay[]|null {
  if (signature==='too_many' || signature.length>maximumModelBytes) return null;
  let receipts:unknown;
  try { receipts=JSON.parse(signature); } catch { return null; }
  if (!Array.isArray(receipts) || receipts.length>29) return null;
  const days:AimlapiMonitoringDay[]=[];
  for (const receipt of receipts) {
    if (!Array.isArray(receipt) || receipt.length!==4) return null;
    const [date,amount,observedAt,charges]=receipt;
    if (typeof date!=='string') return null;
    if (!validAimlapiAmount(amount) || typeof observedAt!=='string' || observedAt>asOf) {
      days.push({date,amount:null,observedAt:null,fullyAttributed:false});
      continue;
    }
    const resources=Array.isArray(charges) ? modelResources(charges,amount) : undefined;
    const fullyAttributed=resources!==undefined && resources.reduce((sum,r)=>addDecimal(sum,r.amount),'0')===amount;
    days.push({date,amount,observedAt,resources,fullyAttributed});
  }
  return days;
}

export function aimlapiMonitoredModelAmount(day:AimlapiMonitoringDay|undefined,id:string):string|null {
  return day?.resources?.find(r=>r.id===id)?.amount ?? (day?.fullyAttributed ? '0' : null);
}

// Delivery rechecks the opening model's actual daily amounts. A new receipt
// time or a correction confined to another model can preserve this evidence.
export function aimlapiModelSemantic(payer:string,generation:number,id:string,days:readonly AimlapiMonitoringDay[]):string {
  return JSON.stringify([payer,generation,id,days.map(day=>[day.date,aimlapiMonitoredModelAmount(day,id)])]);
}
