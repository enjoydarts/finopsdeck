import type { CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { previousUtcDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { loadDailyCostEvidence } from './daily-cost-evidence.ts';
import { reportedForecastCaptureGuard } from './reported-forecast-proof.ts';
import { makeUtcForecastSample, utcForecastWrite } from './utc-forecast-samples.ts';

type Job = {connectionId:string;generation:number;observedAt:string;historyDate?:string};
const source=utcDailyReportedCostSources.oci;

export async function captureOciForecast(db:D1Database,job:Job,records:readonly CostRecord[],clock?:()=>string) {
  if (job.historyDate!==undefined || !records.length) return;
  const asOf=clock?.() ?? new Date().toISOString();
  const issued=new Date(asOf);
  if (!Number.isFinite(issued.getTime()) || issued.toISOString()!==asOf) return;
  const today=asOf.slice(0,10);
  if (job.observedAt.slice(0,10)!==today || job.observedAt>asOf || Number(today.slice(8))<=3+source.maturityDays) return;
  const periodStart=today.slice(0,7)+'-01';
  const shifted=new Date(issued.getTime()-source.maturityDays*86_400_000).toISOString();
  const {periodStart:lastStart,periodEnd:lastEnd}=previousUtcDay(shifted);
  const matureThrough=lastEnd.slice(0,10);

  // A currency-only fallback supplies complete tenancy costs even when the service and resource report is partial.
  const anchors=records.filter(r=>r.connectionId===job.connectionId && r.metricId===source.metricId &&
    r.chargePeriodStart===lastStart && r.chargePeriodEnd===lastEnd && r.observedAt===job.observedAt &&
    r.mappingVersion==='oci/1' && r.sourceRef===source.sourceRef && r.sourceType==='provider_api' && r.sourceRevision===null &&
    r.scope==='account' && r.grain==='daily' && r.resourceId===null && r.completeness==='complete' && r.billedCost===null &&
    r.reportedCost!==null && r.billingAccountKey && /^[a-f0-9]{64}$/.test(r.billingAccountKey) &&
    /^[A-Z]{3}$/.test(r.billingCurrency) && r.sourceRecordKey===JSON.stringify([source.metricId,'account',r.billingCurrency,lastStart,lastEnd]));
  if (!anchors.length) return;
  const saved=await db.prepare('SELECT currency FROM utc_forecast_samples WHERE connection_id=? AND forecast_date=?')
    .bind(job.connectionId,today).all<{currency:string}>();
  const existing=new Set(saved.results.map(r=>r.currency));
  const currencies=Map.groupBy(anchors.filter(r=>!existing.has(r.billingCurrency)),r=>r.billingCurrency);
  if (!currencies.size) return;
  const report=await loadDailyCostEvidence(db,{provider:'oci',connectionId:job.connectionId,start:periodStart,end:matureThrough,
    observedThrough:asOf,canonicalObservedAt:true,limitReportedAmount:true,includeReportedForecastIdentity:true});
  if (report.state!=='ready' || report.reportedForecastIdentity?.generation!==job.generation || !report.reportedForecastIdentity.billingAccountKey) return;
  const payer=report.reportedForecastIdentity.billingAccountKey;
  const training=Map.groupBy(report.rows.filter(r=>r.forecastEligible),r=>r.currency);
  const writes:D1PreparedStatement[]=[];
  for (const [currency,candidates] of currencies) {
    const [anchor]=candidates;
    if (candidates.length!==1 || anchor?.billingAccountKey!==payer) continue;
    const days=training.get(currency);
    const last=days?.at(-1);
    if (!days || !last || last.sourceRecordKey!==anchor.sourceRecordKey || last.observedAt!==anchor.observedAt ||
      last.amount!==anchor.reportedCost) continue;
    const sample=makeUtcForecastSample(issued,'oci_cost_analysis',payer,currency,days);
    if (sample) writes.push(utcForecastWrite(db,{...job,providerId:'oci'},sample,asOf,clock,
      reportedForecastCaptureGuard('oci',periodStart,matureThrough,days)));
  }
  if (writes.length) await db.batch(writes);
}
