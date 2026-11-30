import type { PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { addDisplayConversions } from '$lib/server/fx';
import { listQuotaWindows } from '$lib/server/quota-windows';

export const load: PageServerLoad = async ({ locals, url }) => {
  const showQuotas = !url.searchParams.get('from') && !url.searchParams.get('to') && url.searchParams.get('view') !== 'limits';
  const [data, windows] = await Promise.all([
    loadMeasurements(locals.env.DB, locals.settings.timeZone, url.searchParams, 'usage'),
    showQuotas ? listQuotaWindows(locals.env.DB, { authenticated: locals.authenticated }) : []
  ]);
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  return { ...data, rows, windows, showQuotas };
};
