import type { PageServerLoad } from './$types';
import { dashboard } from '$lib/server/data';
import { addDisplayConversions } from '$lib/server/fx';
import { loadMonthlyForecastWithContracts } from '$lib/server/fixed-cost-forecast';
import { loadMonthlyCosts } from '$lib/server/cost-records';
import { listQuotaWindows } from '$lib/server/quota-windows';
import { findProvider } from '$lib/providers';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

export const load: PageServerLoad = async ({ locals }) => {
  const { DB } = locals.env;
  const [data, forecasts, monthlyCosts, windows] = await Promise.all([
    dashboard(DB), loadMonthlyForecastWithContracts(DB), loadMonthlyCosts(DB), listQuotaWindows(DB,{authenticated:locals.authenticated})
  ]);
  const quotaLeaders = new Map<string, typeof windows[number]>();
  for (const window of windows) {
    if (window.utilizationPercent === null || window.availability !== 'available') continue;
    const current = quotaLeaders.get(window.connectionId)?.utilizationPercent;
    if (current == null || !subtractDecimal(window.utilizationPercent,current).startsWith('-')) {
      quotaLeaders.set(window.connectionId,window);
    }
  }
  return {
    ...data, forecasts: forecasts.rows.filter(row => row.forecast !== null),
    balanceSupported:data.connections.some(connection => !findProvider(connection.providerId)?.synthetic &&
      findProvider(connection.providerId)?.capabilities.includes('balance')),
    monthlyCosts, quotaLeaders:Object.fromEntries(quotaLeaders),
    metrics: await addDisplayConversions(DB, data.metrics, locals.settings.displayCurrency)
  };
};
