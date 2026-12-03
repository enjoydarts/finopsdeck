import { previousPacificDay, type CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { vercelTeamBillingSource, vercelTeamIdPattern } from '../../../../../packages/providers/vercel/billing.ts';
import type { CollectionJob } from './collector.ts';

export const vercelTeamScopeChangeVersion = 'vercel/team-payer-change';
const vercelBilledMetric = 'vercel.daily_billed_cost';
const vercelChargeDocs = 'https://vercel.com/docs/rest-api/billing/list-focus-billing-charges';

export function vercelTeamScopeChanged(alias: 'changed' | 'absent') {
  return `${alias}.mapping_version = '${vercelTeamScopeChangeVersion}' AND ${alias}.metric_id = '${vercelBilledMetric}'
    AND ${alias}.scope = 'account' AND ${alias}.grain = 'daily' AND ${alias}.source_type = 'provider_api'
    AND ${alias}.source_ref = '${vercelChargeDocs}' AND ${alias}.billing_currency = 'USD'
    AND ${alias}.billed_cost IS NULL AND ${alias}.reported_cost IS NULL`;
}

export function activeVercelTeamObservation(alias = 'm') {
  return `(${alias}.metric_id NOT IN ('${vercelBilledMetric}','vercel.daily_effective_cost') OR ${alias}.coverage <> 'account'
    OR ${alias}.source <> 'api' OR ${alias}.currency <> 'USD' OR ${alias}.resource_id NOT GLOB 'team/team_*' OR NOT EXISTS (
    SELECT 1 FROM cost_records changed WHERE ${vercelTeamScopeChanged('changed')}
      AND changed.resource_id = ${alias}.resource_id AND changed.charge_period_start = ${alias}.period_start
      AND changed.charge_period_end = ${alias}.period_end AND changed.observed_at >= ${alias}.observed_at))`;
}

export function activeVercelTeamLedgerDay(asOf?: '?', alias = 'm') {
  return `(${alias}.metric_id <> '${vercelBilledMetric}' OR ${alias}.source_ref <> '${vercelChargeDocs}' OR NOT EXISTS (
    SELECT 1 FROM cost_records changed WHERE ${vercelTeamScopeChanged('changed')}
      AND changed.billing_account_key = ${alias}.billing_account_key AND changed.charge_period_start = ${alias}.charge_period_start
      AND changed.charge_period_end = ${alias}.charge_period_end AND changed.observed_at >= ${alias}.observed_at
      ${asOf ? 'AND changed.observed_at <= ?' : ''}))`;
}

export async function vercelTeamScopeChangeWrites(db: D1Database, job: CollectionJob, page: CollectionPage) {
  const change = page.teamBillingScopeChange;
  if (!change || page.error !== 'vercel_organization_billed' || page.observations.length ||
      !page.sources?.some(({id,status,error}) => id === vercelTeamBillingSource && status === 'unavailable' && error === page.error)) return [];
  const {teamResourceId,periodStart,periodEnd,observedAt} = change;
  if (!teamResourceId.startsWith('team/') || !vercelTeamIdPattern.test(teamResourceId.slice(5))) return [];
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observedAt || !Number.isFinite(Date.parse(periodEnd)) ||
      observed < Date.parse(periodEnd)) return [];
  const day = previousPacificDay(periodEnd);
  if (day.periodStart !== periodStart || day.periodEnd !== periodEnd || (job.historyDate && day.date !== job.historyDate)) return [];

  const payerKey = await accountKey('vercel',teamResourceId);
  const sourceKey = JSON.stringify([vercelTeamScopeChangeVersion,payerKey,periodStart]);
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
  return [db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT c.id,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account','unknown',? FROM connections c
    WHERE c.id=? AND c.provider_id='vercel' AND c.generation=? AND c.lease_token=? AND c.status <> 'paused' ${historyGuard}
    ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at
      WHERE excluded.observed_at > cost_records.observed_at`)
    .bind(sourceKey,vercelTeamScopeChangeVersion,vercelChargeDocs,payerKey,periodStart,periodEnd,teamResourceId,vercelBilledMetric,
      observedAt,job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : []))];
}
