import { subtractDecimal, type DailyCostAnomaly } from '../../../../../packages/pricing/src/index.ts';

import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import type { CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { aimlapiWalletCharge, moonshotDailyCharge, ociCostAnalysisRef } from '../../../../../packages/providers/src/cost-mapping.ts';
import { defaultCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';
import type { OciScheduledDimensions } from './oci-cost-anomalies.ts';
import { ociDimensionIncidentWrites } from './oci-cost-dimension-incidents.ts';
import { ociDimensionDigestWrite } from './notifications.ts';
import { cloudflareAnomalyEligible, cloudflareAnomalyMetric } from './cloudflare-cost-anomaly-tracking.ts';
import type { CloudflareProductAssessment, CloudflareScheduledZones } from './cloudflare-cost-anomalies.ts';
import { cloudflareProductIncidentWrites } from './cloudflare-product-incidents.ts';
import { cloudflareZoneIncidentWrites } from './cloudflare-zone-incidents.ts';
import { githubProductIncidentWrites } from './github-product-incidents.ts';
import type { GitHubScheduledProducts } from './github-product-anomaly-evidence.ts';
import { githubPersonalMeteredMetric } from './github-cost-coverage.ts';
import { githubPersonalAnomalyEligible, githubPersonalAnomalyProof, githubPersonalAnomalyProofCtes,
  isGitHubOrganizationAnomalyKey } from './github-personal-cost-anomaly-tracking.ts';
import { githubOrganizationAnomalyProof, githubOrganizationAnomalyProofCtes } from './github-organization-cost-anomaly-tracking.ts';
import { openRouterActivityMetric } from './openrouter-activity-evidence.ts';
import type { OpenRouterScheduledGroups } from './openrouter-cost-anomalies.ts';
import { openRouterGroupIncidentWrites } from './openrouter-group-incidents.ts';
import { openRouterAnomalyEligible, openRouterAnomalyProof } from './openrouter-cost-anomaly-tracking.ts';
import { moonshotProductIncidentWrites, moonshotProductPendingEligible, type MoonshotScheduledProducts } from './moonshot-product-incidents.ts';
import { moonshotAnomalyEligible, moonshotAnomalyProof } from './moonshot-cost-anomaly-tracking.ts';
import { openAICostAnomalyDate } from './openai-cost-anomalies.ts';
import { openAIAnomalyEligible, openAIAnomalyMetric, openAIAnomalyProof, openAIAnomalyProofCtes } from './openai-cost-anomaly-tracking.ts';
import { aimlapiAnomalyEligible,aimlapiAnomalyProof,aimlapiAnomalyProofCtes,aimlapiModelAnomalyProof,aimlapiModelAnomalyProofCtes,
  type AimlapiCostIncidentEvidence } from './aimlapi-cost-anomaly-tracking.ts';
import { aimlapiModelIncidentClaim, aimlapiModelIncidentWrites } from './aimlapi-model-incidents.ts';
import { vercelProductIncidentWrites, vercelProductPendingEligible, type VercelProductScope } from './vercel-product-incidents.ts';
import { vercelBilledMetric } from './vercel-billing-coverage.ts';
import { vercelCostAnomalyDate } from './vercel-cost-anomalies.ts';
import { vercelAnomalyEligible, vercelAnomalyProof, vercelAnomalyProofCtes } from './vercel-cost-anomaly-tracking.ts';

const ociMetric = 'oci.daily_cost';
const metricId = 'anthropic.daily_cost';
const currency = 'USD';
const dayMilliseconds = 86_400_000;

interface CollectionIdentity {
  connectionId: string;
  generation: number;
  leaseToken: string;
  observedAt: string;
  historyDate?: string;
}

export interface CostAnomalyPending {
  provider: 'anthropic' | 'oci' | 'cloudflare' | 'openrouter' | 'moonshot' | 'github' | 'openai' | 'vercel' | 'aimlapi';
  metricId: string;
  currency: string;
  sourceRecordKey: string | null;
  billingAccountKey: string | null;
  connectionId: string;
  generation: number;
  date: string;
  token: string;
  observedThrough: string;
  reportedCost?: string | null;
}

export interface CostAnomalyIncident {
  provider: CostAnomalyPending['provider'];
  scopeKind: 'account' | 'service' | 'resource';
  resourceId: string | null;
  resourceLabel: string | null;
  baselineStart: string;
  delta: string | null;
  minimumAbsoluteIncrease: string | null;
  minimumRelativeIncreaseBps: number | null;
  id: string;
  connectionId: string;
  connectionLabel: string;
  metricId: string;
  currency: string;
  openedDay: string;
  openedAt: string;
  kind: Exclude<DailyCostAnomaly['kind'], 'normal' | 'unavailable'>;
  expected: string;
  observed: string;
  recoveryThreshold: string;
  lastAnomalyDay: string;
  healthyDays: number;
  acknowledgedAt: string | null;
  resolvedDay: string | null;
  resolvedAt: string | null;
}

type ApplyResult = 'opened' | 'assessed' | 'resolved' | 'stale';

function previousDay(epoch: number): string {
  return new Date(epoch - dayMilliseconds).toISOString().slice(0, 10);
}

function instant(value: string): number {
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) throw new RangeError('invalid_anomaly_time');
  return epoch;
}

const eligibleConnection = `c.provider_id = 'anthropic' AND c.status <> 'paused' AND NOT EXISTS (
  SELECT 1 FROM connections other WHERE other.provider_id = 'anthropic' AND other.id <> c.id
)`;

/**
 * Add to the same live collection batch that writes the normalized candidate.
 * The caller has verified that the primary source covers the previous UTC day.
 * Archive jobs and stale leases cannot enqueue work.
 */
export function costAnomalyPendingWrite(db: D1Database, job: CollectionIdentity, date: string): D1PreparedStatement {
  if (job.historyDate === undefined && date !== previousDay(instant(job.observedAt))) throw new RangeError('invalid_anomaly_day');
  return db.prepare(`
    INSERT INTO cost_anomaly_progress (
      connection_id, metric_id, currency, pending_day, pending_generation, pending_token, pending_at
    )
    SELECT c.id, ?, ?, ?, c.generation, ?, ? FROM connections c
    WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND ? = 0 AND ${eligibleConnection}
    ON CONFLICT (connection_id, metric_id, currency) DO UPDATE SET
      pending_day = excluded.pending_day, pending_generation = excluded.pending_generation,
      pending_token = excluded.pending_token, pending_at = excluded.pending_at
    WHERE (last_assessed_day IS NULL OR excluded.pending_day > last_assessed_day)
      AND (pending_day IS NULL OR excluded.pending_day > pending_day
        OR (excluded.pending_day = pending_day AND
          (excluded.pending_generation <> pending_generation OR excluded.pending_at >= pending_at)))
  `).bind(metricId, currency, date, crypto.randomUUID(), job.observedAt,
    job.connectionId, job.generation, job.leaseToken, Number(job.historyDate !== undefined));
}

const selectedOci = `c.provider_id = 'oci' AND c.status <> 'paused' AND c.id = (
  SELECT oci_connection_id FROM cost_anomaly_notification_settings WHERE id = 1)`;

// A newer account receipt replaces the entire set of currencies for that day.
// An equal-time second record for the same currency makes its amount ambiguous.
const ociAnchor = `EXISTS (SELECT 1 FROM cost_records m
  WHERE m.connection_id = p.connection_id AND m.source_record_key = p.pending_source_record_key
    AND m.source_revision IS p.pending_source_revision AND m.reported_cost = p.pending_reported_cost
    AND m.billing_account_key = p.pending_billing_account_key AND m.observed_at = p.pending_at
    AND m.metric_id = 'oci.daily_cost' AND m.mapping_version = 'oci/1' AND m.source_ref = '${ociCostAnalysisRef}'
    AND m.source_type = 'provider_api' AND m.resource_id IS NULL AND m.grain = 'daily' AND m.scope = 'account'
    AND m.completeness = 'complete' AND m.reported_cost IS NOT NULL AND m.billed_cost IS NULL
    AND m.billing_currency = p.currency AND m.charge_period_start = p.pending_day || 'T00:00:00.000Z'
    AND m.charge_period_end = strftime('%Y-%m-%dT00:00:00.000Z',p.pending_day,'+1 day')
    AND m.observed_at >= strftime('%Y-%m-%dT00:00:00.000Z',p.pending_day,'+3 days')
    AND NOT EXISTS (SELECT 1 FROM oci_cost_empty_receipts e WHERE e.connection_id=p.connection_id
      AND e.charge_day=p.pending_day AND e.observed_at>=p.pending_at)
    AND NOT EXISTS (SELECT 1 FROM cost_records newer WHERE newer.connection_id = m.connection_id
      AND newer.charge_period_start = m.charge_period_start AND newer.charge_period_end = m.charge_period_end
      AND newer.metric_id = m.metric_id AND newer.source_type = 'provider_api' AND newer.resource_id IS NULL
      AND newer.grain = 'daily' AND newer.scope = 'account' AND newer.billing_currency GLOB '[A-Z][A-Z][A-Z]'
      AND newer.observed_at >= m.observed_at AND (newer.observed_at > m.observed_at OR
        (newer.billing_currency = m.billing_currency AND newer.source_record_key <> m.source_record_key))))`;

const oneOciTenancy = (nowBinding: '?3' | '?7') => `NOT EXISTS (SELECT 1 FROM cost_records h WHERE h.connection_id=p.connection_id AND h.resource_id IS NULL
          AND h.metric_id='oci.daily_cost' AND h.source_type='provider_api' AND h.scope='account' AND h.grain='daily'
          AND h.billing_account_key <> p.pending_billing_account_key AND h.observed_at <= ${nowBinding}
          AND h.charge_period_start BETWEEN strftime('%Y-%m-%dT00:00:00.000Z',p.pending_day,'-28 days')
            AND p.pending_day || 'T00:00:00.000Z')`;

// The ledger retains the winning row. A newer baseline receipt can remove a day
// from the as-of history even when its amount is identical to the earlier one.
const unchangedOciBaseline = `NOT EXISTS (
  SELECT 1 FROM cost_records h INDEXED BY oci_cost_anomaly_scope_by_day
  WHERE h.connection_id=p.connection_id AND h.metric_id='oci.daily_cost' AND h.resource_id IS NULL
    AND h.source_type='provider_api' AND h.scope='account' AND h.grain='daily' AND h.billing_currency=p.currency
    AND h.charge_period_start >= strftime('%Y-%m-%dT00:00:00.000Z',p.pending_day,'-28 days')
    AND h.charge_period_start < p.pending_day || 'T00:00:00.000Z'
    AND substr(h.charge_period_start,11)='T00:00:00.000Z'
    AND h.charge_period_end=strftime('%Y-%m-%dT00:00:00.000Z',h.charge_period_start,'+1 day')
    AND h.observed_at > p.pending_at AND h.charge_period_end <= h.observed_at)
  AND NOT EXISTS (SELECT 1 FROM oci_cost_empty_receipts e WHERE e.connection_id=p.connection_id
    AND e.charge_day>=date(p.pending_day,'-28 days') AND e.charge_day<p.pending_day AND e.observed_at>=p.pending_at)`;

const unassessedOci = `NOT EXISTS (SELECT 1 FROM oci_cost_anomaly_assessed_days w
  WHERE w.billing_account_key = p.pending_billing_account_key AND w.currency = p.currency AND w.last_assessed_day >= p.pending_day)`;

export function ociCostAnomalyPendingWrite(db: D1Database, job: CollectionIdentity, records: readonly CostRecord[]): D1PreparedStatement[] {
  if (job.historyDate !== undefined) return [];
  const day = previousDay(instant(job.observedAt) - 2 * dayMilliseconds);
  const start = day + 'T00:00:00.000Z';
  const end = new Date(Date.parse(start) + dayMilliseconds).toISOString();
  const candidates = records.filter(row => row.connectionId === job.connectionId && row.metricId === ociMetric
    && row.mappingVersion === 'oci/1' && row.sourceRef === ociCostAnalysisRef && row.sourceType === 'provider_api'
    && row.billingAccountKey && row.reportedCost !== null && row.billedCost === null && row.resourceId === null
    && row.scope === 'account' && row.grain === 'daily' && row.completeness === 'complete' && /^[A-Z]{3}$/.test(row.billingCurrency)
    && row.chargePeriodStart === start && row.chargePeriodEnd === end
    && row.observedAt <= job.observedAt && row.observedAt.slice(0,10) === job.observedAt.slice(0,10));
  if (!candidates.length || candidates.length > 16) return [];
  const rows = candidates.map(row => [row.billingCurrency,row.sourceRecordKey,row.billingAccountKey,row.observedAt,row.sourceRevision,row.reportedCost]);
  return [db.prepare(`WITH candidates AS (
      SELECT ?2 AS connection_id,?5 AS pending_day,value ->> '$[0]' AS currency,value ->> '$[1]' AS pending_source_record_key,
        value ->> '$[2]' AS pending_billing_account_key,value ->> '$[3]' AS pending_at,
        value ->> '$[4]' AS pending_source_revision,value ->> '$[5]' AS pending_reported_cost FROM json_each(?1)
    )
    INSERT INTO cost_anomaly_progress(connection_id,metric_id,currency,pending_day,pending_generation,pending_token,pending_at,
      pending_source_record_key,pending_billing_account_key,pending_source_revision,pending_reported_cost)
    SELECT c.id,'oci.daily_cost',p.currency,p.pending_day,c.generation,hex(randomblob(16)),p.pending_at,p.pending_source_record_key,
      p.pending_billing_account_key,p.pending_source_revision,p.pending_reported_cost
    FROM candidates p JOIN connections c ON c.id = p.connection_id
    WHERE c.generation = ?3 AND c.lease_token = ?4 AND ${selectedOci} AND ${ociAnchor} AND ${unassessedOci}
    ON CONFLICT(connection_id,metric_id,currency) DO UPDATE SET pending_day=excluded.pending_day,
      pending_generation=excluded.pending_generation,pending_token=excluded.pending_token,pending_at=excluded.pending_at,
      pending_source_record_key=excluded.pending_source_record_key,pending_billing_account_key=excluded.pending_billing_account_key,
      pending_source_revision=excluded.pending_source_revision,pending_reported_cost=excluded.pending_reported_cost
    WHERE (last_assessed_day IS NULL OR excluded.pending_day > last_assessed_day)
      AND (pending_day IS NULL OR excluded.pending_day > pending_day OR (excluded.pending_day = pending_day
        AND (excluded.pending_generation <> pending_generation OR excluded.pending_at >= pending_at)))`)
    .bind(JSON.stringify(rows),job.connectionId,job.generation,job.leaseToken,day)];
}

const clearPending = `pending_day=NULL,pending_generation=NULL,pending_token=NULL,pending_at=NULL,
    pending_source_record_key=NULL,pending_source_revision=NULL,pending_reported_cost=NULL,pending_billing_account_key=NULL`;

export function ociEmptyCostAnomalyWrite(db: D1Database,job: CollectionIdentity): D1PreparedStatement {
  const epoch = instant(job.observedAt);
  const day = job.historyDate ?? previousDay(epoch - 2 * dayMilliseconds);
  const historyGuard = job.historyDate === undefined ? '' : `AND EXISTS (
    SELECT 1 FROM connection_backfills h WHERE h.connection_id=c.id AND h.status='pending' AND h.next_date=?2)`;
  return db.prepare(`INSERT INTO oci_cost_empty_receipts(connection_id,charge_day,observed_at)
    SELECT c.id,?2,?3 FROM connections c WHERE c.id=?1 AND c.generation=?4 AND c.lease_token=?5
      AND c.status<>'paused' AND c.provider_id='oci' ${historyGuard}
      AND EXISTS (SELECT 1 FROM cost_records m INDEXED BY oci_cost_anomaly_scope_by_day
        WHERE m.connection_id=c.id AND m.metric_id='oci.daily_cost' AND m.resource_id IS NULL AND m.source_type='provider_api'
          AND m.scope='account' AND m.grain='daily' AND m.charge_period_start=?2 || 'T00:00:00.000Z'
          AND m.charge_period_end=strftime('%Y-%m-%dT00:00:00.000Z',?2,'+1 day') AND m.observed_at<=?3)
    ON CONFLICT(connection_id,charge_day) DO UPDATE SET observed_at=excluded.observed_at
      WHERE excluded.observed_at>=oci_cost_empty_receipts.observed_at`)
    .bind(job.connectionId,day,job.observedAt,job.generation,job.leaseToken);
}

export async function discardOciCostAnomalyPending(db: D1Database,pending: CostAnomalyPending): Promise<void> {
  if (pending.provider !== 'oci') return;
  await discardCostAnomalyPending(db,pending);
}

export async function discardCostAnomalyPending(db: D1Database,pending: CostAnomalyPending): Promise<void> {
  await db.prepare(`UPDATE cost_anomaly_progress SET ${clearPending}
    WHERE connection_id=? AND metric_id=? AND currency=? AND pending_day=? AND pending_generation=? AND pending_token=?`)
    .bind(pending.connectionId,pending.metricId,pending.currency,pending.date,pending.generation,pending.token).run();
}

/** Rotate eligible markers on the five-minute Cron schedule so one stalled assessment cannot starve another. */
export function costAnomalyPendingQuery(db: D1Database, now = new Date()): D1PreparedStatement {
  const checkedAt = now.toISOString();
  return db.prepare(`
    WITH eligible AS MATERIALIZED (SELECT p.connection_id AS connectionId, p.pending_generation AS generation, p.pending_day AS date, p.pending_token AS token,
      p.pending_at AS observedThrough,c.provider_id AS provider,p.currency,p.metric_id AS metricId,
      p.pending_source_record_key AS sourceRecordKey,p.pending_billing_account_key AS billingAccountKey,
      p.pending_reported_cost AS reportedCost
    FROM cost_anomaly_progress p JOIN connections c ON c.id = p.connection_id AND c.generation = p.pending_generation
    WHERE p.pending_day IN (?1,?2,?5,?6,?7) AND p.pending_token IS NOT NULL AND (
      (p.metric_id='anthropic.daily_cost' AND p.currency='USD' AND p.pending_day=?1 AND ${eligibleConnection})
      OR (p.metric_id='oci.daily_cost' AND p.pending_day=?2 AND p.pending_at<=?3 AND ${selectedOci} AND ${ociAnchor} AND ${unassessedOci}
        AND ${oneOciTenancy('?3')} AND ${unchangedOciBaseline})
      OR (p.metric_id='${cloudflareAnomalyMetric}' AND p.pending_day=?1 AND p.pending_at<=?3 AND ${cloudflareAnomalyEligible})
      OR (p.metric_id='${openRouterActivityMetric}' AND p.pending_day=?1 AND p.pending_at<=?3 AND ${openRouterAnomalyEligible})
      OR (p.metric_id='${moonshotDailyCharge}' AND p.pending_day=?5 AND p.pending_at<=?3 AND ${moonshotAnomalyEligible})
      OR (p.metric_id='${githubPersonalMeteredMetric}' AND p.pending_day=?1 AND p.pending_at<=?3 AND ${githubPersonalAnomalyEligible})
      OR (p.metric_id='${openAIAnomalyMetric}' AND p.pending_day=?6 AND p.pending_at<=?3 AND ${openAIAnomalyEligible})
      OR (p.metric_id='${vercelBilledMetric}' AND p.pending_day=?7 AND p.pending_at<=?3 AND ${vercelAnomalyEligible})
      OR (p.metric_id='${aimlapiWalletCharge}' AND p.pending_day=?1 AND p.pending_at<=?3 AND ${aimlapiAnomalyEligible})))
    SELECT * FROM eligible ORDER BY observedThrough,connectionId,currency LIMIT 1
    OFFSET (?4 % max(1,(SELECT count(*) FROM eligible)))
  `).bind(previousDay(now.getTime()),previousDay(now.getTime()-2*dayMilliseconds),checkedAt,Math.floor(now.getTime()/300_000),
    moonshotDailyPeriod(checkedAt).reportedDate,openAICostAnomalyDate(undefined,now),vercelCostAnomalyDate(undefined,now));
}

export function nextCostAnomalyPending(db: D1Database, now = new Date()) {
  return costAnomalyPendingQuery(db, now).first<CostAnomalyPending>();
}

const incidentFields = `c.provider_id AS provider,i.scope_kind AS scopeKind,i.resource_id AS resourceId,i.resource_label AS resourceLabel,
  COALESCE(i.opening_assessment ->> '$.baseline.start',i.opened_day) AS baselineStart,
  i.opening_assessment ->> '$.thresholds.minimumAbsoluteIncrease' AS minimumAbsoluteIncrease,
  i.opening_assessment ->> '$.thresholds.minimumRelativeIncreaseBps' AS minimumRelativeIncreaseBps,
  i.opening_assessment ->> '$.delta' AS delta,i.id, i.connection_id AS connectionId, c.label AS connectionLabel, i.metric_id AS metricId, i.currency,
  i.opened_day AS openedDay, i.opened_at AS openedAt, i.opening_assessment ->> '$.kind' AS kind,
  i.recovery_threshold AS expected, i.opening_assessment ->> '$.observed' AS observed,
  i.recovery_threshold AS recoveryThreshold, i.last_anomaly_day AS lastAnomalyDay,
  i.healthy_days AS healthyDays, i.acknowledged_at AS acknowledgedAt, i.resolved_day AS resolvedDay, i.resolved_at AS resolvedAt`;

export function activeCostAnomaly(db: D1Database, connectionId: string): Promise<CostAnomalyIncident | null> {
  return db.prepare(`
    SELECT ${incidentFields} FROM cost_anomaly_incident_items i JOIN connections c ON c.id = i.connection_id
    WHERE i.connection_id = ? AND i.metric_id IN (?,?) AND i.currency = ? AND i.scope_kind = 'account' AND i.resolved_at IS NULL
    ORDER BY i.opened_at DESC,i.id DESC LIMIT 1
  `).bind(connectionId, metricId, vercelBilledMetric, currency).first<CostAnomalyIncident>();
}

interface IncidentCursor { key:string; direction:'before' | 'after' }

export function readIncidentCursor(value: string | null): IncidentCursor | undefined {
  const match = /^(before|after):([01]\|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z\|[0-9a-f-]{36})$/.exec(value ?? '');
  if (match) return {direction:match[1] === 'before' ? 'before' : 'after',key:match[2]!};
}

export async function loadCostAnomalyIncidentPage(db: D1Database,limit = 50,linkedId?: string,cursor?: IncidentCursor) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('invalid_anomaly_page');
  const reverse = cursor?.direction === 'before';
  const order = reverse ? 'ASC' : 'DESC';
  const boundary = `WHERE page_key ${reverse ? '>' : '<'} ?1 ORDER BY page_key ${order} LIMIT ?2`;
  // Seek and limit each index before merging the two histories.
  const { results } = await db.prepare(`
    WITH candidates AS (
      SELECT * FROM (SELECT * FROM account_cost_anomaly_incident_items ${boundary})
      UNION ALL SELECT * FROM (SELECT * FROM oci_dimension_incident_items ${boundary})
    )
    SELECT ${incidentFields},i.page_key AS pageKey FROM candidates i JOIN connections c ON c.id=i.connection_id
    ORDER BY i.page_key ${order} LIMIT ?2
  `).bind(cursor?.key ?? '~',limit + 1).all<CostAnomalyIncident & {pageKey:string}>();
  const visible = results.slice(0,limit);
  if (reverse) visible.reverse();
  const first = visible[0];
  const last = visible.at(-1);
  const previousKey = first && (reverse ? results.length > limit : cursor) ? 'before:' + first.pageKey : null;
  const nextKey = last && (reverse ? cursor : results.length > limit) ? 'after:' + last.pageKey : null;
  const items = visible.map(({pageKey,...entry}) => entry);
  if (linkedId && !items.some(item => item.id === linkedId)) {
    const linked = await db.prepare(`
      SELECT ${incidentFields} FROM cost_anomaly_incident_items i JOIN connections c ON c.id = i.connection_id
      WHERE i.id = ?
    `).bind(linkedId).first<CostAnomalyIncident>();
    if (linked) items.push(linked);
  }
  return {items,previousKey,nextKey};
}

