import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { previousUtcDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { githubAccountIdPattern, githubOrganizationSummarySource, githubOrganizationSummaryUrl, githubPersonalSummarySource,
  githubPersonalSummaryUrl, isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { githubPersonalReceiptCtes, loadGitHubOverviewCostEvidence } from './github-cost-comparison.ts';
import { githubPersonalMeteredMetric, validGitHubCostAmount } from './github-cost-coverage.ts';
import { githubOrganizationWindowReceiptsCtes } from './github-organization-cost-comparison.ts';
import { githubAnomalyHasNoOtherBillingScope, githubPersonalComparableReceipt } from './github-personal-cost-anomaly-tracking.ts';
import { makeUtcForecastSample, utcForecastWrite } from './utc-forecast-samples.ts';

type BillingKind='personal'|'organization';
export function githubForecastSource(kind:BillingKind) {
  return kind==='personal' ? 'github_personal_metered' : 'github_organization_metered';
}

// Re-read the selected credential and its payer's competing receipts inside the issuing transaction.
// Include observation times and source keys so even an equal-amount revision invalidates the earlier read.
function forecastProof(kind:BillingKind) {
  const latest="'9999-12-31T23:59:59.999Z'";
  const scope=`scope AS MATERIALIZED (SELECT c.id FROM connections c WHERE c.id=?1 AND c.provider_id='github'
    AND ${githubAnomalyHasNoOtherBillingScope(kind,'c',latest)})`;
  const start="substr(?4,1,7)||'-01T00:00:00.000Z'";
  const end="?4||'T00:00:00.000Z'";
  if (kind==='personal') return `${scope}, ${githubPersonalReceiptCtes(start,end,latest)},
    forecast_days AS (
      SELECT substr(r.charge_period_start,1,10) AS date,r.source_record_key AS sourceKey,r.observed_at AS observedAt,r.reported_cost AS amount
      FROM receipts r CROSS JOIN stats s WHERE s.accountKey=?7 AND s.accountUser=?14 AND ${githubPersonalComparableReceipt}
    )`;
  return `${scope}, ${githubOrganizationWindowReceiptsCtes([{start,end}],latest)},
    forecast_days AS (
      SELECT r.date,r.sourceRecordKey AS sourceKey,r.observedAt,r.amount FROM receipts r
      WHERE r.amount IS NOT NULL AND r.payer=?7
        AND NOT EXISTS (SELECT 1 FROM receipts bad WHERE bad.date=r.date AND bad.damagedLatest)
        AND NOT EXISTS (SELECT 1 FROM receipts other WHERE other.payer<>?7 OR
          (other.resource GLOB 'organization-id/*' AND other.resource<>?14))
    )`;
}

function validInstant(value:string) {
  const millis=Date.parse(value);
  return Number.isFinite(millis) && new Date(millis).toISOString()===value;
}

type ForecastJob={connectionId:string;generation:number;observedAt:string;historyDate?:string};

export async function captureGitHubForecast(db:D1Database,job:ForecastJob,page:CollectionPage,records:readonly CostRecord[],
  clock?:()=>string) {
  const window=page.completedDailyCostWindow;
  const receipt=window?.accountReceipt;
  if (job.historyDate!==undefined || page.error || page.nextCursor || !window || receipt?.completeness!=='complete') return;
  const {billingAccountId,observedAt}=receipt;
  const personal=billingAccountId.startsWith('user/');
  const kind=personal ? 'personal' : 'organization';
  const orgId=billingAccountId.slice('organization-id/'.length);
  if (personal ? !githubAccountIdPattern.test(billingAccountId.slice(5)) :
    !billingAccountId.startsWith('organization-id/') || !isGitHubOrganizationId(orgId)) return;
  const source=personal ? githubPersonalSummarySource : githubOrganizationSummarySource;
  if (!page.sources?.some(s=>s.id===source && s.status==='available')) return;
  const asOf=clock?.() ?? new Date().toISOString();
  if (!validInstant(asOf) || !validInstant(job.observedAt) || !validInstant(observedAt)) return;
  const today=asOf.slice(0,10);
  const closed=previousUtcDay(asOf);
  if (Number(today.slice(8))<=3 || observedAt<job.observedAt || observedAt>asOf ||
      job.observedAt.slice(0,10)!==today || observedAt.slice(0,10)!==today ||
      window.start!==closed.periodStart.slice(0,10) || window.end!==today) return;
  const payer=await accountKey('github',personal ? billingAccountId : orgId);
  const key=JSON.stringify([githubPersonalMeteredMetric,billingAccountId,'USD',closed.periodStart,closed.periodEnd]);
  const record=records.find(r=>r.connectionId===job.connectionId && r.sourceRecordKey===key);
  if (!record || record.billingAccountKey!==payer || record.metricId!==githubPersonalMeteredMetric ||
      record.sourceRef!==(personal ? githubPersonalSummaryUrl : githubOrganizationSummaryUrl) ||
      record.billingCurrency!=='USD' || record.mappingVersion!=='github/1' || record.sourceType!=='provider_api' ||
      record.scope!=='account' || record.grain!=='daily' || record.completeness!=='complete' || record.billedCost!==null ||
      record.sourceRevision!==null || record.resourceId!==null || record.chargePeriodStart!==closed.periodStart ||
      record.chargePeriodEnd!==closed.periodEnd || record.observedAt!==observedAt || !validGitHubCostAmount(record.reportedCost)) return;

  const saved=await db.prepare("SELECT 1 FROM utc_forecast_samples WHERE connection_id=? AND forecast_date=? AND currency='USD'")
    .bind(job.connectionId,today).first();
  if (saved) return;
  const report=await loadGitHubOverviewCostEvidence(db,{start:today.slice(0,7)+'-01',end:today,observedThrough:asOf,
    connectionId:job.connectionId,includeForecastIdentity:true});
  const last=report.rows.at(-1);
  if (report.state!=='ready' || report.forecastIdentity?.kind!==kind || report.forecastIdentity.payer!==payer ||
      last?.sourceRecordKey!==key || last.observedAt!==observedAt || last.amount!==record.reportedCost) return;
  const sample=makeUtcForecastSample(new Date(asOf),githubForecastSource(kind),payer,'USD',report.rows);
  if (!sample) return;
  const proof=JSON.stringify(report.rows.map(r=>[r.date,r.sourceRecordKey,r.observedAt,r.amount]));
  const guard={ctes:forecastProof(kind),current:`?15=(SELECT json_group_array(json_array(date,sourceKey,observedAt,amount)
    ORDER BY date) FROM forecast_days)`,args:[billingAccountId,proof]};
  await db.batch([utcForecastWrite(db,{providerId:'github',connectionId:job.connectionId,generation:job.generation},
    sample,asOf,clock,guard)]);
}
