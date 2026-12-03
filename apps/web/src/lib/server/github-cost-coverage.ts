import type { CollectionPage } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubAccountIdPattern, githubPersonalSummarySource, githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { historyDate } from './history.ts';
import type { CollectionJob } from './collector.ts';

export const githubPersonalMeteredMetric = 'github.daily_metered_cost';
export const githubPersonalAbsenceVersion = 'github/personal-absence';

export function githubPersonalAbsence(alias: 'absent' | 'missing') {
  return `${alias}.mapping_version = '${githubPersonalAbsenceVersion}' AND ${alias}.metric_id = '${githubPersonalMeteredMetric}'
    AND ${alias}.scope = 'account' AND ${alias}.grain = 'daily' AND ${alias}.source_type = 'provider_api'
    AND ${alias}.source_ref = '${githubPersonalSummaryUrl}' AND ${alias}.billing_currency = 'USD'
    AND ${alias}.reported_cost IS NULL AND ${alias}.billed_cost IS NULL`;
}

/** Observations preserve source history. Active financial readers exclude superseded personal charge days. */
export function activeGitHubPersonalDay(alias = 'm') {
  return `(${alias}.metric_id <> '${githubPersonalMeteredMetric}' OR ${alias}.coverage <> 'account'
    OR ${alias}.resource_id NOT LIKE 'user/%' OR ${alias}.source <> 'api' OR ${alias}.currency <> 'USD' OR NOT EXISTS (
    SELECT 1 FROM cost_records absent WHERE ${githubPersonalAbsence('absent')}
      AND absent.resource_id = ${alias}.resource_id AND absent.charge_period_start = ${alias}.period_start
      AND absent.charge_period_end = ${alias}.period_end AND absent.observed_at >= ${alias}.observed_at))`;
}

export function activeGitHubPersonalLedgerDay(asOf?: '?') {
  return `(m.metric_id <> '${githubPersonalMeteredMetric}' OR m.source_ref <> '${githubPersonalSummaryUrl}' OR NOT EXISTS (
    SELECT 1 FROM cost_records absent WHERE ${githubPersonalAbsence('absent')}
      AND absent.billing_account_key = m.billing_account_key AND absent.charge_period_start = m.charge_period_start
      AND absent.charge_period_end = m.charge_period_end AND absent.observed_at >= m.observed_at
      ${asOf ? 'AND absent.observed_at <= ?' : ''}))`;
}

export async function githubPersonalAbsenceWrites(db: D1Database, job: CollectionJob, page: CollectionPage) {
  const window = page.completedDailyCostWindow;
  const receipt = window?.accountReceipt;
  if (!window || !receipt || (receipt.completeness !== 'partial' && receipt.completeness !== 'unknown') ||
      !historyDate(window.start) || !historyDate(window.end) || Date.parse(window.end)-Date.parse(window.start) !== 86_400_000 ||
      (job.historyDate !== undefined && job.historyDate !== window.start) ||
      !receipt.billingAccountId.startsWith('user/') || !githubAccountIdPattern.test(receipt.billingAccountId.slice(5))) return [];
  const {observedAt,billingAccountId,completeness} = receipt;
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observedAt || observed < Date.parse(window.end)) return [];
  const outcome = page.sources?.find(({id}) => id === githubPersonalSummarySource);
  if (outcome?.status !== 'no_data' && !(completeness === 'partial' && outcome?.status === 'available')) return [];

  const start = window.start+'T00:00:00.000Z';
  const end = window.end+'T00:00:00.000Z';
  const payerKey = await accountKey('github',billingAccountId);
  const sourceKey = JSON.stringify([githubPersonalAbsenceVersion,payerKey,start]);
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';

  return [db.prepare(`INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
      billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
    SELECT c.id,?,?,'provider_api',?,?,'USD',?,?,?,?,'daily','account',?,? FROM connections c
    WHERE c.id = ? AND c.provider_id = 'github' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard}
    ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at = excluded.observed_at,completeness = excluded.completeness
      WHERE excluded.observed_at > cost_records.observed_at`)
    .bind(sourceKey,githubPersonalAbsenceVersion,githubPersonalSummaryUrl,payerKey,start,end,billingAccountId,githubPersonalMeteredMetric,
      completeness,observedAt,job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : []))];
}

/** A sibling with saved evidence can still depend on a receipt after the originating credential is removed. */
export function preserveGitHubPersonalAbsences(db: D1Database, connectionId: string) {
  return db.prepare(`WITH receipts AS (
    SELECT absent.*, (
      SELECT peer.id FROM connections peer WHERE peer.provider_id='github' AND peer.id <> absent.connection_id
        AND EXISTS (SELECT 1 FROM cost_records evidence WHERE evidence.connection_id=peer.id
          AND evidence.source_record_key IN (absent.source_record_key,
            json_array(absent.metric_id,absent.resource_id,absent.billing_currency,absent.charge_period_start,absent.charge_period_end))
          AND evidence.billing_account_key=absent.billing_account_key AND evidence.source_ref=absent.source_ref)
      ORDER BY peer.id LIMIT 1
    ) AS keeper FROM cost_records absent WHERE absent.connection_id=? AND ${githubPersonalAbsence('absent')}
  )
  INSERT INTO cost_records (connection_id,source_record_key,mapping_version,source_type,source_ref,
    billing_account_key,billing_currency,charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at)
  SELECT keeper,source_record_key,mapping_version,source_type,source_ref,billing_account_key,billing_currency,
    charge_period_start,charge_period_end,resource_id,metric_id,grain,scope,completeness,observed_at
  FROM receipts WHERE keeper IS NOT NULL
  ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at=excluded.observed_at,completeness=excluded.completeness
    WHERE excluded.observed_at > cost_records.observed_at`).bind(connectionId);
}