export async function acknowledgeCostAnomaly(db: D1Database, id: string, acknowledgedAt: string): Promise<boolean> {
  instant(acknowledgedAt);
  const { meta } = await db.prepare(`
    UPDATE cost_anomaly_incidents SET acknowledged_at = COALESCE(acknowledged_at, ?1)
    WHERE id = ?2 AND opened_at <= ?1
  `).bind(acknowledgedAt, id).run();
  if (meta.changes) return true;
  const dimension = await db.prepare(`
    UPDATE oci_cost_dimension_incidents SET acknowledged_at = COALESCE(acknowledged_at, ?1)
    WHERE id = ?2 AND opened_at <= ?1
  `).bind(acknowledgedAt,id).run();
  return Boolean(dimension.meta.changes);
}

const accountPendingEvidence = `(
  (p.metric_id='anthropic.daily_cost' AND p.currency='USD' AND ${eligibleConnection}) OR
  (p.metric_id='oci.daily_cost' AND p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10
    AND p.pending_reported_cost=?11 AND ${selectedOci} AND ${ociAnchor} AND ${unassessedOci}
    AND ${oneOciTenancy('?7')} AND ${unchangedOciBaseline}) OR
  (p.metric_id='${cloudflareAnomalyMetric}' AND p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10
    AND ${cloudflareAnomalyEligible}) OR
  (p.metric_id='${openRouterActivityMetric}' AND p.pending_source_record_key=?10 AND p.pending_reported_cost=?11
    AND ${openRouterAnomalyEligible} AND ${openRouterAnomalyProof})
) AND (p.metric_id<>'oci.daily_cost' OR ?14 IS NULL OR NOT EXISTS (
  SELECT 1 FROM json_each(?14) proof WHERE (proof.value ->> '$[2]') <> EXISTS (
    SELECT 1 FROM oci_cost_detail_receipts d WHERE d.connection_id=p.connection_id
      AND d.source_record_key=proof.value ->> '$[0]' AND d.observed_at=proof.value ->> '$[1]'
  )
))`;

