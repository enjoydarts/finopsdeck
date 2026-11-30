import type { PageServerLoad } from './$types';
import { dashboard } from '$lib/server/data';
import { addDisplayConversions } from '$lib/server/fx';
import { loadCurrentForecasts } from '$lib/server/forecasts';

export const load: PageServerLoad = async ({ locals }) => {
  const { DB } = locals.env;
  const [data, forecasts] = await Promise.all([dashboard(DB), loadCurrentForecasts(DB)]);
  return {
    ...data, forecasts: forecasts.rows.filter(row => row.forecast !== null),
    metrics: await addDisplayConversions(DB, data.metrics, locals.settings.displayCurrency)
  };
};
