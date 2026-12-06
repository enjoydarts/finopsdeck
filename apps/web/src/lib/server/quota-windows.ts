import { normalizeQuotaWindow, quotaUtilizationPercent, type QuotaWindow } from '../../../../../packages/plugin-sdk/src/quota.ts';
import { combineDecimals, instant } from '../../../../../packages/plugin-sdk/src/validation.ts';
import type { ResourceMetricRefresh } from '../../../../../packages/plugin-sdk/src/types.ts';
import { verifiedCloudflareWorkersPaidQuotaWindow, visibleCloudflareAllowanceWindow } from './cloudflare-allowance-evidence.ts';

interface CollectionLease {
  connectionId: string;
  generation: number;
  leaseToken: string;
}

export interface QuotaWindowView extends QuotaWindow {
  connectionLabel: string;
  providerId: string;
  resourceName: string | null;
  remaining: string | null;
  windowId: string;
  utilizationPercent: string | null;
  availability: 'available' | 'stale';
}

export interface QuotaObservationScope {
  sectionMetrics?: { ids: readonly string[]; other: boolean };
  observedFrom?: string;
  observedTo?: string;
}

interface QuotaReadScope extends QuotaObservationScope {
  /** Authorization is resolved by the single-admin application's request hook. */
  authenticated: boolean;
  connectionId?: string;
  scopeId?: string;
  asOf?: string;
  currency?: string;
  onlyIncluded?: boolean;
}

// Date bounds apply to the selected reading, after any newer window can supersede it.
export function quotaObservationFilters(scope: QuotaObservationScope, bind: (value: string) => string) {
  const section = scope.sectionMetrics;
  const metrics = section
    ? `AND q.metric_key ${section.other ? 'NOT IN' : 'IN'} (SELECT value FROM json_each(${bind(JSON.stringify(section.ids))}))`
    : '';
  const from = scope.observedFrom ? `AND q.observed_at >= ${bind(scope.observedFrom)}` : '';
  const to = scope.observedTo ? `AND q.observed_at < ${bind(scope.observedTo)}` : '';
  return { metrics, dates: `${from} ${to}` };
}

const seriesKey = [
  'connection_id', 'scope', 'scope_id', 'metric_key', 'kind', 'unit', 'currency', 'window_type', 'window_cadence', 'origin'
];
const columns = [
  ...seriesKey, 'window_id', 'used', 'quota_limit', 'limit_kind', 'window_start', 'window_end', 'reset_at', 'timezone',
  'observed_at', 'quality', 'coverage', 'source_ref'
];

function windowId({ windowStart, windowEnd, resetAt }: QuotaWindow): string {
  // The stable start lets a later source update fill in or correct the other boundaries in place.
  if (windowStart) return 'start:' + windowStart;
  if (windowEnd) return 'end:' + windowEnd;
  if (resetAt) return 'reset:' + resetAt;
  return 'unbounded';
}

const upsert = `
  INSERT INTO quota_windows (${columns.join(', ')})
  SELECT c.id, ${columns.slice(1).map((_, i) => `entry.value ->> '$[${i}]'`).join(', ')}
  FROM connections c CROSS JOIN json_each(?) entry
  WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
  ON CONFLICT (${seriesKey.join(', ')}, window_id) DO UPDATE SET
    used = excluded.used, quota_limit = excluded.quota_limit, limit_kind = excluded.limit_kind,
    window_start = excluded.window_start, window_end = excluded.window_end, reset_at = excluded.reset_at,
    timezone = excluded.timezone, observed_at = excluded.observed_at, quality = excluded.quality,
    coverage = excluded.coverage, source_ref = excluded.source_ref
  WHERE excluded.observed_at > quota_windows.observed_at
`;