const moonshotPendingEvidence = `p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10
  AND p.pending_reported_cost=?11 AND ${moonshotAnomalyEligible} AND ${moonshotAnomalyProof}`;

const githubPendingEvidence = `p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10
  AND p.pending_reported_cost=?11 AND ${githubPersonalAnomalyEligible}`;

const openAIPendingEvidence = `p.pending_billing_account_key IS NULL AND p.pending_source_record_key=?10
  AND p.pending_reported_cost=?11 AND ${openAIAnomalyEligible} AND ${openAIAnomalyProof}`;

const aimlapiPendingEvidence = `p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10
  AND p.pending_reported_cost=?11 AND p.pending_day=date('now','-1 day')
  AND ${aimlapiAnomalyEligible}`;

const vercelPendingEvidence = `p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10
  AND p.pending_reported_cost=?11 AND ${vercelAnomalyEligible} AND ${vercelAnomalyProof}`;

// Materialize the evidence separately from the write and its triggers. Provider-specific
// receipt proofs stay out of the existing OCI and Cloudflare dimension query plans.
function guardPending(evidence: string, extraCtes = ''): string {
  return `WITH ${extraCtes}pending AS MATERIALIZED (
  SELECT p.connection_id, p.metric_id, p.currency, p.last_assessed_day, p.last_assessed_generation,
    p.pending_billing_account_key,p.last_assessed_billing_account_key
  FROM cost_anomaly_progress p
  JOIN connections c ON c.id = p.connection_id AND c.generation = p.pending_generation
  WHERE p.connection_id = ?1 AND p.metric_id = ?2 AND p.currency = ?3 AND p.pending_day = ?4
    AND p.pending_generation = ?5 AND p.pending_token = ?6 AND p.pending_at <= ?7 AND p.pending_at = ?8
    AND (p.last_assessed_day IS NULL OR p.last_assessed_day < ?4)
    AND COALESCE((SELECT t.minimum_absolute_increase=?12 AND t.minimum_relative_increase_bps=?13
      FROM cost_anomaly_thresholds t WHERE t.currency=p.currency),
      ?12='${defaultCostAnomalyThresholds.minimumAbsoluteIncrease}' AND ?13=${defaultCostAnomalyThresholds.minimumRelativeIncreaseBps})
    AND ${evidence}
  )`;
}

