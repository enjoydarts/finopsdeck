import { collectProvider, findProvider, ProviderError, type ProviderObservation } from '../../../../../packages/providers/src/index.ts';
import { outboundProviders, ReauthorizationRequired } from './outbound-providers.ts';
import { decryptCredentials } from '../../../../../packages/core/src/security.ts';
import { balanceAlertWrites } from './balance-rules.ts';
import { thresholdAlertWrites } from './alert-thresholds.ts';
import { drainNotificationOutbox } from './notifications.ts';
import { reserveQueueOperations, reservedQueueOperations } from './collection-operations.ts';

const leaseMilliseconds = 60 * 60 * 1000;
const manualCooldown = 5 * 60 * 1000;

export interface CollectionJob {
  connectionId: string;
  generation: number;
  leaseToken: string;
  observedAt: string;
}
interface CollectionTarget {
  providerId: string;
  encrypted: string;
}
type EnqueueResult = 'queued' | 'unavailable' | 'budget';

export async function enqueueConnection(env: Env, connectionId: string, manual = false): Promise<EnqueueResult> {
  const now = Date.now();
  const leaseToken = crypto.randomUUID();
  const target = await env.DB.prepare(`
    UPDATE connections SET lease_token = ?, lease_until = ?, last_attempt_at = ?, processing_until = NULL
    WHERE id = ? AND status <> 'paused' AND (lease_until IS NULL OR lease_until <= ?)
      AND ((? = 0 AND due_at <= ?) OR (? = 1 AND (last_attempt_at IS NULL OR last_attempt_at <= ?)))
    RETURNING generation
  `).bind(leaseToken, now + leaseMilliseconds, now, connectionId, now, manual ? 1 : 0, now, manual ? 1 : 0,
    now - manualCooldown).first<{ generation: number }>();
  if (!target) return 'unavailable';
  const observedAt = new Date(now).toISOString();
  try {
    const reserved = await reserveQueueOperations(env.DB, observedAt.slice(0, 10));
    if (!reserved) {
      await releaseLease(env.DB, connectionId, leaseToken);
      return 'budget';
    }

    await env.COLLECT_QUEUE.send({ connectionId, generation: target.generation, leaseToken, observedAt } satisfies CollectionJob);
    return 'queued';
  } catch {
    await releaseLease(env.DB, connectionId, leaseToken);
    return 'unavailable';
  }
}

function releaseLease(db: D1Database, connectionId: string, leaseToken: string) {
  return db.prepare('UPDATE connections SET lease_token = NULL, lease_until = NULL WHERE id = ? AND lease_token = ?')
    .bind(connectionId, leaseToken).run();
}

export async function runScheduler(env: Env): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    SELECT id FROM connections
    WHERE status <> 'paused' AND due_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
      AND EXISTS (
        SELECT 1 FROM queue_budget_settings s LEFT JOIN queue_budget b ON b.day = ?
        WHERE s.id = 1 AND s.daily_limit >= COALESCE(b.reserved_operations, 0) + ?
      )
    ORDER BY due_at, id LIMIT 10
  `).bind(now, now, new Date(now).toISOString().slice(0, 10), reservedQueueOperations).all<{ id: string }>();
  for (const { id } of results) {
    if (await enqueueConnection(env, id) === 'budget') break;
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= ? LIMIT 20)').bind(now),
    env.DB.prepare('DELETE FROM login_attempts WHERE key IN (SELECT key FROM login_attempts WHERE window_start < ? LIMIT 20)').bind(Math.floor(now / 1000) - 3600)
  ]);
  // Leave room for collection queue failures and lease releases in a busy cron invocation.
  await drainNotificationOutbox(env, results.length >= 9 ? 1 : 3);
}

const metricColumns = [
  'connection_id', 'resource_id', 'metric_id', 'kind', 'value', 'unit', 'currency', 'source', 'quality', 'coverage',
  'completeness', 'observed_at', 'period_start', 'period_end', 'provider_updated_at', 'reset_at'
];
const metricKey = ['connection_id', 'resource_id', 'metric_id', 'currency'];
const metricPayloadMatch = metricColumns.filter((column) => !metricKey.includes(column) && column !== 'observed_at')
  .map((column) => `p.${column} IS s.${column}`).join(' AND ');
const inputMetric = `
  SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM connections
  WHERE id = ? AND generation = ? AND lease_token = ? AND status <> 'paused'
