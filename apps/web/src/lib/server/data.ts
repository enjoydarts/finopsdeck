export interface Connection {
  id: string;
  providerId: string;
  label: string;
  status: 'pending' | 'connected' | 'partial' | 'paused';
  lastCollectedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface Metric {
  connectionId: string;
  connectionLabel: string;
  providerId: string;
  metricId: string;
  resourceId: string;
  kind: string;
  value: string;
  unit: string;
  currency: string | null;
  source: 'api' | 'fixture';
  quality: string;
  observedAt: string;
  coverage: string;
  completeness: string;
  periodStart: string | null;
  periodEnd: string | null;
  providerUpdatedAt: string | null;
  resetAt: string | null;
}

export interface Alert {
  id: string;
  connectionId: string;
  connectionLabel: string;
  kind: 'connection_failed' | 'low_balance' | 'no_data';
  createdAt: string;
  resolvedAt: string | null;
}

const connectionColumns = `id, provider_id AS providerId, label, status, last_collected_at AS lastCollectedAt,
  last_error AS lastError, created_at AS createdAt`;
const metricColumns = `m.connection_id AS connectionId, c.label AS connectionLabel, c.provider_id AS providerId,
  m.metric_id AS metricId, m.resource_id AS resourceId, m.kind, m.value, m.unit, NULLIF(m.currency, '') AS currency,
  m.source, m.quality, m.observed_at AS observedAt, m.coverage, m.completeness,
  m.period_start AS periodStart, m.period_end AS periodEnd, m.provider_updated_at AS providerUpdatedAt, m.reset_at AS resetAt`;

export async function connections(db: D1Database): Promise<Connection[]> {
  return (await db.prepare(`SELECT ${connectionColumns} FROM connections ORDER BY created_at DESC, id LIMIT 100`).all<Connection>()).results;
}

export function connection(db: D1Database, id: string): Promise<Connection | null> {
  return db.prepare(`SELECT ${connectionColumns} FROM connections WHERE id = ?`).bind(id).first<Connection>();
}

interface MetricQuery {
  connectionId?: string;
  kinds?: readonly string[];
  metricId?: string;
  window?: { from?: string; to?: string };
  history?: boolean;
  limit: number;
  offset?: number;
}

export async function queryMetrics(db: D1Database, options: MetricQuery): Promise<Metric[]> {
  const table = options.history ? 'observations' : 'metric_current';
  const conditions: string[] = [];
  const args: Array<string | number> = [];
  if (options.connectionId) {
    conditions.push('m.connection_id = ?');
    args.push(options.connectionId);
  }
  if (options.window?.from) {
    conditions.push('m.observed_at >= ?');
    args.push(options.window.from);
  }
  if (options.window?.to) {
    conditions.push('m.observed_at < ?');
    args.push(options.window.to);
  }
  if (options.metricId) {
    conditions.push('m.metric_id = ?');
    args.push(options.metricId);
  }
  if (options.kinds?.length) {
    conditions.push(`m.kind IN (${options.kinds.map(() => '?').join(', ')})`);
    args.push(...options.kinds);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await db.prepare(`SELECT ${metricColumns} FROM ${table} m
    JOIN connections c ON c.id = m.connection_id ${where}
    ORDER BY m.observed_at DESC, m.connection_id, m.resource_id, m.metric_id, m.currency LIMIT ? OFFSET ?`)
    .bind(...args, options.limit, options.offset ?? 0).all<Metric>();
  return result.results;
}

export function metrics(db: D1Database, connectionId?: string, history = false, limit = 500): Promise<Metric[]> {
  return queryMetrics(db, { connectionId, history, limit });
}

export async function alerts(db: D1Database, limit = 100, offset = 0): Promise<Alert[]> {
  return (await db.prepare(`
    SELECT a.id, a.connection_id AS connectionId, c.label AS connectionLabel, a.kind,
      a.created_at AS createdAt, a.resolved_at AS resolvedAt
    FROM alerts a JOIN connections c ON c.id = a.connection_id
    ORDER BY a.resolved_at IS NOT NULL, a.created_at DESC, a.id LIMIT ? OFFSET ?
  `).bind(limit, offset).all<Alert>()).results;
}

export async function dashboard(db: D1Database) {
  const [current, history, connected, warnings] = await Promise.all([
    metrics(db), metrics(db, undefined, true, 160), connections(db), alerts(db)
  ]);
  return { metrics: current, history, connections: connected, alerts: warnings };
}
