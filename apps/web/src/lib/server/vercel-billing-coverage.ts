import { previousPacificDay, type CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { isVercelOrganizationScope, vercelTeamBillingSource, vercelTeamIdPattern } from '../../../../../packages/providers/vercel/billing.ts';
import type { CollectionJob } from './collector.ts';

export const vercelTeamScopeChangeVersion = 'vercel/team-payer-change';
const vercelEmptyReportVersion = 'vercel/empty-report';
export const vercelBilledMetric = 'vercel.daily_billed_cost';
export const vercelChargeDocs = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';

export function vercelBillingDayMarker(alias: 'changed' | 'absent') {
  // A flat tuple and coalesce keep the predicate shallow inside the shared project-history query.
  return `(${alias}.mapping_version = '${vercelTeamScopeChangeVersion}' OR ${alias}.mapping_version = '${vercelEmptyReportVersion}')
    AND (${alias}.metric_id,${alias}.scope,${alias}.grain,${alias}.source_type,${alias}.source_ref,
      ${alias}.billing_currency,${alias}.completeness) =
      ('${vercelBilledMetric}','account','daily','provider_api','${vercelChargeDocs}','USD','unknown')
    AND coalesce(${alias}.billed_cost,${alias}.reported_cost,${alias}.effective_cost,${alias}.list_cost,
      ${alias}.contracted_cost,${alias}.manual_cost,${alias}.estimated_cost) IS NULL
    AND (${alias}.observed_at >= ${alias}.charge_period_end
      AND ${alias}.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ',${alias}.observed_at,'+0 days'))
    AND EXISTS (SELECT 1 FROM connections issuer WHERE issuer.id=${alias}.connection_id AND issuer.provider_id='vercel')
    AND (${alias}.mapping_version = '${vercelTeamScopeChangeVersion}' OR
      ${alias}.source_record_key = json_array(${alias}.mapping_version,${alias}.billing_account_key,${alias}.charge_period_start,${alias}.observed_at))`;
}

export function activeVercelTeamObservation(alias = 'm') {
  return `(${alias}.metric_id NOT IN ('${vercelBilledMetric}','vercel.daily_effective_cost') OR ${alias}.coverage <> 'account'
    OR ${alias}.source <> 'api' OR ${alias}.currency <> 'USD' OR NOT EXISTS (
    SELECT 1 FROM cost_records changed WHERE ${vercelBillingDayMarker('changed')}
      AND changed.resource_id = ${alias}.resource_id AND changed.charge_period_start = ${alias}.period_start
      AND changed.charge_period_end = ${alias}.period_end AND changed.observed_at >= ${alias}.observed_at))`;
}

export function activeVercelTeamLedgerDay(asOf?: '?', alias = 'm') {
  return `(${alias}.metric_id <> '${vercelBilledMetric}' OR ${alias}.source_ref <> '${vercelChargeDocs}' OR NOT EXISTS (
    SELECT 1 FROM cost_records changed WHERE ${vercelBillingDayMarker('changed')}
      AND changed.billing_account_key = ${alias}.billing_account_key
      AND (changed.mapping_version = '${vercelTeamScopeChangeVersion}' OR changed.resource_id =
        CASE WHEN json_valid(${alias}.source_record_key) THEN json_extract(${alias}.source_record_key,'$[1]') END)
      AND changed.charge_period_start = ${alias}.charge_period_start
      AND changed.charge_period_end = ${alias}.charge_period_end AND changed.observed_at >= ${alias}.observed_at
      ${asOf ? 'AND changed.observed_at <= ?' : ''}))`;
}

export async function vercelBillingDayMarkerWrites(db: D1Database, job: CollectionJob, page: CollectionPage) {
  const change = page.teamBillingScopeChange;
  const empty = page.vercelEmptyBillingDay;
  const receipt = empty ?? (change && {...change,resourceId:change.teamResourceId});
  if (!receipt || (change && empty) || page.observations.length || page.nextCursor) return [];
  const teamSource = page.sources?.find(({id}) => id === vercelTeamBillingSource);
  if (change && (page.error !== 'vercel_organization_billed' || teamSource?.status !== 'unavailable' || teamSource.error !== page.error)) return [];
  const {resourceId,periodStart,periodEnd,observedAt} = receipt;
  const team = resourceId.startsWith('team/');
  const accountId = team ? resourceId : resourceId.slice('organization/'.length);
  if (team && !vercelTeamIdPattern.test(resourceId.slice(5))) return [];
  if (!team && (change || !resourceId.startsWith('organization/') || !isVercelOrganizationScope(accountId))) return [];
  if (empty && (page.error || (team && teamSource?.status !== 'no_data') ||
      page.sources?.some(source => source.status !== 'no_data' || source.error))) return [];
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observedAt || !Number.isFinite(Date.parse(periodEnd)) ||
      observed < Date.parse(periodEnd)) return [];
  const day = previousPacificDay(periodEnd);
  if (day.periodStart !== periodStart || day.periodEnd !== periodEnd || (job.historyDate && day.date !== job.historyDate)) return [];

  const payerKey = await accountKey('vercel',accountId);
  const version = change ? vercelTeamScopeChangeVersion : vercelEmptyReportVersion;
  // Keep each receipt so a repeated withdrawal cannot shift the start of an as-of gap.
  const sourceKey = JSON.stringify([version,payerKey,periodStart,observedAt]);
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
  return [db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT c.id,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',? FROM connections c
    WHERE c.id=? AND c.provider_id='vercel' AND c.generation=? AND c.lease_token=? AND c.status <> 'paused' ${historyGuard}
    ON CONFLICT (connection_id,source_record_key) DO NOTHING`)
    .bind(sourceKey,version,vercelChargeDocs,payerKey,periodStart,periodEnd,resourceId,vercelBilledMetric,
      observedAt,job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : []))];
}