interface IncidentState {
  lastAssessedDay: string | null;
  lastAssessedGeneration: number | null;
  lastAssessedAccount: string | null;
  incidentId: string | null;
  recoveryThreshold: string | null;
  healthyDays: number | null;
}

function isAnomaly(assessment: DailyCostAnomaly): boolean {
  return assessment.kind !== 'normal' && assessment.kind !== 'unavailable';
}

function atOrBelowOpeningBaseline(amount:string|null,threshold:string):boolean {
  if (amount === null || amount.startsWith('-')) return false;
  const difference = subtractDecimal(amount,threshold);
  return difference === '0' || difference.startsWith('-');
}

type AccountReceiptProof = {proof:string;previousComparableAmount:string|null};

function aimlapiModelGuards() {
  const predicate=`${aimlapiPendingEvidence} AND ${aimlapiModelAnomalyProof}`;
  return {
    proof:guardPending(predicate,aimlapiModelAnomalyProofCtes+', '),
    // The claim is the first statement in this transaction and checks the live date and full evidence.
    // Use its unique token for subsequent writes so midnight cannot split an accepted claim from its incident.
    claimed:guardPending(aimlapiModelIncidentClaim)
  };
}

function claimProof(proof:string) {
  return JSON.stringify({...JSON.parse(proof),modelClaimToken:crypto.randomUUID().replaceAll('-','')});
}

