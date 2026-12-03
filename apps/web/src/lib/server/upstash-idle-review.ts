import { isUpstashIndexResource } from '../../../../../packages/providers/src/upstash-index-resources.ts';

const day = 86_400_000;
const reviewDays = 7;
const resourceLimit = 32;
const positive = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const vectorCost = 'upstash.vector_resource_monthly_reported_cost';
const searchCost = 'upstash.search_resource_monthly_reported_cost';

type ResourceCost = {
  resourceId:string;
  name:string;
  metricId:typeof vectorCost|typeof searchCost;
  amount:string;
  observedAt:string;
};

export async function loadUpstashIdleReview(db:D1Database,connectionId:string,now=new Date()) {
  const asOf = now.toISOString();
  const today = asOf.slice(0,10)+'T00:00:00.000Z';
  const first = new Date(Date.parse(today)-reviewDays*day).toISOString();
  const previous = new Date(Date.parse(today)-day).toISOString();
  const scope = {from:first.slice(0,10),to:previous.slice(0,10)};
  const freshness = new Date(now.getTime()-day).toISOString();
  const {results} = await db.prepare(`
    SELECT m.resource_id AS resourceId,r.name,m.metric_id AS metricId,m.value AS amount,m.observed_at AS observedAt
    FROM connections c JOIN metric_current m ON m.connection_id=c.id
    JOIN collection_resources r ON r.connection_id=c.id AND r.resource_id=m.resource_id
    WHERE c.id=? AND c.provider_id='upstash' AND c.status<>'paused'
      AND m.metric_id IN ('${vectorCost}','${searchCost}')
      AND m.kind='cost' AND m.unit='money' AND m.currency='USD' AND m.source='api'
      AND m.quality='actual' AND m.coverage='resource' AND m.completeness='complete'
      AND m.period_start IS NULL AND m.period_end IS NULL AND m.observed_at BETWEEN ? AND ?
      AND m.value <> '0'
    ORDER BY m.resource_id LIMIT ?
  `).bind(connectionId,freshness,asOf,resourceLimit+1).all<ResourceCost>();
  if (results.length>resourceLimit) return {...scope,state:'too_many' as const,candidates:[]};
  const resources = results.flatMap(({metricId,...resource}) => {
    const service = metricId===vectorCost ? 'vector' as const : 'search' as const;
    const prefix = service==='vector' ? 'vector/index/' : 'search/database/';
    return isUpstashIndexResource(resource.resourceId) && resource.resourceId.startsWith(prefix)
      && positive.test(resource.amount) && /[1-9]/.test(resource.amount)
      ? [{...resource,service,metricId}] : [];
  });
  if (!resources.length) return {...scope,state:'ready' as const,candidates:[]};

  // A cost-only snapshot is evidence of a newer resource report. Its missing activity must
  // withhold that day instead of reviving three explicit zeros from an older snapshot.
  const evidence = resources.map(({resourceId,metricId,observedAt,service})=>[resourceId,metricId,observedAt,[
    'upstash.'+service+'_resource_daily_queries','upstash.'+service+'_resource_daily_updates','upstash.'+service+'_resource_daily_reranks'
  ]]);
  const {results:passed} = await db.prepare(`
    WITH eligible AS (
      SELECT value ->> 0 AS resource,value ->> 1 AS cost,value ->> 2 AS seen,value -> 3 AS metrics
      FROM json_each(?1)
    ), timeline AS MATERIALIZED (
      SELECT e.resource,o.metric_id AS metric,o.value,o.observed_at AS received,o.period_start AS starts
      FROM eligible e CROSS JOIN json_each(e.metrics) k
      CROSS JOIN observations o INDEXED BY observations_snapshot_period
      WHERE o.connection_id=?2 AND o.resource_id=e.resource AND o.metric_id=k.value AND o.currency=''
        AND o.observed_at BETWEEN ?3 AND ?4 AND o.period_start >= ?3 AND o.period_start < ?5
        AND o.period_start=date(o.period_start) || 'T00:00:00.000Z'
        AND o.period_end=strftime('%Y-%m-%dT%H:%M:%fZ',o.period_start,'+1 day') AND o.period_end<=o.observed_at
        AND o.kind='period_total' AND o.unit='requests' AND o.source='api' AND o.quality='actual'
        AND o.coverage='resource' AND o.completeness='complete'
    ), receipts AS (
      SELECT resource,received,starts FROM timeline
      UNION ALL
      SELECT e.resource,o.observed_at,date(o.observed_at,'-1 day') || 'T00:00:00.000Z'
      FROM eligible e CROSS JOIN observations o INDEXED BY observations_snapshot_period
      WHERE o.connection_id=?2 AND o.resource_id=e.resource AND o.metric_id=e.cost AND o.currency='USD'
        AND o.observed_at BETWEEN ?3 AND ?4 AND o.source='api' AND o.quality='actual' AND o.coverage='resource'
        AND o.kind='cost' AND o.unit='money' AND o.period_start IS NULL AND o.period_end IS NULL
      UNION ALL
      SELECT resource,seen,date(seen,'-1 day') || 'T00:00:00.000Z' FROM eligible
    ), latest AS (
      SELECT resource,starts,MAX(received) AS received FROM receipts
      WHERE starts >= ?3 AND starts < ?5 GROUP BY resource,starts
    ), zero_days AS (
      SELECT l.resource,l.starts FROM latest l JOIN timeline t USING(resource,starts,received)
      GROUP BY l.resource,l.starts HAVING COUNT(*)=3 AND COUNT(DISTINCT t.metric)=3
        AND SUM(CASE WHEN t.value='0' THEN 1 ELSE 0 END)=3
    )
    SELECT resource FROM zero_days GROUP BY resource HAVING COUNT(*)=?6
  `).bind(JSON.stringify(evidence),connectionId,first,asOf,today,reviewDays).all<{resource:string}>();
  const ready = new Set(passed.map(row=>row.resource));
  return {...scope,state:'ready' as const,candidates:resources.filter(row=>ready.has(row.resourceId))
    .map(({resourceId,name,service,amount,observedAt})=>({resourceId,name,service,amount,observedAt}))};
}