`;

// The write to history runs before the current row is replaced. Active costs keep
// their observation timestamps because project allocation rules can change during a billing period.
const compactableSnapshot = `(
  p.kind IN ('gauge', 'balance', 'limit')
  OR (p.kind = 'period_total' AND (p.period_start < p.period_end OR p.reset_at > p.observed_at))
  OR (p.kind = 'cost' AND p.period_start < p.period_end AND p.period_end <= p.observed_at)
)`;

const insertObservation = `
  WITH incoming (${metricColumns.join(', ')}) AS (${inputMetric}), latest AS (
    SELECT ${metricColumns.map((column) => 'm.' + column).join(', ')}
    FROM incoming JOIN metric_current m USING (${metricKey.join(', ')})
  )
  INSERT INTO observations (${metricColumns.join(', ')})
  SELECT s.* FROM incoming s
  WHERE NOT EXISTS (
    SELECT 1 FROM latest p
    WHERE p.observed_at < s.observed_at AND substr(p.observed_at, 1, 10) = substr(s.observed_at, 1, 10)
      AND ${compactableSnapshot} AND ${metricPayloadMatch}
      AND (p.period_end IS NULL OR p.period_end <= p.observed_at OR s.observed_at < p.period_end)
      AND (p.reset_at IS NULL OR p.reset_at <= p.observed_at OR s.observed_at < p.reset_at)
  )
  -- A late change can make a previously skipped current sample relevant to history.
  UNION ALL
  SELECT p.* FROM latest p CROSS JOIN incoming s
  WHERE p.observed_at > s.observed_at AND substr(p.observed_at, 1, 10) = substr(s.observed_at, 1, 10)
    AND ${compactableSnapshot} AND NOT (${metricPayloadMatch})
  ON CONFLICT (${metricKey.join(', ')}, observed_at) DO NOTHING
`;

const upsertMetric = `
  INSERT INTO metric_current (${metricColumns.join(', ')}) ${inputMetric}
  ON CONFLICT (${metricKey.join(', ')}) DO UPDATE SET
    kind = excluded.kind, value = excluded.value, unit = excluded.unit,
    observed_at = excluded.observed_at, quality = excluded.quality,
    coverage = excluded.coverage, completeness = excluded.completeness, source = excluded.source,
    period_start = excluded.period_start, period_end = excluded.period_end,
    provider_updated_at = excluded.provider_updated_at, reset_at = excluded.reset_at
  WHERE excluded.observed_at >= metric_current.observed_at
