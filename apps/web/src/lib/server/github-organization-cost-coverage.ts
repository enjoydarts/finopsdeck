import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubOrganizationSummarySource, githubOrganizationSummaryUrl, isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import type { CollectionJob } from './collector.ts';
import { activeGitHubPersonalDay, canonicalGitHubLedgerAmount, githubPersonalMeteredMetric as metric,
  validGitHubCostAmount } from './github-cost-coverage.ts';
import { historyDate } from './history.ts';

export const githubOrganizationAbsenceVersion = 'github/organization-absence';
export const githubOrganizationConflictVersion = 'github/organization-conflict';
export const githubOrganizationMarkerCompletenessTie = `excluded.mapping_version='${githubOrganizationAbsenceVersion}'
  AND excluded.observed_at=cost_records.observed_at AND excluded.completeness='partial' AND cost_records.completeness='unknown'`;

export function githubOrganizationMarkerKey(alias:string,conflict=false) {
  return `json_array('${githubOrganizationAbsenceVersion}',${alias}.billing_account_key,${alias}.charge_period_start${conflict ? ", '"+githubOrganizationConflictVersion+"'" : ''})`;
}

function organizationId(resource:string) {
  return `((${resource} GLOB 'organization-id/[1-9]*' AND length(${resource}) BETWEEN 17 AND 32)
    AND (instr(${resource},char(0))=0 AND substr(${resource},17) NOT GLOB '*[^0-9]*'
      AND CAST(substr(${resource},17) AS INTEGER)<=${Number.MAX_SAFE_INTEGER}))`;
}

// Keep the shared predicates explicit so SQLite can use the same partial index for money and absences.
export function organizationEvidence(alias:string) {
  return `((${alias}.metric_id='${metric}' AND ${alias}.source_type='provider_api' AND ${alias}.source_ref='${githubOrganizationSummaryUrl}')
    AND (${alias}.billing_account_key IS NOT NULL AND ${alias}.scope='account' AND ${alias}.grain='daily'))`;
}

function payerDay(alias:string) {
  return `((length(CAST(${alias}.billing_account_key AS BLOB))=64 AND instr(${alias}.billing_account_key,char(0))=0
    AND ${alias}.billing_account_key NOT GLOB '*[^a-f0-9]*')
    AND (${alias}.charge_period_start=strftime('%Y-%m-%dT00:00:00.000Z',${alias}.charge_period_start,'+0 days')
    AND ${alias}.charge_period_end=strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.charge_period_start,'+1 day')
    AND ${alias}.observed_at=strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.observed_at,'+0 days'))
    AND (${alias}.observed_at>=${alias}.charge_period_end AND ${alias}.billing_currency='USD' AND ${alias}.billed_cost IS NULL))`;
}

function amountPayload(alias:string) {
  const resource = `(${alias}.source_record_key ->> 1)`;
  // Pre-migration App rows have a verified payer hash but the original login in their source key.
  return `((${alias}.mapping_version='github/1' AND ${alias}.resource_id IS NULL AND ${alias}.source_revision IS NULL
    AND ${alias}.completeness='complete') AND (${canonicalGitHubLedgerAmount(alias)})
    AND CASE WHEN length(${alias}.source_record_key)<=256 AND json_valid(${alias}.source_record_key) THEN
      ${alias}.source_record_key=json_array('${metric}',${resource},'USD',${alias}.charge_period_start,${alias}.charge_period_end)
      AND (${organizationId(resource)} OR (${resource} GLOB 'organization/[a-z0-9]*'
        AND length(${resource}) BETWEEN 14 AND 52 AND (instr(${resource},char(0))=0 AND substr(${resource},14) NOT GLOB '*[^a-z0-9-]*'))) END)`;
}

export function verifiedGitHubOrganizationAmount(alias='m') {
  return `(${organizationEvidence(alias)} AND ${payerDay(alias)} AND ${amountPayload(alias)})`;
}

