import { findProvider } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { loadMonthlyCosts } from '$lib/server/cost-records';
import { loadProviderSpend } from '$lib/server/provider-spend';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals}) => {
  const [connections,monthly] = await Promise.all([
    providerConnections(locals.env.DB),loadMonthlyCosts(locals.env.DB,{includeReported:false})
  ]);
  const grouped = Map.groupBy(connections.filter(connection => findProvider(connection.providerId)),
    connection => connection.providerId);
  const redis = grouped.get('upstash');
  const redisSpend = redis ? await loadProviderSpend(locals.env.DB,'upstash',redis.map(({id})=>id)) : null;
  return { periodStart:monthly.periodStart,
    groups: [...grouped].map(([providerId,connections]) => ({providerId,connections,totals:monthly.byProvider[providerId] ?? [],
      reported:providerId === 'upstash' && redisSpend ? {totals:redisSpend.reportedTotals,partial:redisSpend.partial} : null,
      billingCycles:monthly.billingCycles.filter(cycle => cycle.providerId === providerId)})) };
};