`;

function persistMetric(
  db: D1Database, job: CollectionJob, point: ProviderObservation, table: 'observations' | 'metric_current'
): D1PreparedStatement {
  return db.prepare(table === 'observations' ? insertObservation : upsertMetric)
    .bind(point.resourceId, point.metricId, point.kind, point.value, point.unit, point.currency ?? '',
      point.source, point.quality, point.coverage, point.completeness, point.observedAt, point.periodStart ?? null,
      point.periodEnd ?? null, point.providerUpdatedAt ?? null, point.resetAt ?? null, job.connectionId, job.generation, job.leaseToken);
}

function isJob(value: unknown): value is CollectionJob {
  if (!value || typeof value !== 'object') return false;
  const job = value as Partial<CollectionJob>;
  return typeof job.connectionId === 'string' && typeof job.generation === 'number' &&
    typeof job.leaseToken === 'string' && typeof job.observedAt === 'string' &&
    Number.isFinite(Date.parse(job.observedAt));
}

export async function runCollection(env: Env, input: unknown): Promise<void> {
  if (!isJob(input)) return;
  const job = input;
  const { DB } = env;
  const now = Date.now();
  const claim = await DB.prepare(`
    UPDATE connections SET processing_until = ?
    WHERE id = ? AND generation = ? AND lease_token = ? AND lease_until > ?
      AND status <> 'paused' AND (processing_until IS NULL OR processing_until <= ?)
    RETURNING id
  `).bind(now + 30_000, job.connectionId, job.generation, job.leaseToken, now, now).first();
  if (!claim) return;

  const target = await DB.prepare(`
    SELECT c.provider_id AS providerId, k.encrypted
    FROM connections c JOIN credentials k ON k.connection_id = c.id
    WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
  `).bind(job.connectionId, job.generation, job.leaseToken).first<CollectionTarget>();
  if (!target) return;

  let points: readonly ProviderObservation[];
  try {
    const values = await decryptCredentials(env.DATA_ENCRYPTION_KEY_V1, job.connectionId, target.encrypted);
    const adapter = outboundProviders.get(target.providerId);
    points = adapter && values.transport === adapter.transport
      ? await adapter.collect(env, job.connectionId, target.encrypted, values, job.observedAt)
      : await collectProvider(target.providerId, values, job.observedAt);
  } catch (cause) {
    const code = cause instanceof ProviderError ? cause.code : 'collection_failed';
    await DB.batch([
      DB.prepare(`
        INSERT INTO alerts (id, connection_id, kind, created_at)
        SELECT ?, id, 'connection_failed', ? FROM connections
        WHERE id = ? AND generation = ? AND lease_token = ?
        ON CONFLICT DO NOTHING
      `).bind(crypto.randomUUID(), job.observedAt, job.connectionId, job.generation, job.leaseToken),
      DB.prepare(`
        UPDATE connections SET status = ?, last_error = ?, due_at = ?, lease_token = NULL, lease_until = NULL
        WHERE id = ? AND generation = ? AND lease_token = ?
      `).bind(cause instanceof ReauthorizationRequired ? 'paused' : 'partial', code, Date.now() + 30 * 60 * 1000, job.connectionId, job.generation, job.leaseToken)
    ]);
    return;
  }

  const definition = findProvider(target.providerId);
  const seconds = definition?.jobs[0]?.intervalSeconds ?? 3600;
  const writes = points.flatMap((point) => [
    persistMetric(DB, job, point, 'observations'),
    persistMetric(DB, job, point, 'metric_current')
  ]);
  const [balanceWrites, thresholdWrites] = await Promise.all([
    balanceAlertWrites(DB, job, points),
    thresholdAlertWrites(DB, job, target.providerId, points)
  ]);
  writes.push(
    ...balanceWrites,
    ...thresholdWrites,
    DB.prepare(`
      DELETE FROM metric_current WHERE connection_id = ? AND observed_at < ?
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.connectionId, job.observedAt, job.connectionId, job.generation, job.leaseToken),
    DB.prepare(`
      UPDATE alerts SET resolved_at = ? WHERE connection_id = ? AND kind = 'connection_failed' AND resolved_at IS NULL
      AND EXISTS (SELECT 1 FROM connections WHERE id = ? AND generation = ? AND lease_token = ?)
    `).bind(job.observedAt, job.connectionId, job.connectionId, job.generation, job.leaseToken),
    DB.prepare(`
      UPDATE connections SET status = 'connected', last_collected_at = MAX(COALESCE(last_collected_at, ''), ?),
        last_error = NULL, due_at = ?,
        lease_token = NULL, lease_until = NULL
      WHERE id = ? AND generation = ? AND lease_token = ?
    `).bind(job.observedAt, Date.now() + seconds * 1000, job.connectionId, job.generation, job.leaseToken)
  );
  await DB.batch(writes);
}
