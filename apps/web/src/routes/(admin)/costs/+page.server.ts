import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { addDisplayConversions } from '$lib/server/fx';
import { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
import { loadBalanceForecasts } from '$lib/server/balance-forecasts';
import { loadCurrentCostAnomalies } from '$lib/server/cost-anomalies';
import { acknowledgeCostAnomaly, loadCostAnomalyIncidents } from '$lib/server/cost-anomaly-incidents';
import { readForm } from '$lib/server/forms';

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const historical = url.searchParams.has('from') || url.searchParams.has('to');
  const [data, forecasts, anomalies, incidents, balanceForecasts] = await Promise.all([
    loadMeasurements(DB, locals.settings.timeZone, url.searchParams, 'costs'),
    historical ? null : loadMonthlyForecastWithContracts(DB),
    historical ? null : loadCurrentCostAnomalies(DB),
    historical ? [] : loadCostAnomalyIncidents(DB,20),
    historical ? null : loadBalanceForecasts(DB)
  ]);
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  return { ...data, rows, forecasts, anomalies, incidents, balanceForecasts };
};

export const actions: Actions = {
  acknowledgeAnomaly: async ({ locals, request }) => {
    const form = await readForm(request,locals.locale);
    const id = form.get('id');
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
      return fail(400,{error:'error.invalidForm' as const});
    }
    if (!await acknowledgeCostAnomaly(locals.env.DB,id,new Date().toISOString())) {
      return fail(404,{error:'error.notFound' as const});
    }
    return {success:'settings.saved' as const};
  }
};
