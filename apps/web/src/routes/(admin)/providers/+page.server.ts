import type { PageServerLoad } from './$types';
import { outboundProviders } from '$lib/server/outbound-providers';
import { sortedProviderCatalog } from '$lib/ui/provider-order';
import { findProviderContract } from '../../../../../../packages/providers/src/public.ts';

export const load: PageServerLoad = async ({locals}) => {
  const saved = await locals.env.DB.prepare('SELECT DISTINCT provider_id AS id FROM connections').all<{id:string}>();
  const providers = sortedProviderCatalog(locals.locale);
  const contracts = new Map(providers.map(provider => [provider.id,findProviderContract(provider.id)]));
  return {
    providers:providers.map(provider => contracts.get(provider.id)?.capabilities.billing !== 'unknown' ? provider :
      {...provider,capabilities:provider.capabilities.filter(capability => capability !== 'cost')}),
    browserProviders:[...outboundProviders.keys()],
    configured:saved.results.map(({id}) => id),
    verification:Object.fromEntries(providers.map(provider => [provider.id,contracts.get(provider.id)?.verification]))
  };
};