/** Appended to the collector's batch so the quota update and lease transition are atomic. */
export function quotaWindowWrites(db: D1Database, job: CollectionLease, windows: readonly QuotaWindow[]): D1PreparedStatement[] {
  if (windows.some(({ connectionId }) => connectionId !== job.connectionId)) throw new Error('quota_connection_mismatch');
  const rows = windows.map(normalizeQuotaWindow);
  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < rows.length; offset += 64) {
    const values = rows.slice(offset, offset + 64).map((row) => [
      row.scope, row.scopeId, row.metricKey, row.kind, row.unit, row.currency ?? '', row.windowType, row.windowCadence ?? '',
      row.quality === 'manual' ? 'manual' : 'provider', windowId(row), row.used, row.limit, row.limitKind, row.windowStart,
      row.windowEnd, row.resetAt, row.timezone, row.observedAt, row.quality, row.coverage, row.sourceRef
    ]);
    statements.push(db.prepare(upsert).bind(JSON.stringify(values), job.connectionId, job.generation, job.leaseToken));
  }
  return statements;
}

export function retireQuotaWindows(db:D1Database, job:CollectionLease & {observedAt:string}, metricKeys:readonly string[],
  options: {cloudflareWorkersPaid?: boolean} = {}) {
  if (!metricKeys.length) return [];
  const source = options.cloudflareWorkersPaid ? ` AND ${verifiedCloudflareWorkersPaidQuotaWindow('q')}` : '';
  return [db.prepare("DELETE FROM quota_windows AS q WHERE q.connection_id = ? AND q.origin = 'provider'" +
    " AND q.observed_at < ? AND (q.window_end IS NULL OR q.window_end > ?) AND (q.reset_at IS NULL OR q.reset_at > ?)" +
    source +
    " AND q.metric_key IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM connections c" +
    " WHERE c.id = q.connection_id AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused')")
    .bind(job.connectionId,job.observedAt,job.observedAt,job.observedAt,JSON.stringify(metricKeys),job.generation,job.leaseToken)];
}

export function retireScopedQuotaWindows(db:D1Database,job:CollectionLease & {observedAt:string},
  refreshes:readonly ResourceMetricRefresh[]|undefined) {
  if (!refreshes?.length) return [];
  return [db.prepare(`DELETE FROM quota_windows AS q
    WHERE q.connection_id = ? AND q.origin = 'provider' AND q.observed_at < ?
      AND (q.window_end IS NULL OR q.window_end > ?) AND (q.reset_at IS NULL OR q.reset_at > ?)
      AND EXISTS (SELECT 1 FROM json_each(?) scopes JOIN json_each(scopes.value,'$.metricIds') metrics
        WHERE q.metric_key = metrics.value AND (
          q.scope_id = json_extract(scopes.value,'$.resourceId') OR
          (json_extract(scopes.value,'$.descendants') = 1 AND
            substr(q.scope_id,1,length(json_extract(scopes.value,'$.resourceId'))+1) = json_extract(scopes.value,'$.resourceId') || '/')))
      AND EXISTS (SELECT 1 FROM connections c
        WHERE c.id = q.connection_id AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused')`)
    .bind(job.connectionId,job.observedAt,job.observedAt,job.observedAt,JSON.stringify(refreshes),job.generation,job.leaseToken)];
}

export function retireMissingQuotaScopes(db:D1Database,job:CollectionLease & {observedAt:string},
  completeMetricKeys:readonly string[],windows:readonly QuotaWindow[]) {
  if (!completeMetricKeys.length) return [];
  return [db.prepare(`DELETE FROM quota_windows AS q
    WHERE q.connection_id = ? AND q.origin = 'provider' AND q.observed_at < ?
      AND (q.window_end IS NULL OR q.window_end > ?) AND (q.reset_at IS NULL OR q.reset_at > ?)
      AND q.metric_key IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) present
        WHERE q.metric_key = present.value ->> '$[0]' AND q.scope_id = present.value ->> '$[1]'
          AND q.unit = present.value ->> '$[2]' AND q.currency = present.value ->> '$[3]')
      AND EXISTS (SELECT 1 FROM connections c
        WHERE c.id = q.connection_id AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused')`)
    .bind(job.connectionId,job.observedAt,job.observedAt,job.observedAt,JSON.stringify(completeMetricKeys),
      JSON.stringify(windows.map(window=>[window.metricKey,window.scopeId,window.unit,window.currency ?? ''])),job.generation,job.leaseToken)];
}

// The initial quota integrations collect hourly. Allow one scheduled retry before treating a sample as stale.
const maxSnapshotAgeMs = 2 * 60 * 60 * 1000;