function absencePayload(alias:string) {
  return `((${alias}.mapping_version='${githubOrganizationAbsenceVersion}' AND ${alias}.completeness IN ('unknown','partial')
    AND ${alias}.reported_cost IS NULL) AND ${organizationId(alias+'.resource_id')}
    AND ${alias}.source_record_key IN (${githubOrganizationMarkerKey(alias)},${githubOrganizationMarkerKey(alias,true)}))`;
}

export function githubOrganizationAbsence(alias:string) {
  return `(${organizationEvidence(alias)} AND ${payerDay(alias)} AND ${absencePayload(alias)})`;
}

function currentAmount(alias:string,asOf?:string) {
  // Preserve matching receipts on distinct credentials for scoped reads. For equal aliases on one
  // credential the canonical numeric key sorts first. Equal-time differing amounts withhold both.
  return `NOT EXISTS (SELECT 1 FROM cost_records orgRevision WHERE ${organizationEvidence('orgRevision')}
    AND orgRevision.billing_account_key=${alias}.billing_account_key AND orgRevision.charge_period_start=${alias}.charge_period_start
    AND orgRevision.charge_period_end=${alias}.charge_period_end AND orgRevision.observed_at>=${alias}.observed_at
    ${asOf ? 'AND orgRevision.observed_at<='+asOf : ''} AND ${payerDay('orgRevision')}
    AND (CASE WHEN orgRevision.mapping_version='${githubOrganizationAbsenceVersion}' THEN ${absencePayload('orgRevision')}
      WHEN orgRevision.observed_at>${alias}.observed_at OR orgRevision.reported_cost<>${alias}.reported_cost OR
        (orgRevision.connection_id=${alias}.connection_id AND orgRevision.source_record_key<${alias}.source_record_key)
      THEN ${amountPayload('orgRevision')} ELSE 0 END))`;
}

export function activeGitHubOrganizationLedgerDay(asOf?:string,alias='m') {
  return `(CASE WHEN ${alias}.mapping_version='${githubOrganizationAbsenceVersion}' THEN 0
    WHEN ${verifiedGitHubOrganizationAmount(alias)} THEN ${currentAmount(alias,asOf)} ELSE 1 END)`;
}

export function activeGitHubOrganizationDay(alias='m') {
  // A slug alone cannot identify an organization. Seek the observation's own ledger row before
  // consulting the payer index. Legacy observations sometimes compacted equal, repeated amounts.
  const legacy = `${alias}.resource_id GLOB 'organization/*'`;
  return `(CASE WHEN ${alias}.metric_id='${metric}' AND ${alias}.coverage='account' AND ${alias}.source='api'
    AND ${alias}.currency='USD' AND (${legacy} OR ${alias}.resource_id GLOB 'organization-id/*') THEN COALESCE((
      SELECT orgOwn.reported_cost=${alias}.value AND (orgOwn.observed_at=${alias}.observed_at OR
        (${legacy} AND orgOwn.observed_at>${alias}.observed_at)) AND ${currentAmount('orgOwn')}
      FROM cost_records orgOwn WHERE orgOwn.connection_id=${alias}.connection_id
        AND orgOwn.source_record_key=json_array(${alias}.metric_id,${alias}.resource_id,${alias}.currency,${alias}.period_start,${alias}.period_end)
        AND ${verifiedGitHubOrganizationAmount('orgOwn')}), ${legacy}) ELSE 1 END)`;
}

export function activeGitHubCostDay(alias='m') {
  return `(${activeGitHubPersonalDay(alias)} AND ${activeGitHubOrganizationDay(alias)})`;
}

