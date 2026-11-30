import type { PageServerLoad } from './$types';
import { providerCatalog } from '$lib/providers';
import { outboundProviders } from '$lib/server/outbound-providers';

export const load: PageServerLoad = () => ({ providers: providerCatalog, browserProviders: [...outboundProviders.keys()] });
