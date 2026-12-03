import { z } from 'zod';
import type { PageServerLoad } from './$types';
import { costChangeConnectionProviders, costChangePeriods, costChangeProviders, loadCostChanges, loadFocusedCostChanges } from '$lib/server/cost-changes';
import { providerConnections } from '$lib/server/data';
import { githubCostComparisonConnections } from '$lib/server/github-manual-cost-comparison';

export const load: PageServerLoad = async ({ locals, url }) => {
  const requestedProvider = url.searchParams.get('provider');
  const requestedPeriod = url.searchParams.get('period');
  const provider = costChangeProviders.find((option) => option === requestedProvider) ?? 'oci';
  const period = costChangePeriods.find((option) => option === requestedPeriod) ?? 'day';
  const { displayCurrency } = locals.settings;
  const currency = url.searchParams.get('currency') ?? '';
  const dimension = url.searchParams.get('dimension');
  const requestedConnections = url.searchParams.getAll('connectionId');
  const requestedConnection = z.uuid().safeParse(requestedConnections[0]);
  const openRouter = provider === 'openrouter';
  const moonshot = provider === 'moonshot';
  const invalidConnectionParameter = (provider === 'github' || openRouter || moonshot) && requestedConnections.length > 0 &&
    (requestedConnections.length !== 1 || !requestedConnection.success);
  const selectableConnection = costChangeConnectionProviders.has(provider);
  const connectionId = selectableConnection && requestedConnection.success && !invalidConnectionParameter
    ? requestedConnection.data.toLowerCase() : null;
  const now = new Date();
  const accounts = provider === 'github' ? githubCostComparisonConnections(locals.env.DB,now.toISOString()).then(result=>result.accounts)
    : selectableConnection ? providerConnections(locals.env.DB,provider) : Promise.resolve([]);
  const invalidConnection = invalidConnectionParameter ||
    ((openRouter || moonshot) && connectionId !== null && !(await accounts).some(account => account.id === connectionId));
  const options = { displayCurrency, providers: costChangeProviders, periods: costChangePeriods,
    connectionId: invalidConnection ? null : connectionId, selectableConnection, invalidConnection };
  if (invalidConnection) {
    const connections = await accounts;
    const report = { provider, period, state:'no_connection' as const, windows:null, connection:null, comparisons:[], gaps:[], fx:undefined,
      reportingTimeZone: moonshot ? 'Asia/Shanghai' as const : undefined };
    return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus:null };
  }
  if (period === 'monthToDate' && /^[A-Z]{3}$/.test(currency) &&
    (dimension === 'projects' || dimension === 'services' &&
      (provider === 'oci' || provider === 'cloudflare' || provider === 'github' || openRouter))) {
    const [{ detailState, ...report },connections] = await Promise.all([
      loadFocusedCostChanges(locals.env.DB, { provider, period, currency, dimension, connectionId:connectionId ?? undefined, now }),accounts
    ]);
    return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus: { currency, dimension, state: detailState } as const };
  }
  const [report,connections] = await Promise.all([
    loadCostChanges(locals.env.DB, { provider, period, displayCurrency, connectionId:connectionId ?? undefined, now }),accounts
  ]);
  return { ...options, report, connections:connections.map(({id,label,status})=>({id,label,status})), focus: null };
};
