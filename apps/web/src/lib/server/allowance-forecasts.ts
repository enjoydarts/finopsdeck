import type { QuotaWindow } from '../../../../../packages/plugin-sdk/src/quota.ts';
import { utcCalendarMonth, type ProviderObservation } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal, divideDecimal, forecastRatio, parseDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { allowanceForecastMetricKeysSql, allowanceForecastRuleForMetric, allowanceForecastRules, allowanceInteger as integer,
  cloudflareWorkersAllowanceForecastRules,
  currentAllowanceWindow, hasNewerAllowanceWindow, tursoAllowanceQuotaSource } from './allowance-forecast-sources.ts';
import { scopedAllowanceSampleWrites } from './scoped-allowance-samples.ts';
import { loadCloudflareWorkersAllowanceForecastEvidence,
  type CloudflareWorkersAllowanceForecastCandidate } from './cloudflare-workers-allowance-forecast.ts';
import { quotaObservationFilters, type QuotaObservationScope } from './quota-windows.ts';

export { allowanceForecastProviders, allowanceForecastRuleForMetric, allowanceForecastRules,
  cloudflareWorkersAllowanceForecastRules, cloudflareWorkersAllowancePricingUrl, tursoAllowanceQuotaSource
} from './allowance-forecast-sources.ts';
const metrics = allowanceForecastRules.filter(rule=>rule.providerId === 'turso').map(rule=>rule.metricId);
const ruleParameters = JSON.stringify(allowanceForecastRules.map(({providerId,metricId,scope,unit,source,sourceRef})=>
  [providerId,metricId,scope,unit,source,sourceRef]));
const dayMilliseconds = 86_400_000;
const maxReadingAge = 2 * 60 * 60 * 1000;
const reportLimit = 100;
const historyLimit = 7;

interface Lease {
  connectionId: string;
  generation: number;
  leaseToken: string;
}

const tursoWindow = `${currentAllowanceWindow} AND q.scope='account' AND q.scope_id='account'
  AND q.unit=CASE q.metric_key WHEN 'turso.organization_bytes_synced' THEN 'bytes' ELSE 'rows' END
  AND q.source_ref='${tursoAllowanceQuotaSource}'`;

