import { findProvider } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { loadMonthlyCosts } from '$lib/server/cost-records';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals}) => {
  const [connections,monthly] = await Promise.all([providerConnections(locals.env.DB),loadMonthlyCosts(locals.env.DB)]);
  const grouped = Map.groupBy(connections.filter(connection => findProvider(connection.providerId)),
    connection => connection.providerId);
  return { periodStart:monthly.periodStart,
    groups: [...grouped].map(([providerId,connections]) => ({providerId,connections,totals:monthly.byProvider[providerId] ?? [],
      billingCycles:monthly.billingCycles.filter(cycle => cycle.providerId === providerId)})) };
};