/** Return the latest known window for each series, including stale rows. Scope IDs are connection-local. */
export async function listQuotaWindows(db: D1Database, options: QuotaReadScope): Promise<QuotaWindowView[]> {
  if (options.authenticated !== true || (options.scopeId !== undefined && options.connectionId === undefined)) return [];
  const asOf = options.asOf === undefined ? new Date().toISOString() : instant(options.asOf);
  const filters = ['q.observed_at <= ?', visibleCloudflareAllowanceWindow('q')];
  const args = [asOf];
  if (options.connectionId !== undefined) {
    filters.push('q.connection_id = ?');
    args.push(options.connectionId);
  }
  if (options.scopeId !== undefined) {
    filters.push('q.scope_id = ?');
    args.push(options.scopeId);
  }
  if (options.currency !== undefined) {
    filters.push('q.currency = ?');
    args.push(options.currency);
  }
  const selection = quotaObservationFilters(options, value => { args.push(value); return '?'; });
  const included = options.onlyIncluded ? `AND q.kind IN ('free_tier','included') AND q.limit_kind = 'finite'
    AND q.used IS NOT NULL AND q.quota_limit IS NOT NULL AND q.quality = 'actual' AND q.coverage = 'complete'` : '';

  const { results } = await db.prepare(`
    WITH latest AS (
      SELECT q.*, ROW_NUMBER() OVER (
        PARTITION BY ${seriesKey.map((key) => 'q.' + key).join(', ')}
        ORDER BY COALESCE(q.window_start, q.window_end, q.reset_at, q.observed_at) DESC, q.observed_at DESC, q.window_id DESC
      ) AS rank
      FROM quota_windows q WHERE ${filters.join(' AND ')} ${selection.metrics}
    )
    SELECT q.connection_id AS connectionId, q.scope_id AS scopeId, q.scope, q.metric_key AS metricKey,
      q.kind, q.unit, NULLIF(q.currency, '') AS currency, q.window_type AS windowType,
      NULLIF(q.window_cadence, '') AS windowCadence, q.window_id AS windowId, q.used, q.quota_limit AS "limit",
      q.limit_kind AS limitKind, q.window_start AS windowStart, q.window_end AS windowEnd, q.reset_at AS resetAt,
      q.timezone, q.observed_at AS observedAt, q.quality, q.coverage, q.source_ref AS sourceRef, c.status AS connectionStatus,
      c.label AS connectionLabel, c.provider_id AS providerId, c.resource_inventory_at AS inventoryAt, r.name AS resourceName
    FROM latest q JOIN connections c ON c.id = q.connection_id
    LEFT JOIN collection_resources r ON r.connection_id = q.connection_id AND r.resource_id = q.scope_id
    WHERE q.rank = 1 ${selection.dates} ${included}
    ORDER BY q.connection_id, q.scope, q.scope_id, q.metric_key, q.kind, q.unit, q.currency, q.window_type, q.window_cadence, q.origin
  `).bind(...args).all<QuotaWindow & { windowId: string; connectionStatus: string; connectionLabel: string; providerId: string;
    inventoryAt: string | null; resourceName: string | null }>();

  const staleBefore = Date.parse(asOf) - maxSnapshotAgeMs;
  return results.map(({ connectionStatus, inventoryAt, ...row }) => {
    // A complete newer AWS offer list either writes a new matching usage and limit or retires the pair.
    const retiredOffer = row.providerId === 'aws' && row.sourceRef === 'aws.freetier.usage' &&
      inventoryAt !== null && inventoryAt <= asOf && inventoryAt > row.observedAt;
    return {
      ...row,
      remaining: remainingQuota(row),
      utilizationPercent: quotaUtilizationPercent(row),
      availability: connectionStatus === 'paused' || retiredOffer || Date.parse(row.observedAt) <= staleBefore ||
        (row.windowEnd !== null && row.windowEnd <= asOf) || (row.resetAt !== null && row.resetAt <= asOf) ? 'stale' : 'available'
    };
  });
}

function remainingQuota(row: QuotaWindow): string | null {
  if (row.limitKind !== 'finite' || row.used === null || row.limit === null) return null;
  const difference = combineDecimals(row.limit, row.used, 'subtract');
  return difference.startsWith('-') ? '0' : difference;
}
