import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { loadMeasurements } from '$lib/server/measurements';
import { addDisplayConversions } from '$lib/server/fx';
import { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
import { loadBalanceForecasts } from '$lib/server/balance-forecasts';
import { loadCurrentCostAnomalies } from '$lib/server/cost-anomalies';
import { loadOciCostAnomalies } from '$lib/server/oci-cost-anomalies';
import { providerConnections } from '$lib/server/data';
import { acknowledgeCostAnomaly, loadCostAnomalyIncidentPage, readIncidentCursor } from '$lib/server/cost-anomaly-incidents';
import { readForm } from '$lib/server/forms';

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const historical = url.searchParams.has('from') || url.searchParams.has('to');
  const scope = z.uuid().safeParse(url.searchParams.get('ociConnection'));
  const linkedIncident = z.uuid().safeParse(url.searchParams.get('incident'));
  const incidentCursor = historical ? undefined : readIncidentCursor(url.searchParams.get('incidentCursor'));
  const requestedIncidentPage = Number(url.searchParams.get('incidentPage') ?? 1);
  const incidentPage = incidentCursor && Number.isSafeInteger(requestedIncidentPage) && requestedIncidentPage >= 1
    ? requestedIncidentPage : 1;
  const ociConnection = scope.success ? scope.data.toLowerCase() : undefined;
  const now = new Date();
  const [data, forecasts, anomalies, ociAnomalies, incidentList, balanceForecasts] = await Promise.all([
    loadMeasurements(DB, locals.settings.timeZone, url.searchParams, 'costs'),
    historical ? null : loadMonthlyForecastWithContracts(DB),
    historical ? null : loadCurrentCostAnomalies(DB,now),
    historical ? null : loadOciCostAnomalies(DB,now,ociConnection),
    historical ? {items:[],previousKey:null,nextKey:null} : loadCostAnomalyIncidentPage(DB,20,
      linkedIncident.success ? linkedIncident.data.toLowerCase() : undefined,incidentCursor),
    historical ? null : loadBalanceForecasts(DB)
  ]);
  const ociChoices = ociAnomalies && (ociConnection || ociAnomalies.state === 'ambiguous_scope')
    ? (await providerConnections(DB,'oci')).map(({id,label}) => ({id,label}))
    : [];
  const rows = await addDisplayConversions(locals.env.DB, data.rows, locals.settings.displayCurrency);
  return { ...data, rows, forecasts, anomalies, ociAnomalies, ociChoices, ociConnection, incidents:incidentList.items,
    incidentPage, incidentPreviousKey:incidentList.previousKey, incidentNextKey:incidentList.nextKey, balanceForecasts };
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
