import type { PageServerLoad } from './$types';
import { providerCatalog } from '$lib/providers';

export const load: PageServerLoad = () => ({ providers: providerCatalog });
