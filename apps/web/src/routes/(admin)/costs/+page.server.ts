import type { PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { addDisplayConversions } from '$lib/server/fx';
import { loadCurrentForecasts } from '$lib/server/forecasts';
import { loadCurrentCostAnomalies } from '$lib/server/cost-anomalies';

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const historical = url.searchParams.has('from') || url.searchParams.has('to');
  const [data, forecasts, anomalies] = await Promise.all([
    loadMeasurements(DB, locals.settings.timeZone, url.searchParams, 'costs'),
    historical ? null : loadCurrentForecasts(DB),
    historical ? null : loadCurrentCostAnomalies(DB)
  ]);
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  return { ...data, rows, forecasts, anomalies };
};
