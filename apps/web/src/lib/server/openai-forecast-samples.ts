import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { openaiSnapshotDays } from '../../../../../packages/providers/openai/collection.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { reportedForecastCaptureGuard } from './reported-forecast-proof.ts';
import { makeUtcForecastSample, utcForecastWrite } from './utc-forecast-samples.ts';

const {metricId,sourceRef,maturityDays}=utcDailyReportedCostSources.openai;
const dayMs=86_400_000;
const source='openai_organization_cost';
type ForecastJob={connectionId:string;generation:number;observedAt:string;historyDate?:string};

export function openAIForecastScopeKey(connectionId:string,generation:number) {
  // An ungrouped Costs report can omit the organization ID. The saved scope is this credential generation.
  return accountKey('openai',JSON.stringify([connectionId,generation]));
}

function validInstant(value:string) {
  const time=Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString()===value;
}

function routineTrainingDays(job:ForecastJob,records:readonly CostRecord[],start:string,end:string):DailyCostReading[] {
  const firstDay=Date.parse(start);
  const startAt=start+'T00:00:00.000Z',endAt=end+'T00:00:00.000Z';
  const candidates=records.filter(r=>r.metricId===metricId && r.chargePeriodStart!==null &&
    r.chargePeriodStart>=startAt && r.chargePeriodStart<endAt)
    .sort((a,b)=>a.chargePeriodStart!.localeCompare(b.chargePeriodStart!));
  if (candidates.length!==(Date.parse(end)-firstDay)/dayMs) return [];
  const days:DailyCostReading[]=[];
  for (const [index,r] of candidates.entries()) {
    const chargeStart=new Date(firstDay+index*dayMs).toISOString();
    const chargeEnd=new Date(firstDay+(index+1)*dayMs).toISOString();
    const amount=r.reportedCost,currency=r.billingCurrency;
    if (r.connectionId!==job.connectionId || r.chargePeriodStart!==chargeStart || r.chargePeriodEnd!==chargeEnd ||
        r.observedAt!==job.observedAt || r.sourceType!=='provider_api' || r.sourceRef!==sourceRef || r.mappingVersion!=='openai/1' ||
        r.completeness!=='complete' || r.scope!=='account' || r.grain!=='daily' || r.resourceId!==null ||
        r.billingAccountKey!==null || r.billedCost!==null || r.sourceRevision!==null || !amount || amount.length>228 ||
        !/^[A-Z]{3}$/.test(currency) || currency!==candidates[0]!.billingCurrency ||
        r.sourceRecordKey!==JSON.stringify([metricId,'account',currency,chargeStart,chargeEnd])) return [];
    days.push({date:chargeStart.slice(0,10),currency,amount,observedAt:r.observedAt,chargeStart,chargeEnd,
      sourceRecordKey:r.sourceRecordKey,projects:[]});
  }
  return days;
}

export async function captureOpenAIForecast(db:D1Database,job:ForecastJob,page:CollectionPage,records:readonly CostRecord[],
  clock?:()=>string) {
  const window=page.completedDailyCostWindow;
  if (!window || job.historyDate!==undefined || page.nextCursor ||
      !page.sources?.some(s=>s.id==='/v1/organization/costs' && s.status==='available' && !s.error)) return;
  const asOf=clock?.() ?? new Date().toISOString();
  if (!validInstant(asOf) || !validInstant(job.observedAt) || job.observedAt>asOf) return;
  const today=asOf.slice(0,10);
  const midnight=Date.parse(today);
  const expectedStart=new Date(midnight-openaiSnapshotDays*dayMs).toISOString().slice(0,10);
  if (job.observedAt.slice(0,10)!==today || window.end!==today || window.start!==expectedStart) return;
  const periodStart=today.slice(0,7)+'-01';
  const matureThrough=new Date(midnight-maturityDays*dayMs).toISOString().slice(0,10);
  if ((Date.parse(matureThrough)-Date.parse(periodStart))/dayMs<3) return;
  const days=routineTrainingDays(job,records,periodStart,matureThrough);
  if (!days.length) return;
  const currency=days[0]!.currency;
  const saved=await db.prepare('SELECT 1 FROM utc_forecast_samples WHERE connection_id=? AND forecast_date=? AND currency=?')
    .bind(job.connectionId,today,currency).first();
  if (saved) return;
  const scopeKey=await openAIForecastScopeKey(job.connectionId,job.generation);
  const sample=makeUtcForecastSample(new Date(asOf),source,scopeKey,currency,days);
  if (!sample) return;
  const guard=reportedForecastCaptureGuard('openai',periodStart,matureThrough,days);
  await db.batch([utcForecastWrite(db,{providerId:'openai',connectionId:job.connectionId,generation:job.generation},
    {...sample,trainingObservedAt:job.observedAt},asOf,clock,guard)]);
}
