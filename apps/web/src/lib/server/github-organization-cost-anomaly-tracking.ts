import { githubScheduledProductOptIn, loadGitHubScheduledProducts } from './github-product-anomaly-evidence.ts';
import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubOrganizationSummarySource, githubOrganizationSummaryUrl, isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from './collector.ts';
import type { CostAnomalyPending } from './cost-anomaly-incidents.ts';
import { githubPersonalMeteredMetric as metric, validGitHubCostAmount } from './github-cost-coverage.ts';
import { githubOrganizationCandidateInputsCtes, githubOrganizationReportLimit, githubOrganizationWindowReceiptsCtes } from './github-organization-cost-comparison.ts';
import { assessGitHubCostAccount, githubPersonalCostAnomalyDate } from './github-personal-cost-anomalies.ts';
import { githubAnomalyHasNoOtherBillingScope, githubAnomalySelected, githubAnomalyUnassessed, githubPersonalAnomalyEligible } from './github-personal-cost-anomaly-tracking.ts';

const latestInstant="'9999-12-31T23:59:59.999Z'";
const prefix='organization-id/';
const dayMs=86_400_000;

function orgWindow(start:string,end:string,date:string,observedThrough:string) {
  return `${githubOrganizationWindowReceiptsCtes([{start,end}],observedThrough)},
    ${githubOrganizationCandidateInputsCtes(date,observedThrough)},
    org_identity AS MATERIALIZED (
      SELECT min(payer) AS payer,min(resource) FILTER (WHERE resource GLOB 'organization-id/*') AS organization
      FROM receipts HAVING count(DISTINCT payer)=1 AND count(DISTINCT resource) FILTER (WHERE resource GLOB 'organization-id/*')=1
        AND (SELECT count(*) FROM candidate_inputs)<=${githubOrganizationReportLimit}
    ), org_days AS MATERIALIZED (
      SELECT date,max(amount) AS amount,max(observedAt) FILTER (WHERE amount IS NOT NULL) AS observedAt,
        max(sourceRecordKey) FILTER (WHERE amount IS NOT NULL) AS sourceKey
      FROM receipts GROUP BY date HAVING max(damagedLatest)=0 AND count(amount)=1
    )`;
}

function orgSnapshot(observedThrough:string) {
  const start="strftime('%Y-%m-%dT00:00:00.000Z',?4,'-28 days')";
  const end="strftime('%Y-%m-%dT00:00:00.000Z',?4,'+1 day')";
  return `scope AS MATERIALIZED (SELECT c.id FROM connections c WHERE c.id=?1 AND ${githubAnomalySelected}
      AND ${githubAnomalyHasNoOtherBillingScope('organization','c',observedThrough)}),
    ${orgWindow(start,end,'?4',observedThrough)},
    dates(day) AS (SELECT date(?4,'-28 days') UNION ALL SELECT date(day,'+1 day') FROM dates WHERE day<?4),
    github_snapshot AS MATERIALIZED (
      SELECT json_array(i.payer,i.organization,json_group_array(json_object('date',d.day,'amount',r.amount,
        'observedAt',r.observedAt,'sourceKey',r.sourceKey) ORDER BY d.day)) AS proof
      FROM org_identity i CROSS JOIN dates d LEFT JOIN org_days r ON r.date=d.day GROUP BY i.payer,i.organization
    )`;
}

export const githubOrganizationAnomalyProofCtes=orgSnapshot(latestInstant);
export const githubOrganizationAnomalyProof=`(p.pending_day=date(?7,'-1 day') AND ?14=(SELECT proof FROM github_snapshot))`;

function validInstant(value:string) {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
}

