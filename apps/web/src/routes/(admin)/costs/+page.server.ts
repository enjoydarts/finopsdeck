import type { PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { addDisplayConversions } from '$lib/server/fx';
import { loadCurrentForecasts } from '$lib/server/forecasts';

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const [data, forecasts] = await Promise.all([
    loadMeasurements(DB, locals.settings.timeZone, url.searchParams, 'costs'),
    url.searchParams.has('from') || url.searchParams.has('to') ? null : loadCurrentForecasts(DB)
  ]);
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  return { ...data, rows, forecasts };
};
