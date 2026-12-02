import type { PageServerLoad } from './$types';
import { costChangePeriods, costChangeProviders, loadCostChanges, loadFocusedCostChanges } from '$lib/server/cost-changes';

export const load: PageServerLoad = async ({ locals, url }) => {
  const requestedProvider = url.searchParams.get('provider');
  const requestedPeriod = url.searchParams.get('period');
  const provider = costChangeProviders.find((option) => option === requestedProvider) ?? 'oci';
  const period = costChangePeriods.find((option) => option === requestedPeriod) ?? 'day';
  const { displayCurrency } = locals.settings;
  const currency = url.searchParams.get('currency') ?? '';
  const dimension = url.searchParams.get('dimension');
  const options = { displayCurrency, providers: costChangeProviders, periods: costChangePeriods };
  if (period === 'monthToDate' && /^[A-Z]{3}$/.test(currency) &&
    (dimension === 'projects' || (provider === 'oci' && dimension === 'services'))) {
    const { detailState, ...report } = await loadFocusedCostChanges(locals.env.DB, { provider, period, currency, dimension });
    return { ...options, report, focus: { currency, dimension, state: detailState } as const };
  }
  const report = await loadCostChanges(locals.env.DB, { provider, period, displayCurrency });
  return { ...options, report, focus: null };
};