/** Collect one sample per UTC day and start a new series when comparable evidence changes. */
export function allowanceSampleWrites(db: D1Database, lease: Lease, quotas: readonly QuotaWindow[], points: readonly ProviderObservation[]) {
  const readings = points.filter(point => point.source === 'api' && point.quality === 'actual' && point.completeness === 'complete');
  const samples = quotas.flatMap(quota => {
    const rule = allowanceForecastRuleForMetric(quota.metricKey);
    if (rule?.providerId !== 'turso' || quota.connectionId !== lease.connectionId ||
        quota.scope !== 'account' || quota.scopeId !== 'account' || quota.sourceRef !== tursoAllowanceQuotaSource || quota.kind !== 'included' ||
        quota.unit !== rule.unit || quota.currency !== null || quota.quality !== 'actual' || quota.coverage !== 'complete' ||
        quota.limitKind !== 'finite' || !quota.limit || quota.limit === '0' || quota.used === null ||
        !integer.test(quota.limit) || !integer.test(quota.used) || quota.windowType !== 'calendar' ||
        quota.windowCadence !== 'month' || quota.timezone !== 'UTC') return [];
    const { periodStart, periodEnd } = utcCalendarMonth(quota.observedAt);
    if (quota.windowStart !== periodStart || quota.windowEnd !== periodEnd || quota.resetAt !== periodEnd) return [];
    const current = readings.filter(point => point.observedAt === quota.observedAt);
    // The quota normalizer uses "account" for storage. The provider observations retain the selected organization.
    const usage = current.filter(point => point.metricId === quota.metricKey && point.resourceId.startsWith('organization/') &&
      point.periodStart === periodStart && point.periodEnd === periodEnd && point.resetAt === periodEnd && point.value === quota.used);
    const organization = usage[0]?.resourceId;
    if (usage.length !== 1 || !usage[0]?.quotaAccountId || !organization) return [];
    const plan = current.filter(point => point.metricId === 'turso.subscription_active_plan' &&
      point.resourceId.startsWith(organization + '/plan/'));
    const overages = current.filter(point => point.metricId === 'turso.subscription_overages_enabled' &&
      point.resourceId === organization);
    if (plan.length !== 1 || overages.length !== 1) return [];
    const signature = JSON.stringify([usage[0].quotaAccountId, plan[0]!.resourceId, overages[0]!.value, quota.limit]);
    return [[quota.metricKey, quota.scopeId, signature, periodStart, periodEnd, quota.observedAt, quota.used, quota.limit]];
  });
  const writes = [...scopedAllowanceSampleWrites(db,lease,quotas),...incompleteAllowanceWrites(db,lease,readings,samples)];
  if (!samples.length) return writes;

  return [...writes,db.prepare(`
    WITH incoming AS (
      SELECT value ->> '$[0]' AS metric_id, value ->> '$[1]' AS scope_id, value ->> '$[2]' AS signature,
        value ->> '$[3]' AS window_start, value ->> '$[4]' AS reset_at, value ->> '$[5]' AS observed_at,
        value ->> '$[6]' AS used, value ->> '$[7]' AS quota_limit FROM json_each(?)
    )
    INSERT INTO allowance_forecast_samples (connection_id,metric_id,sample_day,observed_at,scope_id,plan_signature,
      generation,window_start,sequence_start,used)
    SELECT c.id,i.metric_id,substr(i.observed_at,1,10),i.observed_at,i.scope_id,i.signature,c.generation,i.window_start,
      CASE WHEN p.plan_signature = i.signature AND p.generation = c.generation AND p.window_start = i.window_start
        AND q.quota_limit = i.quota_limit AND
          (length(q.used) < length(i.used) OR (length(q.used) = length(i.used) AND q.used <= i.used))
        THEN p.sequence_start ELSE i.observed_at END, i.used
    FROM connections c CROSS JOIN incoming i
    LEFT JOIN allowance_forecast_samples p ON p.connection_id = c.id AND p.metric_id = i.metric_id AND p.sample_day = (
      SELECT max(s.sample_day) FROM allowance_forecast_samples s WHERE s.connection_id = c.id AND s.metric_id = i.metric_id
    )
    LEFT JOIN quota_windows q ON q.connection_id = c.id AND q.scope_id = i.scope_id AND q.metric_key = i.metric_id
      AND q.window_id = 'start:' || i.window_start AND q.window_start = i.window_start AND q.reset_at = i.reset_at AND ${tursoWindow}
    WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
      AND c.provider_id = 'turso' AND (p.observed_at IS NULL OR p.observed_at < i.observed_at)
      AND (q.observed_at IS NULL OR q.observed_at < i.observed_at)
    ON CONFLICT(connection_id,metric_id,sample_day) DO UPDATE SET
      observed_at = excluded.observed_at,scope_id = excluded.scope_id,plan_signature = excluded.plan_signature,
      generation = excluded.generation,window_start = excluded.window_start,sequence_start = excluded.sequence_start,used = excluded.used
    WHERE excluded.sequence_start <> allowance_forecast_samples.sequence_start
  `).bind(JSON.stringify(samples),lease.connectionId,lease.generation,lease.leaseToken)];
}

