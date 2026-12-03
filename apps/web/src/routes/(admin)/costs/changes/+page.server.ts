import { z } from 'zod';
import type { PageServerLoad } from './$types';
import { costChangePeriods, costChangeProviders, loadCostChanges, loadFocusedCostChanges } from '$lib/server/cost-changes';
import { providerConnections } from '$lib/server/data';

export const load: PageServerLoad = async ({ locals, url }) => {
  const requestedProvider = url.searchParams.get('provider');
  const requestedPeriod = url.searchParams.get('period');
  const provider = costChangeProviders.find((option) => option === requestedProvider) ?? 'oci';
  const period = costChangePeriods.find((option) => option === requestedPeriod) ?? 'day';
  const { displayCurrency } = locals.settings;
  const currency = url.searchParams.get('currency') ?? '';
  const dimension = url.searchParams.get('dimension');
  const requestedConnection = z.uuid().safeParse(url.searchParams.get('connectionId'));
  const connectionId = provider === 'cloudflare' && requestedConnection.success ? requestedConnection.data.toLowerCase() : null;
  const accounts = provider === 'cloudflare' ? providerConnections(locals.env.DB,'cloudflare') : Promise.resolve([]);
  const options = { displayCurrency, providers: costChangeProviders, periods: costChangePeriods, connectionId };
  if (period === 'monthToDate' && /^[A-Z]{3}$/.test(currency) &&
    (dimension === 'projects' || (provider !== 'anthropic' && dimension === 'services'))) {
    const [{ detailState, ...report },connections] = await Promise.all([
      loadFocusedCostChanges(locals.env.DB, { provider, period, currency, dimension, connectionId:connectionId ?? undefined }),accounts
    ]);
    return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus: { currency, dimension, state: detailState } as const };
  }
  const [report,connections] = await Promise.all([
    loadCostChanges(locals.env.DB, { provider, period, displayCurrency, connectionId:connectionId ?? undefined }),accounts
  ]);
  return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus: null };
};
