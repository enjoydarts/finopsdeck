import type { CostRecord } from '../../../../../packages/plugin-sdk/src/cost.ts';
import { pacificDay, previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { forecastRatio } from '../../../../../packages/pricing/src/decimal.ts';
import type { CollectionJob } from './collector.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { loadVercelBudgetEvidence, vercelBudgetProofCtes, vercelBudgetProofCurrent } from './vercel-budget-evidence.ts';

export async function captureVercelForecastSample(db:D1Database, job:CollectionJob, record:CostRecord, clock?:()=>string) {
  if (job.historyDate!==undefined || record.connectionId!==job.connectionId || record.mappingVersion!=='vercel/2' ||
      record.metricId!==vercelBilledMetric || !record.billingAccountKey || record.billedCost===null) return;
  const asOf=clock?.() ?? new Date().toISOString();
  const closed=previousPacificDay(asOf);
  const forecastDate=closed.periodEnd.slice(0,10);
  if (Number(forecastDate.slice(8))<=3 || record.reportedDate!==closed.date || record.chargePeriodStart!==closed.periodStart ||
      record.chargePeriodEnd!==closed.periodEnd || record.observedAt<closed.periodEnd || record.observedAt>asOf) return;

  // Subsequent regular collections that day only need one primary-key lookup.
  const saved=await db.prepare('SELECT 1 FROM vercel_forecast_samples WHERE connection_id=? AND forecast_date=?')
    .bind(job.connectionId,forecastDate).first();
  if (saved) return;
  const scope=(await loadVercelBudgetEvidence(db,new Date(asOf),[job.connectionId])).get(job.connectionId);
  const training=scope?.forecastTraining;
  if (!scope?.assessment || scope.paused || !training || training.billingAccountKey!==record.billingAccountKey ||
      training.lastSourceRecordKey!==record.sourceRecordKey || training.lastObservedAt!==record.observedAt ||
      scope.assessment.lastDay.amount!==record.billedCost) return;

  const periodStart=scope.periodStart.slice(0,10);
  const monthDays=(Date.parse(scope.periodEnd.slice(0,10))-Date.parse(periodStart))/86_400_000;
  const daily=forecastRatio(scope.assessment.amount,1,training.observedDays);
  const monthEnd=forecastRatio(scope.assessment.amount,monthDays,training.observedDays);
  // The ledger and its peers can change between reading the exact decimal inputs and issuing the forecast.
  // D1 timestamps the insert so a delayed worker cannot issue a forecast for a day that has already closed.
  const capturedAt="coalesce(?11,strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  await db.batch([db.prepare(`WITH ${vercelBudgetProofCtes('?1','?3')}
    INSERT INTO vercel_forecast_samples(connection_id,period_start,forecast_date,billing_account_key,captured_at,
      observed_days,daily_amount,month_end_amount,model_version)
    SELECT c.id,?4,?5,?6,${capturedAt},?7,?8,?9,1 FROM connections c
    WHERE c.id=?1 AND c.provider_id='vercel' AND c.generation=?2 AND c.status<>'paused'
      AND ?10<=${capturedAt} AND ${capturedAt}<?12 AND ${vercelBudgetProofCurrent('?3')}
    ON CONFLICT(connection_id,forecast_date) DO NOTHING`)
    .bind(job.connectionId,job.generation,scope.proof,periodStart,forecastDate,training.billingAccountKey,
      training.observedDays,daily,monthEnd,asOf,clock?.() ?? null,pacificDay(forecastDate).periodEnd)]);
}
