import type { PageServerLoad } from './$types';
import { providerCatalog } from '$lib/providers';
import { outboundProviders } from '$lib/server/outbound-providers';
import { findProviderContract } from '../../../../../../packages/providers/src/public.ts';

export const load: PageServerLoad = () => ({
  providers:providerCatalog, browserProviders:[...outboundProviders.keys()],
  verification:Object.fromEntries(providerCatalog.map(provider => [provider.id,findProviderContract(provider.id)?.verification]))
});
