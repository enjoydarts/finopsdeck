import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { latestHistoryDate } from './history.ts';
import {
  isOpenRouterLedgerAmount, openRouterActivityMetric, openRouterDayJoins, openRouterLedgerKeySql, openRouterMatchedAmount
} from './openrouter-activity-evidence.ts';

const selectedConnection = `c.provider_id='openrouter' AND c.status<>'paused' AND c.id=(
  SELECT openrouter_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;
export const openRouterAnomalyEligible = `p.metric_id='${openRouterActivityMetric}' AND p.currency='USD'
  AND p.connection_id=c.id AND p.pending_generation=c.generation AND p.pending_token IS NOT NULL AND ${selectedConnection}
  AND p.pending_billing_account_key IS NULL AND p.pending_day=date(p.pending_at,'-1 day')
  AND (p.last_assessed_day IS NULL OR p.pending_day>p.last_assessed_day)
  AND p.pending_source_record_key=${openRouterLedgerKeySql('p.pending_day')}
  AND EXISTS (SELECT 1 FROM (SELECT 1) ${openRouterDayJoins('p.connection_id','p.pending_day')}
    WHERE r.observed_at=p.pending_at AND length(p.pending_reported_cost) BETWEEN 1 AND 228
      AND p.pending_reported_cost NOT GLOB '*[^0-9.]*' AND json_valid(p.pending_reported_cost)
      AND ${openRouterMatchedAmount('p.pending_day')}=p.pending_reported_cost)`;

// Include empty days and current withdrawal markers. Rebuilding the same ordered snapshot inside the
// transition detects equally timed changes and any new evidence appearing between assessment and commit.
export const openRouterAnomalyProof = `?14=(
  WITH RECURSIVE days(date) AS (SELECT date(p.pending_day,'-28 days') UNION ALL
    SELECT date(date,'+1 day') FROM days WHERE date<p.pending_day)
  SELECT json_group_array(json_array(d.date,m.observed_at,r.observed_at,r.credit_amount,
    ${openRouterMatchedAmount('d.date')},w.observed_at) ORDER BY d.date)
  FROM days d ${openRouterDayJoins('p.connection_id','d.date')})`;

export function openRouterCostAnomalyPendingWrites(db:D1Database,job:{
  connectionId:string;generation:number;leaseToken:string;observedAt:string;historyDate?:string
},page:CollectionPage):D1PreparedStatement[] {
  const date = page.openRouterActivityDate;
  const at = job.observedAt;
  if (job.historyDate !== undefined || !date || page.error || page.nextCursor || !isOpenRouterLedgerAmount('0',at) ||
      date !== latestHistoryDate('openrouter',Date.parse(at)) ||
      !['credits','activity'].every(id=>page.sources?.some(source=>source.id===id && source.status==='available' && !source.error))) return [];
  const points = page.observations.filter(point=>point.metricId===openRouterActivityMetric);
  const [point] = points;
  if (!point || points.length!==1 || point.kind!=='cost' || point.unit!=='money' || point.currency!=='USD' ||
      point.source!=='api' || point.quality!=='actual' || point.completeness!=='complete' || point.coverage!=='account' ||
      point.resourceId!=='account' || point.observedAt!==at || point.periodStart!==date+'T00:00:00.000Z' ||
      point.periodEnd!==at.slice(0,10)+'T00:00:00.000Z' || !isOpenRouterLedgerAmount(point.value,at) || point.value.startsWith('-')) return [];

  return [db.prepare(`INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,
      pending_token,pending_at,pending_source_record_key,pending_reported_cost)
    SELECT c.id,'${openRouterActivityMetric}','USD',?4,c.generation,hex(randomblob(16)),?5,m.source_record_key,r.credit_amount
    FROM connections c ${openRouterDayJoins('c.id','?4')}
    WHERE c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND ${selectedConnection}
      AND r.observed_at=?5 AND ${openRouterMatchedAmount('?4')}=?6
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_source_record_key=excluded.pending_source_record_key,pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,date,at,addDecimal(point.value,'0'))];
}
