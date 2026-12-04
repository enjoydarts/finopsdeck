import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { readForm } from '$lib/server/forms';
import { loadOpenRouterCatalogPrices, openRouterModelPriceDocs, refreshOpenRouterCatalogPrice,
  setOpenRouterCatalogMonitor } from '$lib/server/openrouter-catalog-prices';

export const load: PageServerLoad = async ({ locals }) => ({
  prices: await loadOpenRouterCatalogPrices(locals.env.DB), source: openRouterModelPriceDocs
});

function field(form: FormData, name: string) {
  const values = form.getAll(name);
  return values.length === 1 && typeof values[0] === 'string' ? values[0].trim() : '';
}

export const actions: Actions = {
  refresh: async ({ locals, request }) => {
    const model = field(await readForm(request, locals.locale, 1024), 'model');
    const status = await refreshOpenRouterCatalogPrice(locals.env.DB, model);
    if (status === 'invalid') return fail(400, { model, error: 'catalogPrice.invalid' });
    if (status === 'limited') return fail(429, { model, error: 'catalogPrice.limited' });
    if (status === 'unavailable') return fail(502, { model, error: 'catalogPrice.unavailable' });
    return { model, success: 'catalogPrice.saved' };
  },
  monitor: async ({ locals, request }) => {
    const input = await readForm(request, locals.locale, 1024);
    const model = field(input, 'model');
    const mode = field(input, 'mode');
    if ((mode !== 'enable' && mode !== 'disable') ||
      !await setOpenRouterCatalogMonitor(locals.env.DB, model, mode === 'enable', Date.now())) {
      return fail(400, { model, error: 'catalogPrice.monitorInvalid' });
    }
    return { model, success: mode === 'enable' ? 'catalogPrice.monitorEnabled' : 'catalogPrice.monitorDisabled' };
  }
};