function incompleteAllowanceWrites(db: D1Database, lease: Lease, readings: readonly ProviderObservation[],
  complete: readonly (readonly string[])[]) {
  const signals: string[][] = [];
  const completed = (metric: string, receipt: string) => complete.some(sample => sample[0] === metric && sample[5] === receipt);
  for (const point of readings) {
    if (metrics.some(metric => metric === point.metricId) && point.quotaAccountId && integer.test(point.value) &&
        point.resourceId.startsWith('organization/') && point.periodStart && !completed(point.metricId,point.observedAt)) {
      const { periodStart, periodEnd } = utcCalendarMonth(point.observedAt);
      if (point.periodStart === periodStart && point.periodEnd === periodEnd && point.resetAt === periodEnd) {
        signals.push([point.metricId,'account',periodStart,point.observedAt,'usage',point.quotaAccountId,point.value]);
      }
    }
    if (point.metricId === 'turso.subscription_active_plan') {
      const scope = point.resourceId.slice(0,point.resourceId.lastIndexOf('/plan/'));
      const overage = readings.find(item => item.metricId === 'turso.subscription_overages_enabled' &&
        item.resourceId === scope && item.observedAt === point.observedAt);
      if (!overage) continue;
      for (const metric of metrics) {
        if (!completed(metric,point.observedAt)) {
          signals.push([metric,'account',utcCalendarMonth(point.observedAt).periodStart,point.observedAt,'plan',point.resourceId,overage.value]);
        }
      }
    }
  }
  if (!signals.length) return [];

  // A changed count without its matching plan can conceal a correction on a later receipt.
  // Retire the derived samples and retain the original quota and metric observations.
  return [db.prepare(`
    WITH evidence AS (
      SELECT value ->> '$[0]' AS metric_id,value ->> '$[1]' AS scope_id,value ->> '$[2]' AS window_start,
        value ->> '$[3]' AS observed_at,value ->> '$[4]' AS kind,value ->> '$[5]' AS identity,value ->> '$[6]' AS reading
      FROM json_each(?1)
    ), incompatible AS MATERIALIZED (
      SELECT e.metric_id
      FROM connections c CROSS JOIN evidence e
      JOIN quota_windows q ON q.connection_id = c.id AND q.scope_id = e.scope_id AND q.metric_key = e.metric_id
        AND q.window_id = 'start:' || e.window_start AND q.observed_at < e.observed_at AND ${tursoWindow}
      JOIN allowance_forecast_samples s ON s.connection_id = c.id AND s.metric_id = e.metric_id
        AND s.scope_id = e.scope_id AND s.generation = c.generation AND s.sample_day = substr(q.observed_at,1,10)
      WHERE c.id = ?2 AND c.generation = ?3 AND c.lease_token = ?4 AND c.status <> 'paused' AND c.provider_id = 'turso'
        AND ((e.kind = 'usage' AND (json_extract(s.plan_signature,'$[0]') <> e.identity OR q.used <> e.reading))
          OR (e.kind = 'plan' AND (json_extract(s.plan_signature,'$[1]') <> e.identity
            OR json_extract(s.plan_signature,'$[2]') <> e.reading)))
    )
    DELETE FROM allowance_forecast_samples WHERE connection_id = ?2 AND metric_id IN (SELECT metric_id FROM incompatible)
  `).bind(JSON.stringify(signals),lease.connectionId,lease.generation,lease.leaseToken)];
}

interface CurrentAllowance {
  connectionId: string;
  connectionLabel: string;
  providerId: typeof allowanceForecastRules[number]['providerId'];
  scopeId: string;
  scopeLabel: string | null;
  metricId: typeof allowanceForecastRules[number]['metricId'];
  unit: typeof allowanceForecastRules[number]['unit'];
  sourceRef: string;
  used: string;
  limit: string;
  observedAt: string;
  windowStart: string;
  resetAt: string;
  connectionStatus: string;
  sequenceStart: string | null;
  history: string;
}

export const allowanceForecastReasons = [
  'projected', 'at_limit', 'below_limit', 'no_usage', 'stale', 'insufficient_history'
] as const;
type AllowanceForecastReason = typeof allowanceForecastReasons[number];

type CalendarAllowance = Omit<CurrentAllowance, 'history' | 'sequenceStart' | 'connectionStatus'>;
type CloudflareForecastRule = typeof cloudflareWorkersAllowanceForecastRules[number];
type CloudflareAllowance = Omit<CalendarAllowance,'providerId' | 'metricId' | 'unit'> &
  Pick<CloudflareForecastRule,'providerId' | 'metricId' | 'unit'> & {usageThrough?:string};
type Allowance = CalendarAllowance | CloudflareAllowance;
type CumulativeSample = readonly [at:string, used:string];

export type AllowanceForecastRow = Allowance & {
  method: 'daily_cumulative_usage_rate';
  reason: AllowanceForecastReason;
  observedDays: number;
  sampleStart: string | null;
  dailyUsage: string | null;
  projectedLimitAt: string | null;
  scenarioRange: { earliestAt: string | null; latestAt: string | null } | null;
  backtest: { scoredDays: number; meanAbsoluteError: string } | null;
  projectedOverageCost: {
    amount:string; currency:'USD'; unitPrice:string; priceSource:CloudflareForecastRule['priceSource'];
  } | null;
};

function sampleHistory(table:'allowance_forecast_samples'|'scoped_allowance_forecast_samples',sample:'t'|'s') {
  return `(SELECT json_group_array(json_array(observed_at,used)) FROM (
    SELECT h.observed_at,h.used FROM ${table} h
    WHERE h.connection_id=q.connectionId AND h.metric_id=q.metricId AND h.scope_id=q.scopeId
      AND h.sequence_start=${sample}.sequence_start AND h.generation=q.generation
      AND h.sample_day>=substr(q.windowStart,1,10) AND h.sample_day<${sample}.sample_day
    ORDER BY h.sample_day DESC LIMIT ${historyLimit}
  ))`;
}

