export const reservedQueueOperations = 12;
const maximumDailyLimit = 6000;
const dayMilliseconds = 86_400_000;

export async function reserveQueueOperations(db: D1Database, day: string): Promise<boolean> {
  const reservation = await db.prepare(`
    INSERT INTO queue_budget (day, reserved_operations)
    SELECT ?1, ?2 FROM queue_budget_settings WHERE id = 1 AND daily_limit >= ?2
    ON CONFLICT(day) DO UPDATE SET reserved_operations = queue_budget.reserved_operations + excluded.reserved_operations
    WHERE queue_budget.reserved_operations + excluded.reserved_operations <= (
      SELECT daily_limit FROM queue_budget_settings WHERE id = 1
    )
    RETURNING day
  `).bind(day, reservedQueueOperations).first();
  return Boolean(reservation);
}

export async function saveDailyQueueLimit(
  db: D1Database, revisionInput: unknown, limitInput: unknown
): Promise<'saved' | 'invalid' | 'changed'> {
  if (typeof limitInput !== 'string' || !/^\d{1,4}$/.test(limitInput) ||
    typeof revisionInput !== 'string' || !/^\d{1,16}$/.test(revisionInput)) return 'invalid';
  const dailyLimit = Number(limitInput);
  const revision = Number(revisionInput);
  if (dailyLimit > maximumDailyLimit || !Number.isSafeInteger(revision)) return 'invalid';
  const { meta } = await db.prepare(`
    UPDATE queue_budget_settings SET daily_limit = ?1, revision = revision + (daily_limit <> ?1)
    WHERE id = 1 AND revision = ?2
  `).bind(dailyLimit, revision).run();
  return meta.changes ? 'saved' : 'changed';
}

interface DiagnosticsRow {
  dailyLimit: number;
  revision: number;
  reservedOperations: number;
  due: number;
  inFlight: number;
  paused: number;
  oldestDueAt: number | null;
  nextScheduledAt: number | null;
  lastCollectedAt: string | null;
}

export async function getCollectionDiagnostics(db: D1Database, now = Date.now()) {
  const asOf = new Date(now).toISOString();
  const day = asOf.slice(0, 10);
  const resetsAt = new Date(Date.parse(day + 'T00:00:00.000Z') + dayMilliseconds).toISOString();
  const row = await db.prepare(`
    WITH schedule AS (
      SELECT status, due_at, last_collected_at, COALESCE(lease_until > ?1, 0) AS leased
      FROM connections
    ), backlog AS (
      SELECT
        COUNT(*) FILTER (WHERE status <> 'paused' AND NOT leased AND due_at <= ?1) AS due,
        COUNT(*) FILTER (WHERE status <> 'paused' AND leased) AS inFlight,
        COUNT(*) FILTER (WHERE status = 'paused') AS paused,
        MIN(due_at) FILTER (WHERE status <> 'paused' AND NOT leased AND due_at <= ?1) AS oldestDueAt,
        MIN(due_at) FILTER (WHERE status <> 'paused' AND NOT leased AND due_at > ?1) AS nextScheduledAt,
        MAX(last_collected_at) AS lastCollectedAt
      FROM schedule
    )
    SELECT s.daily_limit AS dailyLimit, s.revision, COALESCE(b.reserved_operations, 0) AS reservedOperations, backlog.*
    FROM queue_budget_settings s CROSS JOIN backlog LEFT JOIN queue_budget b ON b.day = ?2
    WHERE s.id = 1
  `).bind(now, day).first<DiagnosticsRow>();
  if (!row) throw new Error('Missing daily queue budget settings');

  const { dailyLimit, revision, reservedOperations, due, inFlight, paused, oldestDueAt, nextScheduledAt, lastCollectedAt } = row;
  const remainingOperations = Math.max(dailyLimit - reservedOperations, 0);
  const budgetExhausted = remainingOperations < reservedQueueOperations;
  const state = due ? (budgetExhausted ? 'budget_blocked' : 'due') : 'idle';
  return {
    asOf,
    queue: {
      dailyLimit, revision, maximumDailyLimit, reservedOperations, remainingOperations, budgetExhausted,
      perCollection: reservedQueueOperations, resetsAt
    },
    collection: {
      due, inFlight, paused, state, lastCollectedAt,
      oldestDueAt: oldestDueAt === null ? null : new Date(oldestDueAt).toISOString(),
      nextScheduledAt: nextScheduledAt === null ? null : new Date(nextScheduledAt).toISOString()
    }
  };
}
