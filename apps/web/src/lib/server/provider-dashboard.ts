import type { DashboardSectionDefinition } from '../../../../../packages/plugin-sdk/src/dashboard.ts';

export interface DashboardInterval {
  from: string;
  to: string;
  fromDate: string;
  toDate: string;
}

interface Query {
  connectionId: string;
  resourceId?: string;
  sections: readonly DashboardSectionDefinition[];
  section?: string;
  interval: DashboardInterval;
  page: number;
}

interface Series {
  metricId: string;
  resourceId: string;
  resourceName: string | null;
  kind: string;
  unit: string;
  currency: string;
  quality: string;
  coverage: string;
  source: string;
  section: string;
}

interface Sample {
  at: string;
  calendarDate: boolean;
  value: string;
  observedAt: string;
  completeness: string;
  resetAt: string | null;
}

const cardsPerPage = 12;
const sampleLimit = 120;
const dimensions = ['metric_id','resource_id','kind','unit','currency','quality','coverage','source'] as const;

// Revisable reports keep their reporting period even when imported later. Active
// counters, gauges and allowances are snapshots, including mid-cycle corrections.
const timestamp = `CASE
  WHEN m.reported_date IS NOT NULL THEN m.reported_date || 'T00:00:00.000Z'
  WHEN m.period_start < m.period_end AND m.period_end <= m.observed_at THEN m.period_start
  ELSE COALESCE(m.provider_updated_at,m.observed_at) END`;
const inWindow = `((m.reported_date IS NOT NULL AND m.reported_date >= ? AND m.reported_date <= ?)
  OR (m.reported_date IS NULL AND ${timestamp} >= ? AND ${timestamp} < ?))`;
const hasReading = "m.quality <> 'unavailable' AND trim(m.value) <> ''";

export async function loadDashboardSeries(db: D1Database, options: Query) {
  const { connectionId, resourceId, sections, section, interval, page } = options;
  const layout = sections.flatMap(group => group.metrics.map(metric => ({...metric,section:group.id})));
  const matching = resourceId === undefined ? 'm.connection_id = ?' : "m.connection_id = ? AND m.resource_id = ? AND m.coverage = 'resource'";
  const scope = resourceId === undefined ? [connectionId] : [connectionId,resourceId];
  const dates = [interval.fromDate,interval.toDate,interval.from,interval.to];
  const fields = dimensions.map(key => 'm.' + key).join(', ');
  const results = await db.prepare(`
    WITH definitions AS (
      SELECT value ->> '$.id' AS metric, value ->> '$.section' AS section, CAST(key AS INTEGER) AS priority
      FROM json_each(?)
    ), measured AS (
      SELECT ${fields} FROM metric_current m WHERE ${matching} AND ${inWindow} AND ${hasReading}
      UNION
      SELECT ${fields} FROM observations m WHERE ${matching} AND ${inWindow} AND ${hasReading}
    )
    SELECT s.metric_id AS metricId,s.resource_id AS resourceId,r.name AS resourceName,s.kind,s.unit,s.currency,
      s.quality,s.coverage,s.source,COALESCE(d.section,'other') AS section
    FROM measured s LEFT JOIN definitions d ON d.metric = s.metric_id
    LEFT JOIN collection_resources r ON r.connection_id = ? AND r.resource_id = s.resource_id
    WHERE (? IS NULL OR COALESCE(d.section,'other') = ?)
    ORDER BY COALESCE(d.priority,2147483647), ${dimensions.map(key => 's.' + key).join(', ')} LIMIT ? OFFSET ?
  `).bind(JSON.stringify(layout),...scope,...dates,...scope,...dates,connectionId,section ?? null,section ?? null,
    cardsPerPage + 1,(page - 1) * cardsPerPage).all<Series>();
  const selected = results.results.slice(0,cardsPerPage);
  const hasNext = results.results.length > cardsPerPage;
  if (!selected.length) return {series:[],hasNext};

  const definition = new Map(layout.map(metric => [metric.id,metric]));
  const slice = dbPrepareSamples(db);
  const rows = await db.batch<Sample>(selected.map(series => {
    const args = sampleArguments(connectionId,series,dates);
    return slice.bind(...args,...args,sampleLimit + 1);
  }));
  return {hasNext,series:selected.map((series,index) => {
    const points = rows[index]!.results;
    const chart = definition.get(series.metricId);
    return {...series,id:JSON.stringify([series.metricId,series.resourceId,series.kind,series.unit,series.currency,series.quality,series.coverage,series.source]),
      currency:series.currency || null,mode:chart?.chart ?? 'point' as const,grain:chart?.grain ?? 'unknown' as const,
      capped:points.length > sampleLimit,
      samples:points.slice(0,sampleLimit).reverse().map(point => ({...point,calendarDate:Boolean(point.calendarDate)}))};
  })};
}

function sampleArguments(connectionId: string, series: Series, dates: string[]) {
  return [connectionId,series.metricId,series.resourceId,series.kind,series.unit,series.currency,series.quality,series.coverage,series.source,...dates];
}

function dbPrepareSamples(db: D1Database) {
  const match = `m.connection_id = ? AND ${dimensions.map(key => `m.${key} = ?`).join(' AND ')} AND ${inWindow} AND ${hasReading}`;
  const fields = `${timestamp} AS at,m.reported_date IS NOT NULL AS calendarDate,m.value,m.observed_at AS observedAt,
    COALESCE(m.provider_updated_at,m.observed_at) AS providerRevision,m.completeness,m.reset_at AS resetAt`;
  return db.prepare(`
    WITH candidates AS (
      SELECT ${fields} FROM observations m WHERE ${match}
      UNION ALL
      SELECT ${fields} FROM metric_current m WHERE ${match}
    ), ranked AS (
      SELECT *,ROW_NUMBER() OVER (PARTITION BY at ORDER BY providerRevision DESC,observedAt DESC) AS revision FROM candidates
    )
    SELECT at,calendarDate,value,observedAt,completeness,resetAt FROM ranked WHERE revision = 1
    ORDER BY at DESC LIMIT ?
  `);
}