export async function loadAllowanceForecasts(db: D1Database, options: QuotaObservationScope & {
  now?: Date; connectionId?: string;
  preview?: { connectionIds: readonly string[]; cloudflareConnectionIds?: readonly string[]; limit: number };
} = {}) {
  const now = (options.now ?? new Date()).toISOString();
  const { periodStart, periodEnd } = utcCalendarMonth(now);
  const connectionFilter = options.connectionId === undefined ? '' : 'AND c.id=?5';
  const previewFilter = options.preview ? "AND c.status <> 'paused' AND c.id IN (SELECT value FROM json_each(?6))" : '';
  const limit = options.preview?.limit ?? reportLimit;
  const args = [ruleParameters,periodStart,periodEnd,now,options.connectionId ?? null,
    options.preview ? JSON.stringify(options.preview.connectionIds) : null,limit + 1];
  const selection = quotaObservationFilters(options, value => `?${args.push(value)}`);
  const calendar = options.preview?.connectionIds.length === 0 ? {results:[]} : db.prepare(`
    WITH rules AS MATERIALIZED (
      SELECT value ->> '$[0]' AS providerId,value ->> '$[1]' AS metricId,value ->> '$[2]' AS scope,
        value ->> '$[3]' AS unit,value ->> '$[4]' AS source,value ->> '$[5]' AS sourceRef FROM json_each(?1)
    ), candidates AS MATERIALIZED (
      SELECT c.id AS connectionId,c.label AS connectionLabel,c.status AS connectionStatus,c.provider_id AS providerId,
        q.scope,q.scope_id AS scopeId,q.unit,rule.sourceRef,
        q.metric_key AS metricId,q.used,q.quota_limit AS "limit",q.observed_at AS observedAt,q.window_start AS windowStart,
        q.reset_at AS resetAt,c.generation
      FROM connections c JOIN rules rule ON rule.providerId=c.provider_id CROSS JOIN quota_windows q
      WHERE q.connection_id=c.id AND q.metric_key=rule.metricId AND q.scope=rule.scope AND q.unit=rule.unit
        AND q.metric_key IN (${allowanceForecastMetricKeysSql}) AND q.source_ref=rule.source AND ${currentAllowanceWindow}
        AND (q.scope='account' AND q.scope_id='account' OR q.scope='resource' AND substr(q.scope_id,1,12)='reach-order/'
          AND length(substr(q.scope_id,13)) BETWEEN 1 AND 19 AND substr(q.scope_id,13) GLOB '[1-9]*'
          AND substr(q.scope_id,13) NOT GLOB '*[^0-9]*')
        AND q.window_id='start:' || ?2 AND q.window_start=?2 AND q.reset_at=?3 AND q.window_end=q.reset_at
        AND q.observed_at>=q.window_start AND q.observed_at<=?4 AND q.observed_at<q.reset_at
        AND (c.provider_id='turso' OR NOT ${hasNewerAllowanceWindow('?4')})
        ${connectionFilter} ${previewFilter} ${selection.metrics} ${selection.dates}
      ORDER BY c.id,q.metric_key,q.scope_id LIMIT ?7
    )
    SELECT q.connectionId,q.connectionLabel,q.connectionStatus,q.providerId,q.scopeId,resource.name AS scopeLabel,
      q.metricId,q.unit,q.sourceRef,q.used,q."limit",q.observedAt,q.windowStart,q.resetAt,
      COALESCE(t.sequence_start,s.sequence_start) AS sequenceStart,
      CASE WHEN q.providerId='turso' THEN ${sampleHistory('allowance_forecast_samples','t')}
        ELSE ${sampleHistory('scoped_allowance_forecast_samples','s')} END AS history
    FROM candidates q
    LEFT JOIN collection_resources resource ON q.scope='resource' AND resource.connection_id=q.connectionId AND resource.resource_id=q.scopeId
    LEFT JOIN allowance_forecast_samples t ON q.providerId='turso' AND t.connection_id=q.connectionId AND t.metric_id=q.metricId
      AND t.sample_day=substr(q.observedAt,1,10) AND t.scope_id=q.scopeId AND t.generation=q.generation
      AND t.window_start=q.windowStart AND t.observed_at<=q.observedAt
      AND (t.plan_signature ->> '$[3]')=q."limit"
      AND (length(t.used)<length(q.used) OR length(t.used)=length(q.used) AND t.used<=q.used)
    LEFT JOIN scoped_allowance_forecast_samples s ON q.providerId<>'turso' AND s.connection_id=q.connectionId AND s.metric_id=q.metricId
      AND s.scope_id=q.scopeId AND s.sample_day=substr(q.observedAt,1,10) AND s.generation=q.generation
      AND s.window_start=q.windowStart AND s.observed_at<=q.observedAt
      AND (s.plan_signature ->> '$[1]')=q."limit"
      AND (length(s.used)<length(q.used) OR length(s.used)=length(q.used) AND s.used<=q.used)
    ORDER BY q.connectionId,q.metricId,q.scopeId
  `).bind(...args).all<CurrentAllowance>();
  const workers = loadCloudflareWorkersAllowanceForecastEvidence(db,{
    sectionMetrics:options.sectionMetrics, observedFrom:options.observedFrom, observedTo:options.observedTo,
    now, connectionId:options.connectionId, previewIds:options.preview?.cloudflareConnectionIds ?? options.preview?.connectionIds,
    limit:limit + 1
  });
  const [{results:calendarRows}, workersRows] = await Promise.all([calendar,workers]);
  const compare = (left:string,right:string) => left < right ? -1 : left > right ? 1 : 0;
  const ordered = [...calendarRows,...workersRows].sort((left,right) =>
    compare(left.connectionId,right.connectionId) || compare(left.metricId,right.metricId) || compare(left.scopeId,right.scopeId));
  const truncated = ordered.length > limit;
  const asOf = Date.parse(now);
  const rows = truncated && !options.preview ? [] : ordered.slice(0,limit).map(row => row.providerId === 'cloudflare'
    ? projectCloudflareWorkersAllowance(row,asOf) : projectCalendarAllowance(row,asOf));
  return {rows,truncated};
}

