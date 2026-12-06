import { evaluateDailyCostAnomaly, type DailyCostAnomaly, type DailyCostAnomalyThresholds } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';

interface ScheduledProductDays {
  days:Array<{date:string;observedAt:string;products:Array<{id:string;label:string;amount:string}>}>;
}

const activeLimit=32;

interface ActiveProduct {
  id:string;
  product:string;
  openedDay:string;
  lastDay:string;
  connection:string;
  generation:number;
  receipt:string;
  threshold:string;
  healthy:number;
}

// The same bounded, ordered snapshot supplies the plan and its compare-and-swap guard.
export const activeProductSnapshot = (provider:'moonshot'|'vercel',payer:string,currency:string)=>`SELECT json_group_array(json(row)) AS snapshot FROM (
  SELECT json_object('id',id,'product',${provider}_product_id,'openedDay',opened_day,'lastDay',${provider}_product_last_day,
    'connection',${provider}_product_last_connection_id,'generation',${provider}_product_generation,
    'receipt',${provider}_product_last_receipt_at,'threshold',recovery_threshold,'healthy',healthy_days) AS row
  FROM cost_anomaly_incidents WHERE billing_account_key=${payer} AND currency=${currency} AND resolved_at IS NULL
    AND ${provider}_product_id IS NOT NULL ORDER BY ${provider}_product_id LIMIT ${activeLimit+1})`;

function atOrBelow(amount:string,threshold:string) {
  const delta=subtractDecimal(amount,threshold);
  return delta==='0' || delta.startsWith('-');
}

export function planProductIncidents(evidence:ScheduledProductDays,pending:CostAnomalyPending,thresholds:DailyCostAnomalyThresholds,
  active:ActiveProduct[]) {
  const {date,currency,connectionId,generation}=pending;
  const days=evidence.days.map(day=>({...day,amounts:new Map(day.products.map(row=>[row.id,row.amount]))}));
  const candidate=days.find(day=>day.date===date);
  if (!candidate || candidate.observedAt!==pending.observedThrough || active.length>activeLimit) return null;
  const previousDay=new Date(Date.parse(date)-86_400_000).toISOString().slice(0,10);
  const previous=days.find(day=>day.date===previousDay);
  const existing=new Set(active.map(row=>row.product));
  const changes:{id:string;healthy:number;anomalous:boolean}[]=[];
  const openings:{id:string;product:string;label:string;assessment:DailyCostAnomaly;delta:string}[]=[];
  const assessments=new Map<string,DailyCostAnomaly>();
  for (const {id:product,label} of candidate.products) {
    const samples=days.map(({date,amounts})=>({date,amount:amounts.get(product) ?? '0'}));
    const assessment=evaluateDailyCostAnomaly({date,currency,...thresholds,samples});
    assessments.set(product,assessment);
    if (!existing.has(product) && assessment.kind!=='normal' && assessment.kind!=='unavailable' && assessment.delta!==null)
      openings.push({id:crypto.randomUUID(),product,label,assessment,delta:assessment.delta});
  }
  for (const row of active) {
    if (row.lastDay>=date) continue;
    const healthy=atOrBelow(candidate.amounts.get(row.product) ?? '0',row.threshold);
    const consecutive=row.connection===connectionId && row.generation===generation && previous?.date===row.lastDay &&
      previous.observedAt>=row.receipt && atOrBelow(previous.amounts.get(row.product) ?? '0',row.threshold) &&
      (row.healthy===1 || (pending.provider==='moonshot' && row.lastDay>row.openedDay && previous.observedAt>row.receipt));
    const assessment=assessments.get(row.product);
    changes.push({id:row.id,healthy:healthy ? consecutive ? 2 : 1 : 0,
      anomalous:!healthy && assessment!==undefined && assessment.kind!=='normal' && assessment.kind!=='unavailable'});
  }
  openings.sort((a,b)=>{
    const delta=subtractDecimal(b.delta,a.delta);
    if (delta!=='0') return delta.startsWith('-') ? -1 : 1;
    return pending.provider==='moonshot' ? a.product.localeCompare(b.product) : a.product<b.product ? -1 : a.product>b.product ? 1 : 0;
  });
  const available=activeLimit-active.length+changes.filter(row=>row.healthy===2).length;
  return {changes,openings:openings.slice(0,available)};
}
