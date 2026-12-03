import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { readForm } from '$lib/server/forms';
import { loadOpenRouterCatalogPrices, openRouterModelPriceDocs, refreshOpenRouterCatalogPrice } from '$lib/server/openrouter-catalog-prices';

export const load: PageServerLoad = async ({ locals }) => ({
  prices: await loadOpenRouterCatalogPrices(locals.env.DB), source: openRouterModelPriceDocs
});

export const actions: Actions = {
  default: async ({ locals, request }) => {
    const fields = (await readForm(request, locals.locale, 1024)).getAll('model');
    const model = fields.length === 1 && typeof fields[0] === 'string' ? fields[0].trim() : '';
    const status = await refreshOpenRouterCatalogPrice(locals.env.DB, model);
    if (status === 'invalid') return fail(400, { model, error: 'catalogPrice.invalid' });
    if (status === 'limited') return fail(429, { model, error: 'catalogPrice.limited' });
    if (status === 'unavailable') return fail(502, { model, error: 'catalogPrice.unavailable' });
    return { model, success: 'catalogPrice.saved' };
  }
};
