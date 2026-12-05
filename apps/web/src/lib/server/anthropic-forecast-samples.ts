import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { utcDailyVariableCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { dailyCostLedgerCtes, dailyCostReportLimit } from './daily-cost-evidence.ts';
import { countForecastDays, shiftForecastDate, storedAmount } from './forecast-sample-model.ts';
import { makeUtcForecastSample, utcForecastWrite } from './utc-forecast-samples.ts';

const {metricId,sourceRef,mappingVersion,currency}=utcDailyVariableCostSources[0];
const source='anthropic_organization_analytics';
const midnight=(date:string)=>date+'T00:00:00.000Z';
type ForecastJob={connectionId:string;generation:number;observedAt:string;historyDate?:string};

export function anthropicForecastScopeKey(connectionId:string,generation:number) {
  // Ungrouped Analytics omits organization identity. A credential change starts a new comparison scope.
  return accountKey('anthropic',JSON.stringify([connectionId,generation]));
}

function canonicalInstant(value:string) {
  const time=Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString()===value;
}

function trainingPrefix(job:ForecastJob,records:readonly CostRecord[],start:string,today:string) {
  const expectedDays=countForecastDays(start,today);
  if (expectedDays<3) return null;
  const startAt=midnight(start),endAt=midnight(today);
  const candidates=records.filter(row=>row.metricId===metricId && row.chargePeriodStart!==null &&
    row.chargePeriodStart>=startAt && row.chargePeriodStart<endAt)
    .sort((a,b)=>a.chargePeriodStart!.localeCompare(b.chargePeriodStart!));
  if (candidates.length!==expectedDays) return null;
  const {observedAt,sourceRevision}=candidates[0]!;
  if (!sourceRevision || !canonicalInstant(sourceRevision) || sourceRevision<endAt || sourceRevision>observedAt ||
      !canonicalInstant(observedAt) || observedAt.slice(0,10)!==today || observedAt>job.observedAt) return null;
  const days=[];
  const receipts=[];
  for (const [index,row] of candidates.entries()) {
    const date=shiftForecastDate(start,index);
    const chargeStart=midnight(date),chargeEnd=midnight(shiftForecastDate(date,1));
    const amount=row.reportedCost;
    if (row.connectionId!==job.connectionId || row.sourceType!=='provider_api' || row.sourceRef!==sourceRef ||
        row.mappingVersion!==mappingVersion || row.scope!=='account' || row.grain!=='daily' ||
        row.resourceId!==null || row.billingAccountKey!==null || row.billingCurrency!==currency ||
        row.billedCost!==null || row.completeness!=='complete' || row.chargePeriodStart!==chargeStart ||
        row.chargePeriodEnd!==chargeEnd || row.observedAt!==observedAt || row.sourceRevision!==sourceRevision ||
        row.sourceRecordKey!==JSON.stringify([metricId,'account',currency,chargeStart,chargeEnd]) ||
        !amount || amount.length>228 || !storedAmount(amount)) return null;
    days.push({date,currency,amount});
    receipts.push([chargeStart,row.sourceRecordKey,observedAt,sourceRevision,amount]);
  }
  return {days,receipts,observedAt};
}

function captureGuard(start:string,today:string,receipts:readonly string[][],snapshotAt:string) {
  // Rank even revisions committed since this response. A changed winner prevents issuance.
  const ledger=dailyCostLedgerCtes('anthropic',{
    metric:"'"+metricId+"'",mapping:"'"+mappingVersion+"'",ref:"'"+sourceRef+"'",
    start:'?14',end:'?15',through:"'9999-12-31T23:59:59.999Z'",boundedForecast:true
  });
  const ctes=`scope AS (SELECT 1 AS count,?1 AS id), ${ledger}, winners AS (
    SELECT charge_period_start,source_record_key,observed_at,source_revision,amount
    FROM ranked WHERE revision=1
    GROUP BY charge_period_start HAVING COUNT(*)=1 AND billing_account_key IS NULL
      AND typeof(amount)='text' AND length(CAST(amount AS BLOB))<=228 AND observed_at<=?11
  )`;
  const current=`c.last_collected_at=?17 AND (SELECT count(*) FROM inputs)<=${dailyCostReportLimit}
    AND (SELECT count(*) FROM winners)=?8
    AND (SELECT json_group_array(json_array(charge_period_start,source_record_key,observed_at,source_revision,amount)
      ORDER BY charge_period_start) FROM winners)=?16`;
  return {ctes,current,args:[midnight(start),midnight(today),JSON.stringify(receipts),snapshotAt]};
}

export async function captureAnthropicForecast(db:D1Database,job:ForecastJob,page:CollectionPage,records:readonly CostRecord[],
  clock?:()=>string) {
  if (job.historyDate!==undefined || page.nextCursor ||
      !page.sources?.some(entry=>entry.id==='/v1/organizations/analytics/cost' && entry.status==='available' && !entry.error)) return;
  if (!canonicalInstant(job.observedAt)) return;
  const today=job.observedAt.slice(0,10);
  const start=today.slice(0,7)+'-01';
  const prefix=trainingPrefix(job,records,start,today);
  if (!prefix) return;
  const asOf=clock?.() ?? new Date().toISOString();
  if (!canonicalInstant(asOf) || today!==asOf.slice(0,10) || job.observedAt>asOf) return;
  const saved=await db.prepare('SELECT 1 FROM utc_forecast_samples WHERE connection_id=? AND forecast_date=? AND currency=?')
    .bind(job.connectionId,today,currency).first();
  if (saved) return;
  const scope=await anthropicForecastScopeKey(job.connectionId,job.generation);
  const sample=makeUtcForecastSample(new Date(asOf),source,scope,currency,prefix.days);
  if (!sample) return;
  await db.batch([utcForecastWrite(db,{providerId:'anthropic',connectionId:job.connectionId,generation:job.generation},
    {...sample,trainingObservedAt:prefix.observedAt},asOf,clock,captureGuard(start,today,prefix.receipts,job.observedAt))]);
}
