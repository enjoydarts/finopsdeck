import { findProvider } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals}) => {
  const connections = await providerConnections(locals.env.DB);
  const grouped = Map.groupBy(connections.filter(connection => findProvider(connection.providerId)),
    connection => connection.providerId);
  return { groups: [...grouped].map(([providerId,connections]) => ({providerId,connections})) };
};
