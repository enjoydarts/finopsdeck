import { fail } from '@sveltejs/kit';
import { loadAwsS3CatalogPrices, refreshAwsS3CatalogPrices, setAwsS3CatalogMonitor } from '$lib/server/aws-s3-catalog-monitor';
import { awsS3CatalogUrl } from '$lib/server/aws-s3-catalog-prices';
import { readForm } from '$lib/server/forms';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => ({
  ...await loadAwsS3CatalogPrices(locals.env.DB),
  source: awsS3CatalogUrl,
  canManage: locals.member?.role === 'owner' || locals.member?.role === 'admin'
});

export const actions: Actions = {
  refresh: async ({ locals, request }) => {
    await readForm(request, locals.locale, 1024);
    const result = await refreshAwsS3CatalogPrices(locals.env.DB);
    if (result === 'limited') return fail(429, { error: 'catalogPrice.limited' });
    if (result === 'unavailable') return fail(502, { error: 'awsS3Price.refreshFailed' });
    return { success: result === 'unchanged' ? 'awsS3Price.unchanged' : 'catalogPrice.saved' };
  },
  monitor: async ({ locals, request }) => {
    const [mode, ...duplicates] = (await readForm(request, locals.locale, 1024)).getAll('mode');
    if (duplicates.length || (mode !== 'enable' && mode !== 'disable')) return fail(400, { error: 'error.general' });
    if (!await setAwsS3CatalogMonitor(locals.env.DB, mode === 'enable', Date.now())) {
      return fail(400, { error: 'catalogPrice.empty' });
    }
    return { success: mode === 'enable' ? 'catalogPrice.monitorEnabled' : 'catalogPrice.monitorDisabled' };
  }
};
