import type { PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { addDisplayConversions } from '$lib/server/fx';

export const load: PageServerLoad = async ({ locals, url }) => {
  const data = await loadMeasurements(locals.env.DB, locals.settings.timeZone, url.searchParams, 'costs');
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  return { ...data, rows };
};
