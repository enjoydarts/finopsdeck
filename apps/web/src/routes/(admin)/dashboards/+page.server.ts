import { findProvider } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { latestFastlyInvoice, loadMonthlyCosts } from '$lib/server/cost-records';
import { loadRecentCostSamples } from '$lib/server/provider-spend';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals}) => {
  const {DB} = locals.env;
  const [connections,monthly,readings,samples] = await Promise.all([
    providerConnections(DB),loadMonthlyCosts(DB),DB.prepare(`
      SELECT c.provider_id AS providerId, COUNT(*) AS count, MAX(m.observed_at) AS latest
      FROM metric_current m JOIN connections c ON c.id = m.connection_id
      WHERE (m.source = 'api' OR c.provider_id = 'fixture') AND ${latestFastlyInvoice}
      GROUP BY c.provider_id`).all<{providerId:string;count:number;latest:string}>(),
    loadRecentCostSamples(DB)
  ]);
  const byProvider = new Map(readings.results.map(row => [row.providerId,row]));
  const costSamples = new Map(samples.results.map(row => [row.providerId,row]));
  const grouped = Map.groupBy(connections.filter(connection => findProvider(connection.providerId)),
    connection => connection.providerId);
  return { periodStart:monthly.periodStart,
    groups: [...grouped].map(([providerId,connections]) => {
      const current = byProvider.get(providerId);
      const recentCost = costSamples.get(providerId) ?? null;
      let latest = current?.latest;
      if (recentCost && (!latest || recentCost.observedAt > latest)) latest = recentCost.observedAt;
      return {providerId,connections,totals:monthly.byProvider[providerId] ?? [],
        reported:monthly.reported.byProvider[providerId] ?? null,
        statuses:[...new Set(connections.map(connection => connection.status))].sort(),
        errors:[...new Set(connections.flatMap(connection => connection.lastError ? [connection.lastError] : []))],
        latest,readings:current?.count ?? 0,recentCost,
        billingCycles:monthly.billingCycles.filter(cycle => cycle.providerId === providerId)};
    }) };
};