interface Change {
  used: bigint;
  elapsed: bigint;
}

function compareRates(a: Change, b: Change) {
  const delta = a.used * b.elapsed - b.used * a.elapsed;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}

function projectCalendarAllowance({history, sequenceStart, connectionStatus, ...row}:CurrentAllowance, now:number) {
  return projectAllowance(row, now, connectionStatus, row.observedAt,
    sequenceStart ? JSON.parse(history) as CumulativeSample[] : null);
}

export function projectCloudflareWorkersAllowance(
  {history,usdPrices,connectionStatus,...row}:CloudflareWorkersAllowanceForecastCandidate, now:number
) {
  const [head,...prior] = JSON.parse(history) as CumulativeSample[];
  const receiptDay = Date.parse(row.observedAt.slice(0,10));
  const endOfUsage = Date.parse(head?.[0] ?? '');
  const usageThrough = head && head[1] === row.used &&
    (endOfUsage === receiptDay || endOfUsage === receiptDay - dayMilliseconds) &&
    head[0] === new Date(endOfUsage).toISOString() && row.windowStart <= head[0] && head[0] < row.resetAt
    ? head[0] : undefined;
  const verifiedPrice = usdPrices === 1
    ? cloudflareWorkersAllowanceForecastRules.find(rule=>rule.metricId === row.metricId && rule.unit === row.unit)
    : undefined;
  return projectAllowance({...row,...(usageThrough && {usageThrough})}, now, connectionStatus,
    usageThrough ?? row.observedAt, usageThrough ? prior : null, verifiedPrice);
}

function forecastQuantity(value: string, allowFraction: boolean) {
  return allowFraction ? value.length <= 228 && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value) : integer.test(value);
}

function fractionDigits(value: string) {
  return value.split('.')[1]?.length ?? 0;
}

function scaleQuantity(value: string, digits: number) {
  const [whole,fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(digits,'0'));
}

function decimalQuantity(coefficient: bigint, precision: number) {
  const digits = String(coefficient).padStart(precision+1,'0');
  return precision === 0 ? digits : digits.slice(0,-precision) + '.' + digits.slice(-precision);
}

function workersRatio(coefficient: bigint, precision: number, denominator: number) {
  // Preserve terminating fractions, including small CPU readings and sub-cent estimates.
  return forecastRatio(decimalQuantity(coefficient,precision),1,denominator,12);
}

