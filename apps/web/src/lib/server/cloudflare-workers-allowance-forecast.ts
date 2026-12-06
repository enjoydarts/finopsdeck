import type { QuotaWindow } from '../../../../../packages/plugin-sdk/src/quota.ts';
import { previousUtcDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { CloudflareWorkersAllowanceForecastEvidence } from '../../../../../packages/plugin-sdk/src/types.ts';
import { combineDecimals, instant } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { cloudflareWorkersAllowanceForecastRules as meters } from './allowance-forecast-sources.ts';
import { verifiedCloudflareWorkersPaidQuotaWindow } from './cloudflare-allowance-evidence.ts';
import { cloudflareBillingSourceRef } from './cloudflare-cost-evidence.ts';
import { quotaObservationFilters, type QuotaObservationScope } from './quota-windows.ts';

// SQLite matches the ordered IN-list in the partial index predicate from migration 0126.
const metricKeys = meters.map(({metricId})=>`'${metricId}'`).sort().join(',');
const latestQuota = (connection: string, metric: string, unit: string, through = '') => `(
  SELECT q.rowid FROM quota_windows q INDEXED BY cloudflare_workers_forecast_quota_latest
  WHERE q.connection_id=${connection} AND q.metric_key=${metric} AND q.unit=${unit}
    AND q.scope='account' AND q.scope_id='account' AND q.kind='included' AND q.currency=''
    AND q.window_type='billing' AND q.window_cadence='month' AND q.origin='provider'
    AND q.metric_key IN (${metricKeys}) ${through}
  ORDER BY q.observed_at DESC,q.window_id DESC LIMIT 1)`;

const verifiedCurrentQuota = `${verifiedCloudflareWorkersPaidQuotaWindow('q')}
  AND q.coverage='complete' AND q.timezone IS NULL AND q.window_id='start:' || q.window_start`;
const utcMidnight = (timestamp: string) => timestamp.slice(0,10) + 'T00:00:00.000Z';
const canonInteger = /^(?:0|[1-9]\d*)$/;
const canonDecimal = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

interface CollectionLease {
  connectionId: string;
  generation: number;
  leaseToken: string;
}

export interface CloudflareWorkersAllowanceForecastCandidate {
  connectionId: string;
  connectionLabel: string;
  connectionStatus: string;
  providerId: 'cloudflare';
  scopeId: 'account';
  scopeLabel: null;
  metricId: typeof meters[number]['metricId'];
  unit: typeof meters[number]['unit'];
  sourceRef: string;
  used: string;
  limit: string;
  observedAt: string;
  windowStart: string;
  resetAt: string;
  history: string;
  usdPrices: number;
}

function validQuantity(value: unknown, integer: boolean): value is string {
  return typeof value === 'string' && value.length <= 228 && (integer ? canonInteger : canonDecimal).test(value);
}

function boundedHistory(quotas: readonly QuotaWindow[], connectionId: string, meter: typeof meters[number],
  evidence: CloudflareWorkersAllowanceForecastEvidence) {
  const matching = quotas.filter(q=>q.metricKey===meter.metricId && q.connectionId===connectionId && q.sourceRef===meter.source &&
    q.scope==='account' && q.scopeId==='account' && q.unit===meter.unit && q.currency===null && q.timezone===null &&
    q.kind==='included' && q.limitKind==='finite' && q.windowType==='billing' && q.windowCadence==='month' &&
    q.quality==='actual' && q.coverage==='complete');
  const [quota] = matching;
  const {history,usdPrices} = evidence;
  const integer = meter.unit !== 'ms';
  if (matching.length !== 1 || !quota?.windowStart || !quota.windowEnd || quota.resetAt !== quota.windowEnd ||
    !validQuantity(quota.used,integer) || !validQuantity(quota.limit,integer) ||
    !Array.isArray(history) || history.length < 1 || history.length > 8 || typeof usdPrices !== 'boolean') return null;
  const head = history[0];
  if (!Array.isArray(head)) return null;
  const [usageThrough,headUsed] = head;
  const {periodStart:yesterday,periodEnd:today} = previousUtcDay(quota.observedAt);
  // A request can cross midnight before the subscription receipt confirms its original usage cutoff.
  if ((usageThrough !== today && usageThrough !== yesterday) || usageThrough <= quota.windowStart ||
    quota.observedAt >= quota.windowEnd || headUsed !== quota.used) return null;

  let laterThrough: string | null = null;
  let laterUsed = quota.used;
  for (const sample of history) {
    if (!Array.isArray(sample) || sample.length !== 2) return null;
    const [through,used] = sample;
    const parsedThrough = typeof through === 'string' ? Date.parse(through) : NaN;
    if (!Number.isFinite(parsedThrough) || through !== new Date(parsedThrough).toISOString() ||
      through !== utcMidnight(through) || through < quota.windowStart || !validQuantity(used,integer) ||
      (through === quota.windowStart && used !== '0') ||
      (laterThrough !== null && through >= laterThrough) ||
      combineDecimals(laterUsed,used,'subtract').startsWith('-')) return null;
    laterThrough = through;
    laterUsed = used;
  }
  return [meter.metricId,meter.unit,quota.windowStart,quota.windowEnd,quota.observedAt,usageThrough,
    quota.used,quota.limit,JSON.stringify(history),Number(usdPrices)];
}

/** Append after quota writes so a receipt can only describe the quota that won the collection batch. */
export function cloudflareWorkersAllowanceForecastWrites(db: D1Database, lease: CollectionLease, quotas: readonly QuotaWindow[],
  evidence: readonly CloudflareWorkersAllowanceForecastEvidence[] | undefined): D1PreparedStatement[] {
  if (!evidence?.length || !quotas.length) return [];
  const snapshots = meters.flatMap(meter=>{
    const matches = evidence.filter(entry=>entry.metricId===meter.metricId);
    const snapshot = matches.length===1 ? boundedHistory(quotas,lease.connectionId,meter,matches[0]!) : null;
    return snapshot ? [snapshot] : [];
  });
  if (!snapshots.length) return [];
  return [db.prepare(`
    WITH snapshots AS (
      SELECT value ->> '$[0]' AS metric_key,value ->> '$[1]' AS unit,value ->> '$[2]' AS window_start,
        value ->> '$[3]' AS window_end,value ->> '$[4]' AS observed_at,value ->> '$[5]' AS usage_through,
        value ->> '$[6]' AS used,value ->> '$[7]' AS quota_limit,value ->> '$[8]' AS history,
        value ->> '$[9]' AS usd_prices FROM json_each(?1)
    )
    INSERT INTO cloudflare_workers_allowance_forecasts
      (connection_id,metric_key,generation,window_start,window_end,observed_at,usage_through,used,quota_limit,history,usd_prices)
    SELECT c.id,q.metric_key,c.generation,q.window_start,q.window_end,q.observed_at,s.usage_through,
      q.used,q.quota_limit,s.history,s.usd_prices
    FROM connections c CROSS JOIN snapshots s
    JOIN quota_windows q ON q.rowid=${latestQuota('c.id','s.metric_key','s.unit')}
    WHERE c.id=?2 AND c.generation=?3 AND c.lease_token=?4 AND c.provider_id='cloudflare' AND c.status<>'paused'
      AND ${verifiedCurrentQuota}
      AND q.window_start=s.window_start AND q.window_end=s.window_end AND q.observed_at=s.observed_at
      AND q.used=s.used AND q.quota_limit=s.quota_limit
    ON CONFLICT (connection_id,metric_key) DO UPDATE SET
      generation=excluded.generation,window_start=excluded.window_start,window_end=excluded.window_end,
      observed_at=excluded.observed_at,usage_through=excluded.usage_through,used=excluded.used,
      quota_limit=excluded.quota_limit,history=excluded.history,usd_prices=excluded.usd_prices
    WHERE excluded.observed_at > cloudflare_workers_allowance_forecasts.observed_at AND (
      excluded.generation <> cloudflare_workers_allowance_forecasts.generation
      OR excluded.window_start <> cloudflare_workers_allowance_forecasts.window_start
      OR excluded.window_end <> cloudflare_workers_allowance_forecasts.window_end
      OR substr(excluded.observed_at,1,10) <> substr(cloudflare_workers_allowance_forecasts.observed_at,1,10)
      OR excluded.usage_through <> cloudflare_workers_allowance_forecasts.usage_through
      OR excluded.used <> cloudflare_workers_allowance_forecasts.used
      OR excluded.quota_limit <> cloudflare_workers_allowance_forecasts.quota_limit
      OR excluded.history <> cloudflare_workers_allowance_forecasts.history
      OR excluded.usd_prices <> cloudflare_workers_allowance_forecasts.usd_prices
    )
  `).bind(JSON.stringify(snapshots),lease.connectionId,lease.generation,lease.leaseToken)];
}

// Quota windows are normalized on write. Keep malformed legacy or substitute values out of the bounded result.
function validQuotaQuantity(column: 'q.used' | 'q.quota_limit') {
  return `length(${column}) BETWEEN 1 AND 228 AND ${column} GLOB '[0-9]*'
    AND ${column} NOT GLOB '*[^0-9.]*' AND ${column} NOT GLOB '0[0-9]*' AND ${column} NOT GLOB '*.*.*'
    AND (instr(${column},'.')=0 OR (q.unit='ms' AND substr(${column},-1) GLOB '[1-9]'))`;
}

export async function loadCloudflareWorkersAllowanceForecastEvidence(db: D1Database, options: QuotaObservationScope & {
  now: string; connectionId?: string; previewIds?: readonly string[]; limit: number;
}): Promise<CloudflareWorkersAllowanceForecastCandidate[]> {
  if (!Number.isSafeInteger(options.limit) || options.limit <= 0 || options.previewIds?.length===0) return [];
  const filters = [
    options.connectionId === undefined ? '' : 'AND c.id=?3',
    options.previewIds === undefined ? '' : 'AND c.id IN (SELECT value FROM json_each(?4))'
  ].join(' ');
  const args = [instant(options.now),cloudflareBillingSourceRef,options.connectionId ?? null,
    options.previewIds === undefined ? null : JSON.stringify(options.previewIds),options.limit];
  const selection = quotaObservationFilters(options,value=>`?${args.push(value)}`);
  // The quota may be refreshed several times on the same UTC day without changing the receipt.
  const matchingReceipt = `r.window_start=q.window_start AND r.window_end=q.window_end AND r.used=q.used
    AND r.quota_limit=q.quota_limit AND r.observed_at<=q.observed_at
    AND substr(r.observed_at,1,10)=substr(q.observed_at,1,10)`;
  const {results} = await db.prepare(`
    WITH meters(metric_key,unit) AS (VALUES ${meters.map(({metricId,unit})=>`('${metricId}','${unit}')`).join(',')})
    SELECT c.id AS connectionId,c.label AS connectionLabel,c.status AS connectionStatus,'cloudflare' AS providerId,
      q.scope_id AS scopeId,NULL AS scopeLabel,q.metric_key AS metricId,q.unit,?2 AS sourceRef,q.used,q.quota_limit AS "limit",
      q.observed_at AS observedAt,q.window_start AS windowStart,q.reset_at AS resetAt,
      CASE WHEN ${matchingReceipt} THEN r.history ELSE '[]' END AS history,
      CASE WHEN ${matchingReceipt} THEN r.usd_prices ELSE 0 END AS usdPrices
    FROM connections c INDEXED BY connections_cloudflare_report_scope CROSS JOIN meters m
    JOIN quota_windows q ON q.rowid=${latestQuota('c.id','m.metric_key','m.unit','AND q.observed_at<=?1')}
    LEFT JOIN cloudflare_workers_allowance_forecasts r ON r.connection_id=c.id AND r.metric_key=q.metric_key
    WHERE c.provider_id='cloudflare' AND c.status<>'paused' ${filters} ${selection.metrics} ${selection.dates}
      AND (r.connection_id IS NULL OR r.generation=c.generation)
      AND ${verifiedCurrentQuota} AND q.window_start<=?1 AND ?1<q.reset_at
      AND ${validQuotaQuantity('q.used')} AND ${validQuotaQuantity('q.quota_limit')}
    ORDER BY c.id,q.metric_key LIMIT ?5
  `).bind(...args).all<CloudflareWorkersAllowanceForecastCandidate>();
  return results;
}