export async function githubOrganizationCoverageWrites(db:D1Database,job:CollectionJob,page:CollectionPage,records:readonly CostRecord[]) {
  const window = page.completedDailyCostWindow;
  const receipt = window?.accountReceipt;
  if (!window || !receipt || !historyDate(window.start) || !historyDate(window.end) ||
      Date.parse(window.end)-Date.parse(window.start)!==86_400_000 ||
      (job.historyDate !== undefined ? window.start!==job.historyDate : window.end!==job.observedAt.slice(0,10))) return [];
  const {billingAccountId,observedAt,completeness} = receipt;
  const prefix = 'organization-id/';
  if (!billingAccountId.startsWith(prefix) || !isGitHubOrganizationId(billingAccountId.slice(prefix.length))) return [];
  const at = Date.parse(observedAt);
  if (!Number.isFinite(at) || new Date(at).toISOString()!==observedAt || at<Date.parse(window.end)) return [];
  const status = page.sources?.find(source=>source.id===githubOrganizationSummarySource)?.status;
  const complete = completeness==='complete';
  if (!(complete && status==='available' || completeness==='partial' && (status==='available' || status==='no_data') ||
      completeness==='unknown' && status==='no_data')) return [];

  const start = window.start+'T00:00:00.000Z', end = window.end+'T00:00:00.000Z';
  const payer = await accountKey('github',billingAccountId.slice(prefix.length));
  const moneyKey = JSON.stringify([metric,billingAccountId,'USD',start,end]);
  const key = [githubOrganizationAbsenceVersion,payer,start];
  let conflicting = '';
  const args:string[] = [];
  if (complete) {
    const row = records.find(r=>r.connectionId===job.connectionId && r.sourceRecordKey===moneyKey);
    if (!row || row.billingAccountKey!==payer || row.metricId!==metric || row.billingCurrency!=='USD' ||
        row.chargePeriodStart!==start || row.chargePeriodEnd!==end || row.observedAt!==observedAt ||
        row.sourceRef!==githubOrganizationSummaryUrl || row.sourceType!=='provider_api' || row.mappingVersion!=='github/1' ||
        row.grain!=='daily' || row.scope!=='account' || row.completeness!=='complete' ||
        row.sourceRevision!==null || row.resourceId!==null || row.billedCost!==null || !validGitHubCostAmount(row.reportedCost)) return [];
    key.push(githubOrganizationConflictVersion);
    // The ledger keeps the first amount at an equal receipt instant. Bind the comparison to
    // the retained receipt, then seek any contradicting amount, including the retained row itself.
    conflicting = `AND EXISTS (SELECT 1 FROM cost_records own WHERE own.connection_id=c.id AND own.source_record_key=?
      AND own.billing_account_key=? AND own.observed_at=? AND ${verifiedGitHubOrganizationAmount('own')}
      AND EXISTS (SELECT 1 FROM cost_records orgPeer WHERE orgPeer.billing_account_key=own.billing_account_key
        AND orgPeer.charge_period_start=own.charge_period_start AND orgPeer.charge_period_end=own.charge_period_end
        AND orgPeer.observed_at=own.observed_at AND orgPeer.reported_cost<>? AND ${verifiedGitHubOrganizationAmount('orgPeer')}))`;
    args.push(moneyKey,payer,observedAt,row.reportedCost);
  }
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h WHERE h.connection_id=c.id
    AND h.status='pending' AND h.next_date=?)` : '';
  return [db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT c.id,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account',?,? FROM connections c
    WHERE c.id=? AND c.provider_id='github' AND c.generation=? AND c.lease_token=? AND c.status<>'paused' ${historyGuard} ${conflicting}
    ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at,completeness=excluded.completeness
    WHERE excluded.observed_at>cost_records.observed_at OR (${githubOrganizationMarkerCompletenessTie})`)
    .bind(JSON.stringify(key),githubOrganizationAbsenceVersion,githubOrganizationSummaryUrl,payer,start,end,billingAccountId,metric,
      complete ? 'unknown' : completeness,observedAt,job.connectionId,job.generation,job.leaseToken,
      ...(job.historyDate ? [job.historyDate] : []),...args)];
}