function projectAllowance(row:Allowance, now:number, connectionStatus:string, through:string,
  history:readonly CumulativeSample[] | null, price?:Pick<CloudflareForecastRule,'priceSource'|'usdPerMillion'>):AllowanceForecastRow {
  const projection: AllowanceForecastRow = {
    ...row, method: 'daily_cumulative_usage_rate',
    reason: 'insufficient_history', observedDays: 0, sampleStart: null, dailyUsage: null,
    projectedLimitAt: null, scenarioRange: null, backtest: null, projectedOverageCost: null
  };
  const reset = Date.parse(row.resetAt);
  if (connectionStatus === 'paused' || now - Date.parse(row.observedAt) >= maxReadingAge || now >= reset) {
    return { ...projection, reason: 'stale' };
  }
  const workers = row.providerId === 'cloudflare';
  const allowFraction = workers && row.unit === 'ms';
  if (!forecastQuantity(row.used,allowFraction) || !forecastQuantity(row.limit,allowFraction)) return projection;
  if (!history && !workers) return projection;

  const candidates = history?.slice(0,historyLimit) ?? [];
  const precision = Math.max(fractionDigits(row.used),fractionDigits(row.limit),
    ...candidates.map(([,amount])=>forecastQuantity(amount,allowFraction) ? fractionDigits(amount) : 0));
  const divisor = 10n ** BigInt(precision);
  const startingUsage = scaleQuantity(row.used,precision);
  const limit = scaleQuantity(row.limit,precision);
  const remaining = limit - startingUsage;
  if (!history) return remaining <= 0n ? {...projection,reason:'at_limit'} : projection;
  let currentAt = through;
  let currentUsed = startingUsage;
  const changes: Change[] = [];
  for (const [earlierAt, earlierUsed] of candidates) {
    const dayDistance = Date.parse(currentAt.slice(0,10)) - Date.parse(earlierAt.slice(0,10));
    if (dayDistance !== dayMilliseconds || !forecastQuantity(earlierUsed,allowFraction) ||
        (workers && (earlierAt < row.windowStart || !earlierAt.endsWith('T00:00:00.000Z')))) break;
    const earlierQuantity = scaleQuantity(earlierUsed,precision);
    const consumed = currentUsed - earlierQuantity;
    if (consumed < 0n) break;
    changes.push({ used: consumed, elapsed: BigInt(Date.parse(currentAt) - Date.parse(earlierAt)) });
    currentUsed = earlierQuantity;
    currentAt = earlierAt;
  }
  projection.observedDays = changes.length;
  projection.sampleStart = currentAt;
  if (remaining <= 0n) {
    projection.reason = 'at_limit';
    if (!workers) return projection;
  }
  if (changes.length < 3) return projection;

  let used = 0n;
  let elapsed = 0n;
  let errors = '0';
  let scoredDays = 0;
  for (const [index, change] of changes.toReversed().entries()) {
    if (index >= 2) {
      const residual = change.used * elapsed - used * change.elapsed;
      const absolute = residual < 0n ? -residual : residual;
      const dailyError = workers ? workersRatio(absolute / BigInt(dayMilliseconds),precision,index)
        : divideDecimal(String(absolute * BigInt(dayMilliseconds)),String(elapsed * change.elapsed * divisor));
      errors = addDecimal(errors,dailyError);
      scoredDays++;
    }
    used += change.used;
    elapsed += change.elapsed;
  }
  const start = Date.parse(through);
  const horizon = BigInt(reset - start);
  const limitAt = (change: Change) => {
    if (remaining <= 0n || change.used === 0n) return null;
    const duration = (remaining * change.elapsed + change.used - 1n) / change.used;
    return duration < horizon ? new Date(start + Number(duration)).toISOString() : null;
  };
  const sorted = changes.toSorted(compareRates);
  projection.dailyUsage = workers ? workersRatio(used,precision,changes.length)
    : divideDecimal(String(used * BigInt(dayMilliseconds)),String(elapsed * divisor));
  projection.backtest = {
    scoredDays, meanAbsoluteError: workers ? forecastRatio(errors,1,scoredDays,12) : divideDecimal(errors,String(scoredDays))
  };
  projection.projectedLimitAt = limitAt({ used, elapsed });
  projection.scenarioRange = { earliestAt: limitAt(sorted.at(-1)!), latestAt: limitAt(sorted[0]!) };
  if (remaining > 0n) {
    projection.reason = used === 0n ? 'no_usage' : projection.projectedLimitAt ? 'projected' : 'below_limit';
  }
  if (price) {
    const excess = used * horizon - remaining * elapsed;
    const {coefficient,scale}=parseDecimal(price.usdPerMillion);
    const unitPriceScale=scale+6;
    projection.projectedOverageCost = {
      amount: excess > 0n ? workersRatio(excess * coefficient,precision+unitPriceScale,Number(elapsed)) : '0',
      currency: 'USD',
      unitPrice:divideDecimal(price.usdPerMillion,'1000000'),
      priceSource:price.priceSource
    };
  }
  return projection;
}
