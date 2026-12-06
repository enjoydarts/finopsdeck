import { findProvider } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { latestFastlyInvoice, loadMonthlyCosts } from '$lib/server/cost-records';
import { loadRecentCostSamples } from '$lib/server/provider-spend';
import { readDashboardFilters } from '$lib/dashboard-filters';
import { loadDashboardFilterState } from '$lib/server/dashboard-filters';
import { activePosthogInvoiceMetric } from '$lib/server/posthog-invoice-voids';
import { visibleCurrentCloudflareAllowanceMetric } from '$lib/server/cloudflare-allowance-evidence';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals,url}) => {
  const {DB} = locals.env;
  const parsed = readDashboardFilters(url.searchParams);
  const scoped = parsed.invalid || Object.keys(parsed.filters).length > 0;
  const available = providerConnections(DB);
  const [connections,monthly,readings,samples,filterState] = await Promise.all([
    available,scoped ? null : loadMonthlyCosts(DB),scoped ? null : DB.prepare(`
      SELECT c.provider_id AS providerId, COUNT(*) AS count, MAX(m.observed_at) AS latest
      FROM metric_current m JOIN connections c ON c.id = m.connection_id
      WHERE (m.source = 'api' OR c.provider_id = 'fixture') AND ${latestFastlyInvoice} AND ${visibleCurrentCloudflareAllowanceMetric}
        AND ${activePosthogInvoiceMetric('m')}
      GROUP BY c.provider_id`).all<{providerId:string;count:number;latest:string}>(),
    scoped ? null : loadRecentCostSamples(DB),
    available.then(connections=>loadDashboardFilterState(DB,url.searchParams,{connections}))
  ]);
  const byProvider = new Map(readings?.results.map(row => [row.providerId,row]));
  const costSamples = new Map(samples?.results.map(row => [row.providerId,row]));
  const scopedIds = new Set(filterState.accounts.map(account=>account.id));
  const grouped = Map.groupBy(connections.filter(connection => findProvider(connection.providerId) && (!scoped ||
    (!filterState.invalid && scopedIds.has(connection.id) && (!parsed.filters.connection || connection.id === parsed.filters.connection)))),
    connection => connection.providerId);
  return { periodStart:monthly?.periodStart ?? null, filterState,
    groups: [...grouped].map(([providerId,connections]) => {
      const current = byProvider.get(providerId);
      const recentCost = costSamples.get(providerId) ?? null;
      let latest = current?.latest;
      if (recentCost && (!latest || recentCost.observedAt > latest)) latest = recentCost.observedAt;
      return {providerId,connections,totals:monthly?.byProvider[providerId] ?? [],
        reported:monthly?.reported.byProvider[providerId] ?? null,
        statuses:[...new Set(connections.map(connection => connection.status))].sort(),
        errors:[...new Set(connections.flatMap(connection => connection.lastError ? [connection.lastError] : []))],
        latest,readings:current?.count ?? 0,recentCost,
        billingCycles:monthly?.billingCycles.filter(cycle => cycle.providerId === providerId) ?? []};
    }) };
};
