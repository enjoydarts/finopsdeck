import { findProvider } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { loadMonthlyCosts } from '$lib/server/cost-records';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals}) => {
  const {DB} = locals.env;
  const [connections,monthly,readings,samples] = await Promise.all([
    providerConnections(DB),loadMonthlyCosts(DB),DB.prepare(`
      SELECT c.provider_id AS providerId, COUNT(*) AS count, MAX(m.observed_at) AS latest
      FROM metric_current m JOIN connections c ON c.id = m.connection_id
      WHERE m.source = 'api' OR c.provider_id = 'fixture'
      GROUP BY c.provider_id`).all<{providerId:string;count:number;latest:string}>(),
    DB.prepare(`WITH ranked AS (
      SELECT c.provider_id AS providerId, m.metric_id AS metricId, m.currency,m.value,
        m.period_start AS periodStart,m.period_end AS periodEnd,
        ROW_NUMBER() OVER (PARTITION BY c.provider_id ORDER BY m.observed_at DESC,m.metric_id,m.connection_id,m.resource_id) AS rank
      FROM metric_current m JOIN connections c ON c.id = m.connection_id
      WHERE m.source = 'api' AND m.quality = 'actual' AND m.kind = 'cost' AND m.unit = 'money' AND length(m.currency) = 3
    ) SELECT providerId,metricId,currency,value,periodStart,periodEnd FROM ranked WHERE rank = 1`)
      .all<{providerId:string;metricId:string;currency:string;value:string;periodStart:string|null;periodEnd:string|null}>()
  ]);
  const byProvider = new Map(readings.results.map(row => [row.providerId,row]));
  const costSamples = new Map(samples.results.map(row => [row.providerId,row]));
  const grouped = Map.groupBy(connections.filter(connection => findProvider(connection.providerId)),
    connection => connection.providerId);
  return { periodStart:monthly.periodStart,
    groups: [...grouped].map(([providerId,connections]) => ({providerId,connections,totals:monthly.byProvider[providerId] ?? [],
      reported:monthly.reported.byProvider[providerId] ?? null,
      statuses:[...new Set(connections.map(connection => connection.status))].sort(),
      errors:[...new Set(connections.flatMap(connection => connection.lastError ? [connection.lastError] : []))],
      latest:byProvider.get(providerId)?.latest,
      readings:byProvider.get(providerId)?.count ?? 0,
      recentCost:costSamples.get(providerId) ?? null,
      billingCycles:monthly.billingCycles.filter(cycle => cycle.providerId === providerId)})) };
};