export async function githubOrganizationCostAnomalyPendingWrites(db:D1Database,job:CollectionJob,page:CollectionPage,
  records:readonly CostRecord[],requestedAt:string):Promise<D1PreparedStatement[]> {
  const window=page.completedDailyCostWindow;
  const receipt=window?.accountReceipt;
  if(job.historyDate!==undefined || page.error || !window || !receipt || receipt.completeness!=='complete' ||
    !page.sources?.some(s=>s.id===githubOrganizationSummarySource && s.status==='available')) return [];
  const {billingAccountId,observedAt}=receipt;
  const id=billingAccountId.slice(prefix.length);
  if(!billingAccountId.startsWith(prefix) || !isGitHubOrganizationId(id) || !validInstant(requestedAt) || !validInstant(observedAt) ||
    observedAt<requestedAt || window.end!==requestedAt.slice(0,10) || window.end!==observedAt.slice(0,10)) return [];
  const end=window.end+'T00:00:00.000Z';
  const start=new Date(Date.parse(end)-dayMs).toISOString();
  if(start.slice(0,10)!==window.start) return [];
  const payer=await accountKey('github',id);
  const key=JSON.stringify([metric,billingAccountId,'USD',start,end]);
  const row=records.find(r=>r.connectionId===job.connectionId && r.sourceRecordKey===key);
  if(!row || row.billingAccountKey!==payer || row.metricId!==metric || row.billingCurrency!=='USD' ||
    row.chargePeriodStart!==start || row.chargePeriodEnd!==end || row.observedAt!==observedAt ||
    row.sourceRef!==githubOrganizationSummaryUrl || row.sourceType!=='provider_api' || row.mappingVersion!=='github/1' ||
    row.grain!=='daily' || row.scope!=='account' || row.completeness!=='complete' || row.sourceRevision!==null ||
    row.resourceId!==null || row.billedCost!==null || !validGitHubCostAmount(row.reportedCost) || row.reportedCost.startsWith('-')) return [];
  return [db.prepare(`WITH scope AS MATERIALIZED (SELECT c.id,c.generation FROM connections c
      WHERE c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND ${githubAnomalySelected}
        AND ${githubAnomalyHasNoOtherBillingScope('organization','c',latestInstant)}),
    ${orgWindow('?4','?5','date(?4)',latestInstant)},
    candidate AS (SELECT d.date AS pending_day,i.payer AS pending_billing_account_key
      FROM org_identity i CROSS JOIN org_days d WHERE i.payer=?6 AND i.organization=?10
        AND d.sourceKey=?7 AND d.observedAt=?8 AND d.amount=?9)
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,
      pending_at,pending_billing_account_key,pending_source_record_key,pending_reported_cost)
    SELECT c.id,'${metric}','USD',p.pending_day,c.generation,hex(randomblob(16)),?8,?6,?7,?9
    FROM candidate p CROSS JOIN scope c WHERE ${githubAnomalyUnassessed}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_billing_account_key=excluded.pending_billing_account_key,pending_source_record_key=excluded.pending_source_record_key,
      pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR last_assessed_day<excluded.pending_day)
      AND (pending_day IS NULL OR pending_day<excluded.pending_day OR (pending_day=excluded.pending_day
        AND (pending_generation<>excluded.pending_generation OR pending_at<excluded.pending_at)))`)
    .bind(job.connectionId,job.generation,job.leaseToken,start,end,payer,key,observedAt,row.reportedCost,billingAccountId)];
}

type Day={date:string;amount:string|null;sourceKey:string|null;observedAt:string|null};

export async function loadGitHubOrganizationCostIncidentAssessment(db:D1Database,pending:CostAnomalyPending,now:Date) {
  const {date,billingAccountKey,sourceRecordKey,reportedCost,observedThrough}=pending;
  const cutoff=now.toISOString();
  if(pending.provider!=='github' || pending.metricId!==metric || pending.currency!=='USD' || date!==githubPersonalCostAnomalyDate(undefined,now) ||
    observedThrough>cutoff || !billingAccountKey || !sourceRecordKey || !validGitHubCostAmount(reportedCost) || reportedCost.startsWith('-')) return null;
  const result=await db.prepare(`WITH ${orgSnapshot('?11')}
    SELECT proof,${githubScheduledProductOptIn} AS productOptIn FROM github_snapshot CROSS JOIN cost_anomaly_progress p JOIN connections c ON c.id=p.connection_id
    WHERE p.connection_id=?1 AND p.metric_id=?2 AND p.currency=?3 AND p.pending_day=?4 AND p.pending_generation=?5
      AND p.pending_token=?6 AND p.pending_at=?7 AND p.pending_billing_account_key=?8 AND p.pending_source_record_key=?9
      AND p.pending_reported_cost=?10 AND ${githubPersonalAnomalyEligible}`)
    .bind(pending.connectionId,pending.metricId,pending.currency,date,pending.generation,pending.token,observedThrough,
      billingAccountKey,sourceRecordKey,reportedCost,cutoff).first<{proof:string;productOptIn:number}>();
  if(!result) return null;
  const [payer,organization,days]:[string,string,Day[]]=JSON.parse(result.proof);
  const id=organization.slice(prefix.length);
  const start=date+'T00:00:00.000Z',end=new Date(Date.parse(start)+dayMs).toISOString();
  if(!isGitHubOrganizationId(id) || payer!==billingAccountKey || await accountKey('github',id)!==payer ||
    JSON.stringify([metric,organization,'USD',start,end])!==sourceRecordKey) return null;
  const candidate=days.at(-1);
  if(candidate?.date!==date || candidate.amount!==reportedCost || candidate.sourceKey!==sourceRecordKey || candidate.observedAt!==observedThrough) return null;
  const samples=days.flatMap(({date,amount})=>amount===null ? [] : [{date,amount}]);
  const account=await assessGitHubCostAccount(db,date,samples);
  if(account.kind==='unavailable') return null;
  const previous=days.at(-2)?.amount;
  const products=result.productOptIn ? await loadGitHubScheduledProducts(db,pending.connectionId,payer,organization,days,account,cutoff) : undefined;
  return {account,proof:result.proof,...(products && {products}),previousComparableAmount:previous && !previous.startsWith('-') ? previous : null};
}
