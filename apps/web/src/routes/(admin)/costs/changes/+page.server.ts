import type { PageServerLoad } from './$types';
import { costChangePeriods, costChangeProviders, loadCostChanges } from '$lib/server/cost-changes';

export const load: PageServerLoad = async ({ locals, url }) => {
  const requestedProvider = url.searchParams.get('provider');
  const requestedPeriod = url.searchParams.get('period');
  const provider = costChangeProviders.find((option) => option === requestedProvider) ?? 'oci';
  const period = costChangePeriods.find((option) => option === requestedPeriod) ?? 'day';
  const report = await loadCostChanges(locals.env.DB, { provider, period });
  return { report, providers: costChangeProviders, periods: costChangePeriods };
};
