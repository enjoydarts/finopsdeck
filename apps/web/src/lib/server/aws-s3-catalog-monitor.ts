import { ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { readAwsS3CatalogQuote, type AwsS3CatalogQuote } from './aws-s3-catalog-prices.ts';

const refreshInterval = 5 * 60_000;
const monitorInterval = 24 * 60 * 60_000;
const clock = () => new Date();

type CatalogRow = {
  quote: string | null;
  observedAt: string | null;
  priorQuote: string | null;
  priorObservedAt: string | null;
  checkedAt: string | null;
  monitorDue: number | null;
  error: 0 | 1;
};

type ClaimedQuote = { quote: string | null; etag: string | null; monitorGeneration: number };
type Band = AwsS3CatalogQuote['bands'][number];
type Change = { before: Band | null; after: Band | null };

function snapshot(quote: string | null, observedAt: string | null) {
  return quote !== null && observedAt !== null ? { quote: JSON.parse(quote) as AwsS3CatalogQuote, observedAt } : null;
}

function bandKey(band: Band) {
  return JSON.stringify([band.measure, band.sku, band.unit, band.currency, band.begin, band.end]);
}

function changesBetween(before: AwsS3CatalogQuote, current: AwsS3CatalogQuote): Change[] {
  const previous = new Map(before.bands.map(band => [bandKey(band), band]));
  const changes: Change[] = [];
  for (const band of current.bands) {
    const key = bandKey(band);
    const older = previous.get(key) ?? null;
    if (older?.price !== band.price) changes.push({ before: older, after: band });
    previous.delete(key);
  }
  for (const band of previous.values()) changes.push({ before: band, after: null });
  return changes;
}

export async function loadAwsS3CatalogPrices(db: D1Database) {
  const row = await db.prepare(`SELECT quote, observed_at AS observedAt, prior_quote AS priorQuote,
    prior_observed_at AS priorObservedAt, checked_at AS checkedAt,
    CASE WHEN monitor_enabled THEN next_monitor_at END AS monitorDue,
    refresh_error AS error FROM aws_s3_catalog_prices WHERE id = 1`).first<CatalogRow>();
  const current = snapshot(row?.quote ?? null, row?.observedAt ?? null);
  const before = snapshot(row?.priorQuote ?? null, row?.priorObservedAt ?? null);
  return {
    current, before, changes: current && before ? changesBetween(before.quote, current.quote) : [],
    checkedAt: row?.checkedAt ?? null, monitorDue: row?.monitorDue ?? null, error: row?.error === 1
  };
}

export async function setAwsS3CatalogMonitor(db: D1Database, enabled: boolean, now: number) {
  const result = await db.prepare(`UPDATE aws_s3_catalog_prices SET
    monitor_generation = monitor_generation + CASE WHEN monitor_enabled <> ?1 THEN 1 ELSE 0 END,
    next_monitor_at = CASE WHEN ?1 THEN MAX(next_monitor_at, ?2) ELSE next_monitor_at END,
    monitor_enabled = ?1
    WHERE id = 1 AND quote IS NOT NULL`).bind(enabled ? 1 : 0, now).run();
  return result.meta.changes === 1;
}

type RefreshStatus = 'saved' | 'unchanged' | 'unavailable' | 'limited';

export function refreshAwsS3CatalogPrices(db: D1Database, fetcher: typeof fetch = fetch, now = clock) {
  return refresh(db, false, fetcher, now);
}

export async function runAwsS3CatalogMonitor(db: D1Database, fetcher: typeof fetch = fetch, now = clock) {
  return await refresh(db, true, fetcher, now) !== 'limited';
}

async function refresh(db: D1Database, scheduled: boolean, fetcher: typeof fetch, now: () => Date): Promise<RefreshStatus> {
  const started = now().getTime();
  const lease = crypto.randomUUID();
  const claimed = await db.prepare(`UPDATE aws_s3_catalog_prices SET next_refresh_at = ?1, lease = ?2,
    next_monitor_at = CASE WHEN ?4 THEN ?5 ELSE next_monitor_at END
    WHERE id = 1 AND next_refresh_at <= ?3 AND (?4 = 0 OR (monitor_enabled = 1 AND next_monitor_at <= ?3))
    RETURNING quote, etag, monitor_generation AS monitorGeneration`)
    .bind(started + refreshInterval, lease, started, scheduled ? 1 : 0, started + monitorInterval).first<ClaimedQuote>();
  if (!claimed) return 'limited';
  const generation = scheduled ? claimed.monitorGeneration : null;
  let observed: Awaited<ReturnType<typeof readAwsS3CatalogQuote>>;
  let previous: AwsS3CatalogQuote | null;
  try {
    observed = await readAwsS3CatalogQuote(claimed.etag, fetcher);
    previous = claimed.quote === null ? null : JSON.parse(claimed.quote) as AwsS3CatalogQuote;
    if (observed.state === 'quoted') {
      const { quote } = observed;
      const conflict = previous && (quote.version < previous.version || quote.publishedAt < previous.publishedAt ||
        (quote.version === previous.version && JSON.stringify(quote) !== claimed.quote));
      if (conflict || quote.publishedAt > now().toISOString()) throw new ProviderError('invalid_response');
    }
  } catch (cause) {
    const retry = cause instanceof ProviderError ? cause.retryAt ?? 0 : 0;
    await db.prepare(`UPDATE aws_s3_catalog_prices SET lease = NULL, refresh_error = 1,
      next_refresh_at = MAX(next_refresh_at, ?1)
      WHERE id = 1 AND lease = ?2 AND (?3 IS NULL OR monitor_generation = ?3)`)
      .bind(retry, lease, generation).run();
    return 'unavailable';
  }

  const verifiedAt = now().toISOString();
  const quote = observed.state === 'quoted' ? observed.quote : null;
  const changed = Boolean(quote && previous && changesBetween(previous, quote).length);
  const save = await db.prepare(`UPDATE aws_s3_catalog_prices SET lease = NULL, refresh_error = 0,
    prior_quote = CASE WHEN ?1 THEN quote ELSE prior_quote END,
    prior_observed_at = CASE WHEN ?1 THEN observed_at ELSE prior_observed_at END,
    quote = COALESCE(?2, quote), observed_at = CASE WHEN ?2 IS NOT NULL THEN ?3 ELSE observed_at END,
    checked_at = ?3, etag = ?4,
    next_monitor_at = CASE WHEN monitor_enabled THEN MAX(next_monitor_at, ?5) ELSE next_monitor_at END
    WHERE id = 1 AND lease = ?6 AND (?7 IS NULL OR monitor_generation = ?7)`)
    .bind(changed ? 1 : 0, quote ? JSON.stringify(quote) : null, verifiedAt, observed.etag,
      started + monitorInterval, lease, generation).run();
  if (!save.meta.changes) return 'unavailable';
  return quote ? 'saved' : 'unchanged';
}
