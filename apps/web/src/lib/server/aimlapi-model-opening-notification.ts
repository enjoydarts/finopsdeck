import { evaluateDailyCostAnomaly } from '../../../../../packages/pricing/src/anomalies.ts';
import { aimlapiOpeningSnapshotCtes } from './aimlapi-cost-anomaly-tracking.ts';
import { aimlapiModelSemantic, aimlapiMonitoredModelAmount, decodeAimlapiModelWindow } from './aimlapi-model-monitoring-evidence.ts';
import { shiftForecastDate } from './forecast-sample-model.ts';

type Snapshot={payer:string;generation:number;absolute:string;relative:number;signature:string;modelSignature:string};

export async function loadAimlapiModelOpeningEvidence(db:D1Database,connectionId:string,date:string,model:string,now:Date) {
  const start=shiftForecastDate(date,-28),end=shiftForecastDate(date,1),asOf=now.toISOString();
  const ctes=aimlapiOpeningSnapshotCtes('?1','?2','?3','?4',"'9999-12-31T23:59:59.999Z'",true);
  const row=await db.prepare(`WITH RECURSIVE ${ctes}
    SELECT a.payer,a.generation,a.absolute,a.relative,a.signature,w.modelSignature FROM aimlapi_snapshot a CROSS JOIN aimlapi_model_window w`)
    .bind(connectionId,start,end,asOf).first<Snapshot>();
  if (!row) return null;
  const {payer,generation,signature,modelSignature}=row;
  const days=decodeAimlapiModelWindow(modelSignature,asOf);
  const modelSemantic=days ? aimlapiModelSemantic(payer,generation,model,days) : null;
  const proof=JSON.stringify({start,end,signature,modelSignature,modelSemantic});
  const candidate=days?.at(-1);
  const samples=days?.map(day=>({date:day.date,amount:aimlapiMonitoredModelAmount(day,model)}));
  const series=samples && candidate?.date===date && candidate.resources?.some(r=>r.id===model)
    ? {receiptState:'comparable' as const,assessment:evaluateDailyCostAnomaly({date,currency:'USD',samples,
      minimumAbsoluteIncrease:row.absolute,minimumRelativeIncreaseBps:row.relative})} : null;
  return {series,proof,billingAccountKey:payer};
}
