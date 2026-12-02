import { subtractDecimal, type DailyCostAnomaly } from '../../../../../packages/pricing/src/index.ts';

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
  connectionId: string;
  generation: number;
  date: string;
  token: string;
  observedThrough: string;
}

export interface CostAnomalyIncident {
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

/** Read at most one marker. Old days wait for the next live marker to replace them. */
export function costAnomalyPendingQuery(db: D1Database, now = new Date()): D1PreparedStatement {
  return db.prepare(`
    SELECT p.connection_id AS connectionId, p.pending_generation AS generation, p.pending_day AS date, p.pending_token AS token,
      p.pending_at AS observedThrough
    FROM cost_anomaly_progress p JOIN connections c ON c.id = p.connection_id AND c.generation = p.pending_generation
    WHERE p.metric_id = ? AND p.currency = ? AND p.pending_day = ? AND p.pending_token IS NOT NULL AND ${eligibleConnection}
    ORDER BY p.connection_id LIMIT 1
  `).bind(metricId, currency, previousDay(now.getTime()));
}

export function nextCostAnomalyPending(db: D1Database, now = new Date()) {
  return costAnomalyPendingQuery(db, now).first<CostAnomalyPending>();
}

const incidentFields = `i.id, i.connection_id AS connectionId, c.label AS connectionLabel, i.metric_id AS metricId, i.currency,
  i.opened_day AS openedDay, i.opened_at AS openedAt, i.opening_assessment ->> '$.kind' AS kind,
  i.recovery_threshold AS expected, i.opening_assessment ->> '$.observed' AS observed,
  i.recovery_threshold AS recoveryThreshold, i.last_anomaly_day AS lastAnomalyDay,
  i.healthy_days AS healthyDays, i.acknowledged_at AS acknowledgedAt, i.resolved_day AS resolvedDay, i.resolved_at AS resolvedAt`;

export function activeCostAnomaly(db: D1Database, connectionId: string): Promise<CostAnomalyIncident | null> {
  return db.prepare(`
    SELECT ${incidentFields} FROM cost_anomaly_incidents i JOIN connections c ON c.id = i.connection_id
    WHERE i.connection_id = ? AND i.metric_id = ? AND i.currency = ? AND i.resolved_at IS NULL
  `).bind(connectionId, metricId, currency).first<CostAnomalyIncident>();
}

export async function loadCostAnomalyIncidents(db: D1Database, limit = 50): Promise<CostAnomalyIncident[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('invalid_anomaly_limit');
  const { results } = await db.prepare(`
    SELECT ${incidentFields} FROM cost_anomaly_incidents i JOIN connections c ON c.id = i.connection_id
    ORDER BY i.resolved_at IS NOT NULL, i.opened_at DESC, i.id LIMIT ?
  `).bind(limit).all<CostAnomalyIncident>();
  return results;
}

export async function acknowledgeCostAnomaly(db: D1Database, id: string, acknowledgedAt: string): Promise<boolean> {
  instant(acknowledgedAt);
  const { meta } = await db.prepare(`
    UPDATE cost_anomaly_incidents SET acknowledged_at = COALESCE(acknowledged_at, ?1)
    WHERE id = ?2 AND opened_at <= ?1
  `).bind(acknowledgedAt, id).run();
  return Boolean(meta.changes);
}

const pendingMatch = `
  SELECT p.connection_id, p.metric_id, p.currency, p.last_assessed_day, p.last_assessed_generation
  FROM cost_anomaly_progress p
  JOIN connections c ON c.id = p.connection_id AND c.generation = p.pending_generation
  WHERE p.connection_id = ?1 AND p.metric_id = ?2 AND p.currency = ?3 AND p.pending_day = ?4
    AND p.pending_generation = ?5 AND p.pending_token = ?6 AND p.pending_at <= ?7 AND ${eligibleConnection}
    AND (p.last_assessed_day IS NULL OR p.last_assessed_day < ?4)
`;

interface IncidentState {
  lastAssessedDay: string | null;
  lastAssessedGeneration: number | null;
  incidentId: string | null;
  recoveryThreshold: string | null;
  healthyDays: number | null;
}

function isAnomaly(assessment: DailyCostAnomaly): boolean {
  return assessment.kind !== 'normal' && assessment.kind !== 'unavailable';
}

/**
 * Applies one durable assessment for each increasing UTC day. Replays and
 * corrections can still change the read-only assessment, but never reopen an
 * incident for a date already consumed here.
 */
export async function applyCostAnomalyAssessment(
  db: D1Database, pending: CostAnomalyPending, assessment: DailyCostAnomaly, { assessedAt }: { assessedAt: string }
): Promise<ApplyResult> {
  const assessedEpoch = instant(assessedAt);
  if (assessment.date !== pending.date || assessment.currency !== currency || pending.date !== previousDay(assessedEpoch)) {
    return 'stale';
  }
  const binding = [pending.connectionId, metricId, currency, pending.date, pending.generation, pending.token, assessedAt] as const;
  const state = await db.prepare(`
    WITH pending AS (${pendingMatch})
    SELECT p.last_assessed_day AS lastAssessedDay, p.last_assessed_generation AS lastAssessedGeneration,
      i.id AS incidentId, i.recovery_threshold AS recoveryThreshold,
      i.healthy_days AS healthyDays
    FROM pending p LEFT JOIN cost_anomaly_incidents i ON i.connection_id = p.connection_id
      AND i.metric_id = p.metric_id AND i.currency = p.currency AND i.resolved_at IS NULL
  `).bind(...binding).first<IncidentState>();
  if (!state) return 'stale';

  let result: ApplyResult = 'assessed';
  const writes: D1PreparedStatement[] = [];
  const anomaly = isAnomaly(assessment);
  if (state.incidentId !== null) {
    const observed = assessment.observed;
    const difference = assessment.kind !== 'unavailable' && observed !== null && !observed.startsWith('-')
      ? subtractDecimal(observed, state.recoveryThreshold!) : null;
    const healthy = difference === '0' || (difference?.startsWith('-') ?? false);
    const previous = previousDay(Date.parse(pending.date));
    const consecutive = state.lastAssessedDay === previous && state.lastAssessedGeneration === pending.generation;
    const healthyDays = healthy ? (consecutive ? state.healthyDays! : 0) + 1 : 0;
    const resolves = healthyDays === 2;

    writes.push(db.prepare(`
      UPDATE cost_anomaly_incidents SET
        healthy_days = ?8,
        last_anomaly_day = CASE WHEN ?9 THEN ?4 ELSE last_anomaly_day END,
        resolved_day = CASE WHEN ?8 = 2 THEN ?4 END,
        resolved_at = CASE WHEN ?8 = 2 THEN ?7 END
      WHERE id = ?10 AND resolved_at IS NULL AND EXISTS (${pendingMatch})
    `).bind(...binding, healthyDays, Number(anomaly && !healthy), state.incidentId));
    if (resolves) result = 'resolved';
  } else if (anomaly) {
    if (assessment.expected === null || assessment.expected.startsWith('-') || assessment.observed === null) {
      throw new RangeError('invalid_anomaly_opening');
    }
    const delta = subtractDecimal(assessment.observed, assessment.expected);
    if (delta === '0' || delta.startsWith('-')) throw new RangeError('invalid_anomaly_opening');
    writes.push(db.prepare(`
      INSERT INTO cost_anomaly_incidents (
        id, connection_id, metric_id, currency, opened_day, opened_at, opening_assessment, recovery_threshold, last_anomaly_day
      )
      SELECT ?8, connection_id, metric_id, currency, ?4, ?7, ?9, ?10, ?4 FROM (${pendingMatch})
    `).bind(...binding, crypto.randomUUID(), JSON.stringify(assessment), assessment.expected));
    result = 'opened';
  }

  writes.push(db.prepare(`
    UPDATE cost_anomaly_progress SET last_assessed_day = ?4, last_assessed_generation = ?5, pending_day = NULL, pending_generation = NULL,
      pending_token = NULL, pending_at = NULL
    WHERE connection_id = ?1 AND metric_id = ?2 AND currency = ?3 AND EXISTS (${pendingMatch})
  `).bind(...binding));
  const applied = (await db.batch(writes)).at(-1);
  return applied?.meta.changes ? result : 'stale';
}
