import type { PageServerLoad } from './$types';
import { providerCatalog } from '$lib/providers';
import { outboundProviders } from '$lib/server/outbound-providers';
import { findProviderContract } from '../../../../../../packages/providers/src/public.ts';

export const load: PageServerLoad = async ({locals}) => {
  const saved = await locals.env.DB.prepare('SELECT DISTINCT provider_id AS id FROM connections').all<{id:string}>();
  return {
    providers:providerCatalog,browserProviders:[...outboundProviders.keys()],
    configured:saved.results.map(({id}) => id),
    verification:Object.fromEntries(providerCatalog.map(provider => [provider.id,findProviderContract(provider.id)?.verification]))
  };
};
