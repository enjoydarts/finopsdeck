import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubAccountIdPattern, githubPersonalSummarySource, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from './collector.ts';
import { githubPersonalAccountEvidence, githubPersonalReceiptCtes } from './github-cost-comparison.ts';
import { githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { validGitHubCostAmount } from './github-cost-product-receipts.ts';
import { githubOrganizationAccountEvidence } from './github-organization-cost-comparison.ts';

export const githubAnomalySelected = `c.provider_id='github' AND c.status<>'paused' AND c.id=(
  SELECT github_connection_id FROM cost_anomaly_notification_settings WHERE id=1)`;
export const githubAnomalyUnassessed = `NOT EXISTS (SELECT 1 FROM github_personal_cost_anomaly_assessed_days done
  WHERE done.billing_account_key=p.pending_billing_account_key AND done.last_assessed_day>=p.pending_day)`;

export function githubAnomalyHasNoOtherBillingScope(scope:'personal'|'organization',connection:string,observedThrough:string) {
  const other = scope === 'personal' ? githubOrganizationAccountEvidence : githubPersonalAccountEvidence;
  return `NOT (${other(connection,observedThrough)})`;
}

// The key selects a proof reader. That reader verifies the full ledger evidence.
export function isGitHubOrganizationAnomalyKey(sourceKey:string|null):boolean {
  return sourceKey?.startsWith('["'+githubPersonalMeteredMetric+'","organization-id/') === true;
}

export const githubPersonalAnomalyEligible = `(p.metric_id='${githubPersonalMeteredMetric}' AND p.currency='USD'
  AND p.connection_id=c.id AND p.pending_generation=c.generation AND p.pending_token IS NOT NULL AND ${githubAnomalySelected}
  AND p.pending_day=date(p.pending_at,'-1 day') AND p.pending_billing_account_key IS NOT NULL
  AND p.pending_source_record_key IS NOT NULL AND p.pending_reported_cost IS NOT NULL AND ${githubAnomalyUnassessed})`;

export const githubPersonalComparableReceipt = `r.reported_cost IS NOT NULL AND r.absence IS NULL AND r.tied=1
  AND r.other_absence IS NULL AND r.peer_conflict_at IS NULL AND r.verified_key`;

// Inputs to the scheduler are bounded by the assessment clock. The committing transaction sees
// the whole retained window, so a later local revision or peer contradiction changes the proof.
const latestInstant = "'9999-12-31T23:59:59.999Z'";
export function githubPersonalAnomalySnapshotCtes(observedThrough:string) {
  const start = "strftime('%Y-%m-%dT00:00:00.000Z',?4,'-28 days')";
  const end = "strftime('%Y-%m-%dT00:00:00.000Z',?4,'+1 day')";
  return `scope AS MATERIALIZED (SELECT c.id FROM connections c WHERE c.id=?1
    AND ${githubAnomalyHasNoOtherBillingScope('personal','c',observedThrough)}), ${githubPersonalReceiptCtes(start,end,observedThrough)},
    github_snapshot AS MATERIALIZED (
      SELECT json_array(s.accountKey,s.accountUser,json_group_array(json_object(
        'start',r.charge_period_start,'end',r.charge_period_end,'observedAt',r.observed_at,
        'sourceKey',CASE WHEN length(CAST(r.source_record_key AS BLOB))<=256 THEN r.source_record_key END,
        'amount',CASE WHEN ${githubPersonalComparableReceipt} THEN r.reported_cost END,
        'absence',r.absence,'tied',r.tied,'otherAbsence',r.other_absence,'peerConflictAt',r.peer_conflict_at
      ) ORDER BY r.charge_period_start)) AS proof
      FROM stats s CROSS JOIN receipts r WHERE s.payerCount=1 AND s.userCount=1
      GROUP BY s.accountKey,s.accountUser)`;
}

export const githubPersonalAnomalyProofCtes = githubPersonalAnomalySnapshotCtes(latestInstant);
export const githubPersonalAnomalyProof = `(p.pending_day=date(?7,'-1 day') AND ?14=(SELECT proof FROM github_snapshot))`;

const validInstant = (value:string) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;

export async function githubPersonalCostAnomalyPendingWrites(db:D1Database,job:CollectionJob,page:CollectionPage,
  records:readonly CostRecord[],requestedAt:string):Promise<D1PreparedStatement[]> {
  const window = page.completedDailyCostWindow;
  const receipt = window?.accountReceipt;
  if (job.historyDate!==undefined || !window || !receipt || receipt.completeness!=='complete' ||
      !page.sources?.some(source=>source.id===githubPersonalSummarySource && source.status==='available')) return [];
  const {billingAccountId,observedAt} = receipt;
  if (!billingAccountId.startsWith('user/') || !githubAccountIdPattern.test(billingAccountId.slice(5)) ||
      !validInstant(requestedAt) || !validInstant(observedAt) || observedAt<requestedAt ||
      window.end!==requestedAt.slice(0,10) || window.end!==observedAt.slice(0,10)) return [];
  const end = window.end+'T00:00:00.000Z';
  const start = new Date(Date.parse(end)-86_400_000).toISOString();
  if (start.slice(0,10)!==window.start) return [];
  const payer = await accountKey('github',billingAccountId);
  const key = JSON.stringify([githubPersonalMeteredMetric,billingAccountId,'USD',start,end]);
  const record = records.find(r=>r.connectionId===job.connectionId && r.sourceRecordKey===key);
  if (!record || record.billingAccountKey!==payer || record.metricId!==githubPersonalMeteredMetric ||
      record.billingCurrency!=='USD' || record.chargePeriodStart!==start || record.chargePeriodEnd!==end ||
      record.observedAt!==observedAt || record.sourceRef!==githubPersonalSummaryUrl || record.mappingVersion!=='github/1' ||
      record.sourceType!=='provider_api' || record.completeness!=='complete' || record.sourceRevision!==null ||
      record.scope!=='account' || record.grain!=='daily' || record.resourceId!==null || record.billedCost!==null ||
      !validGitHubCostAmount(record.reportedCost) || record.reportedCost.startsWith('-')) return [];
  return [db.prepare(`WITH scope AS MATERIALIZED (SELECT c.id,c.generation FROM connections c
      WHERE (c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND ${githubAnomalySelected})
        AND ${githubAnomalyHasNoOtherBillingScope('personal','c',latestInstant)}),
    ${githubPersonalReceiptCtes('?4','?5',latestInstant)},
    candidate AS (SELECT r.connection_id,substr(r.charge_period_start,1,10) AS pending_day,r.billing_account_key AS pending_billing_account_key
      FROM receipts r WHERE r.billing_account_key=?6 AND r.source_record_key=?7 AND r.observed_at=?8
        AND r.reported_cost=?9 AND ${githubPersonalComparableReceipt})
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    SELECT c.id,'${githubPersonalMeteredMetric}','USD',p.pending_day,c.generation,hex(randomblob(16)),?8,?6,?7,?9
    FROM candidate p JOIN scope c ON c.id=p.connection_id WHERE ${githubAnomalyUnassessed}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_billing_account_key=excluded.pending_billing_account_key,pending_source_record_key=excluded.pending_source_record_key,
      pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,start,end,payer,key,observedAt,record.reportedCost)];
}