export async function recoverAimlapiModelIncidents(db:D1Database,pending:CostAnomalyPending,report:AimlapiCostIncidentEvidence,assessedAt:string) {
  if (pending.provider!=='aimlapi' || report.account!==null || !report.models) return false;
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps}=report.thresholds;
  const binding=[pending.connectionId,pending.metricId,pending.currency,pending.date,pending.generation,pending.token,assessedAt,
    pending.observedThrough,pending.billingAccountKey,pending.sourceRecordKey,pending.reportedCost??null,
    minimumAbsoluteIncrease,minimumRelativeIncreaseBps,claimProof(report.proof)] as const;
  const guards=aimlapiModelGuards();
  const batch=await aimlapiModelIncidentWrites(db,pending,report.models,null,guards.proof,guards.claimed,binding);
  if (!batch) return false;
  const discard=db.prepare(`${guards.claimed}
    UPDATE cost_anomaly_progress SET ${clearPending}
    WHERE connection_id=?1 AND metric_id=?2 AND currency=?3 AND EXISTS (SELECT 1 FROM pending)`).bind(...binding);
  // A stale claim keeps the pending token available for a later assessment.
  await db.batch([batch.claim,...batch.writes,discard]);
  return true;
}

/**
 * Applies one durable assessment for each increasing native reporting date. Replays and
 * corrections can still change the read-only assessment, but never reopen an
 * incident for a date already consumed here.
 */
export async function applyCostAnomalyAssessment(
  db: D1Database, pending: CostAnomalyPending, assessment: DailyCostAnomaly,
  {assessedAt,dimensions,cloudflareProducts,cloudflareZones,openRouterEvidence,moonshotEvidence,githubEvidence,openAIEvidence,vercelEvidence,aimlapiEvidence}: {assessedAt:string;
    dimensions?:OciScheduledDimensions | null;
    cloudflareProducts?:CloudflareProductAssessment[];cloudflareZones?:CloudflareScheduledZones;
    openRouterEvidence?:AccountReceiptProof & {groups?:OpenRouterScheduledGroups};moonshotEvidence?:AccountReceiptProof & {products:MoonshotScheduledProducts|null;productProof:string|null;monitorProducts:boolean};
    githubEvidence?:AccountReceiptProof & {products?:GitHubScheduledProducts};
    openAIEvidence?:AccountReceiptProof;vercelEvidence?:AccountReceiptProof & VercelProductScope;aimlapiEvidence?:AccountReceiptProof & Pick<AimlapiCostIncidentEvidence,'models'>}
): Promise<ApplyResult> {
  const assessedEpoch = instant(assessedAt);
  const openrouter = pending.provider === 'openrouter';
  const moonshot = pending.provider === 'moonshot';
  const github = pending.provider === 'github';
  const openai = pending.provider === 'openai';
  const vercel = pending.provider === 'vercel';
  const aimlapi = pending.provider === 'aimlapi';
  const expectedMetric = aimlapi ? aimlapiWalletCharge : vercel ? vercelBilledMetric : openrouter ? openRouterActivityMetric
    : moonshot ? moonshotDailyCharge : github ? githubPersonalMeteredMetric
      : pending.provider === 'cloudflare' ? cloudflareAnomalyMetric : pending.provider + '.daily_cost';
  const eligibleDate = vercel ? vercelCostAnomalyDate(undefined,new Date(assessedEpoch))
    : openai ? openAICostAnomalyDate(undefined,new Date(assessedEpoch))
    : moonshot ? moonshotDailyPeriod(assessedAt).reportedDate
    : previousDay(assessedEpoch - (pending.provider === 'oci' ? 2 * dayMilliseconds : 0));
  const recheckPrevious = openrouter || moonshot || github || openai || vercel || aimlapi;
  const accountEvidence = aimlapi ? aimlapiEvidence : vercel ? vercelEvidence : openai ? openAIEvidence : openrouter ? openRouterEvidence : github ? githubEvidence : moonshotEvidence;
  if (assessment.date !== pending.date || assessment.currency !== pending.currency || pending.metricId !== expectedMetric ||
      (recheckPrevious && (!accountEvidence || assessment.observed !== pending.reportedCost)) ||
      ((aimlapi || (vercel && !vercelEvidence?.monitorProducts)) && assessment.kind === 'unavailable') ||
      (pending.provider === 'cloudflare' && assessment.kind === 'unavailable' && !cloudflareProducts?.length && !cloudflareZones?.assessments.length) ||
      pending.date !== eligibleDate) {
    return 'stale';
  }
  const scheduledModels=aimlapi ? aimlapiEvidence?.models : undefined;
  let binding:readonly (string|number|null)[] = [pending.connectionId, pending.metricId, pending.currency, pending.date, pending.generation, pending.token, assessedAt,
    pending.observedThrough,pending.billingAccountKey,pending.sourceRecordKey,assessment.observed,
    assessment.thresholds.minimumAbsoluteIncrease,assessment.thresholds.minimumRelativeIncreaseBps,
    recheckPrevious ? (scheduledModels && accountEvidence ? claimProof(accountEvidence.proof) : accountEvidence?.proof ?? null)
      : pending.provider === 'oci' && dimensions ? JSON.stringify(dimensions.receipts) : null] as const;
  const activeScope = pending.provider === 'anthropic' || openrouter || openai
    ? `i.connection_id = p.connection_id AND i.metric_id = '${expectedMetric}'`
    : `i.billing_account_key = p.pending_billing_account_key AND i.metric_id = '${expectedMetric}'`;
  const organization = github && isGitHubOrganizationAnomalyKey(pending.sourceRecordKey);
  const moonshotScope = !moonshotEvidence ? '' :
    ` AND ${moonshotEvidence.monitorProducts ? '' : 'NOT '}${moonshotProductPendingEligible}`;
  const vercelScope = vercelEvidence?.monitorProducts ? vercelProductPendingEligible : 'NOT '+vercelProductPendingEligible;
  let guardedPending = aimlapi ? guardPending(`${aimlapiPendingEvidence} AND ${aimlapiAnomalyProof}`,aimlapiAnomalyProofCtes+', ')
    : vercel ? guardPending(vercelPendingEvidence+' AND '+vercelScope,vercelAnomalyProofCtes+', ')
    : github ? guardPending(
    `${githubPendingEvidence} AND ${organization ? githubOrganizationAnomalyProof : githubPersonalAnomalyProof}`,
    (organization ? githubOrganizationAnomalyProofCtes : githubPersonalAnomalyProofCtes) + ', ')
    : openai ? guardPending(openAIPendingEvidence,openAIAnomalyProofCtes+', ')
      : guardPending(moonshot ? moonshotPendingEvidence+moonshotScope : accountPendingEvidence);
  const state = await db.prepare(`
    ${guardedPending}
    SELECT p.last_assessed_day AS lastAssessedDay, p.last_assessed_generation AS lastAssessedGeneration,
      p.last_assessed_billing_account_key AS lastAssessedAccount,i.id AS incidentId, i.recovery_threshold AS recoveryThreshold,
      i.healthy_days AS healthyDays
    FROM pending p LEFT JOIN cost_anomaly_incidents i ON ${activeScope}
      AND i.currency = p.currency AND i.resolved_at IS NULL
  `).bind(...binding).first<IncidentState>();
  if (!state) return 'stale';

  let result: ApplyResult = 'assessed';
  const writes: D1PreparedStatement[] = [];
  // A selected product scope also claims a missing snapshot. A newly confirmed split keeps the token available for retry.
  const productBatch=moonshot && moonshotEvidence?.monitorProducts ? await moonshotProductIncidentWrites(db,pending,
    moonshotEvidence.products,moonshotEvidence.productProof,assessment.thresholds,guardedPending,binding,state)
    : vercel && vercelEvidence?.monitorProducts ? await vercelProductIncidentWrites(db,pending,vercelEvidence,assessment,guardedPending,binding,state) : null;
  if (vercel && vercelEvidence?.monitorProducts && !productBatch) return 'stale';
  if (productBatch) {
    writes.push(...productBatch.claims);
    binding=[...binding.slice(0,5),productBatch.token,...binding.slice(6)];
    // The unique replacement token is visible only inside the batch that proved all receipts and active state.
    guardedPending=guardPending('p.pending_billing_account_key=?9 AND p.pending_source_record_key=?10 AND p.pending_reported_cost=?11 AND ?14 IS NOT NULL');
  }
  if ((moonshot || vercel) && assessment.kind==='unavailable') {
    if (!productBatch) return 'stale';
    const discard=db.prepare(`${guardedPending}
      UPDATE cost_anomaly_progress SET ${clearPending} WHERE connection_id=?1 AND metric_id=?2 AND currency=?3
        AND EXISTS (SELECT 1 FROM pending)`).bind(...binding);
    const applied=(await db.batch([...writes,...productBatch.writes,discard])).at(-1);
    return applied?.meta.changes ? 'assessed' : 'stale';
  }
  const modelGuards=scheduledModels ? aimlapiModelGuards() : null;
  const models=modelGuards && scheduledModels ? await aimlapiModelIncidentWrites(db,pending,scheduledModels,assessment.thresholds,
    modelGuards.proof,modelGuards.claimed,binding,state.incidentId) : null;
  if (models && modelGuards) {
    writes.push(models.claim);
    guardedPending=modelGuards.claimed;
  }
  const anomaly = isAnomaly(assessment);
  if (state.incidentId !== null) {
    const threshold = state.recoveryThreshold!;
    const healthy = assessment.kind !== 'unavailable' && atOrBelowOpeningBaseline(assessment.observed,threshold);
    const previous = previousDay(Date.parse(pending.date));
    const consecutive = state.lastAssessedDay === previous && state.lastAssessedGeneration === pending.generation
      && state.lastAssessedAccount === pending.billingAccountKey
      && (!recheckPrevious || atOrBelowOpeningBaseline(accountEvidence?.previousComparableAmount ?? null,threshold));
    const healthyDays = healthy ? (consecutive ? state.healthyDays! : 0) + 1 : 0;
    const resolves = healthyDays === 2;

    writes.push(db.prepare(`
      ${guardedPending}
      UPDATE cost_anomaly_incidents SET
        healthy_days = ?15,
        last_anomaly_day = CASE WHEN ?16 THEN ?4 ELSE last_anomaly_day END,
        resolved_day = CASE WHEN ?15 = 2 THEN ?4 END,
        resolved_at = CASE WHEN ?15 = 2 THEN ?7 END
      WHERE id = ?17 AND resolved_at IS NULL AND EXISTS (SELECT 1 FROM pending)
    `).bind(...binding, healthyDays, Number(anomaly && !healthy), state.incidentId));
    if (resolves) result = 'resolved';
  } else if (anomaly) {
    if (assessment.expected === null || assessment.expected.startsWith('-') || assessment.observed === null) {
      throw new RangeError('invalid_anomaly_opening');
    }
    const delta = subtractDecimal(assessment.observed, assessment.expected);
    if (delta === '0' || delta.startsWith('-')) throw new RangeError('invalid_anomaly_opening');
    writes.push(db.prepare(`
      ${guardedPending}
      INSERT INTO cost_anomaly_incidents (
        id, connection_id, metric_id, currency, opened_day, opened_at, opening_assessment, recovery_threshold, last_anomaly_day,billing_account_key,
        aimlapi_opening_evidence
      )
      SELECT ?15, connection_id, metric_id, currency, ?4, ?7, ?16, ?17, ?4,pending_billing_account_key,
        CASE WHEN metric_id='${aimlapiWalletCharge}' THEN json_extract(?14,'$.semantic') END FROM pending
    `).bind(...binding, crypto.randomUUID(), JSON.stringify(assessment), assessment.expected));
    result = 'opened';
  }

  if (pending.provider === 'oci' && dimensions) {
    const dimension = await ociDimensionIncidentWrites(db,pending,dimensions,
      state.lastAssessedAccount === pending.billingAccountKey,guardedPending,binding);
    writes.push(...dimension.writes);
    if (dimension.noticeAnchor) writes.push(ociDimensionDigestWrite(db,dimension.noticeAnchor));
  }
  if (pending.provider === 'cloudflare' && cloudflareProducts?.length) {
    writes.push(...await cloudflareProductIncidentWrites(db,pending,cloudflareProducts,{
      guardedPending,binding,accountOpened:result === 'opened',continuingScope:state.lastAssessedAccount === pending.billingAccountKey
    }));
  }
  if (pending.provider === 'cloudflare' && cloudflareZones?.assessments.length) {
    writes.push(...await cloudflareZoneIncidentWrites(db,pending,cloudflareZones,{
      guardedPending,binding,continuingScope:state.lastAssessedAccount === pending.billingAccountKey
    }));
  }

  if (github && githubEvidence?.products) {
    writes.push(...await githubProductIncidentWrites(db,pending,githubEvidence.products,{
      guardedPending,binding,continuingPayer:state.lastAssessedAccount===pending.billingAccountKey,
      accountOpened:result==='opened',previousAccountIncident:state.incidentId
    }));
  }

  if (openrouter && openRouterEvidence?.groups) {
    writes.push(...await openRouterGroupIncidentWrites(db,pending,openRouterEvidence.groups,guardedPending,binding));
  }
  if (models) writes.push(...models.writes);
  if (productBatch) writes.push(...productBatch.writes);

  // An incident can belong to an earlier credential for this payer. If that
  // connection was deleted after the state read, leave the date available to retry.
  const previousPayerIncident = github || vercel || aimlapi || moonshot ? state.incidentId : null;
  const progress = db.prepare(`
    ${guardedPending}
    UPDATE cost_anomaly_progress SET last_assessed_day = ?4, last_assessed_generation = ?5, pending_day = NULL, pending_generation = NULL,
      pending_token = NULL, pending_at = NULL,last_assessed_billing_account_key = pending_billing_account_key,
      pending_billing_account_key = NULL,pending_source_record_key = NULL,pending_source_revision = NULL,pending_reported_cost = NULL
    WHERE connection_id = ?1 AND metric_id = ?2 AND currency = ?3 AND EXISTS (SELECT 1 FROM pending)
      ${previousPayerIncident === null ? '' : 'AND EXISTS (SELECT 1 FROM cost_anomaly_incidents WHERE id=?15)'}
  `);
  writes.push(previousPayerIncident === null ? progress.bind(...binding) : progress.bind(...binding,previousPayerIncident));
  const applied = (await db.batch(writes)).at(-1);
  return applied?.meta.changes ? result : 'stale';
}
