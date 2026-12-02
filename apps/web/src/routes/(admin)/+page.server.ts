import type { PageServerLoad } from './$types';
import { dashboard } from '$lib/server/data';
import { addDisplayConversions } from '$lib/server/fx';
import { loadDashboardForecast } from '$lib/server/fixed-cost-forecast';
import { loadMonthlyCosts } from '$lib/server/cost-records';
import { loadDashboardCostComparison } from '$lib/server/cost-changes';
import { listQuotaWindows } from '$lib/server/quota-windows';
import { loadDashboardAttention } from '$lib/server/dashboard-attention';
import { loadDashboardBudget } from '$lib/server/dashboard-budget';
import { loadDashboardResourceOutlook } from '$lib/server/dashboard-resource-outlook';
import { findProvider } from '$lib/providers';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const now = new Date();
  const attentionExpanded = url.searchParams.get('attention') === 'all';
  const breakdownRequested = url.searchParams.get('breakdown') === 'all';
  const [data, monthEndForecast, monthlyCosts, windows, budgetProgress] = await Promise.all([
    dashboard(DB), loadDashboardForecast(DB,{now}).catch(() => {
      console.warn('dashboard_forecast_unavailable');
      return null;
    }), loadMonthlyCosts(DB,{now}),
    listQuotaWindows(DB,{authenticated:locals.authenticated,asOf:now.toISOString()}),
    loadDashboardBudget(DB,{now}).catch(() => {
      console.warn('dashboard_budget_unavailable');
      return null;
    })
  ]);
  const quotaLeaders = new Map<string, typeof windows[number]>();
  for (const window of windows) {
    if (window.utilizationPercent === null || window.availability !== 'available') continue;
    const current = quotaLeaders.get(window.connectionId)?.utilizationPercent;
    if (current == null || !subtractDecimal(window.utilizationPercent,current).startsWith('-')) {
      quotaLeaders.set(window.connectionId,window);
    }
  }
  const [attention, metrics, costComparison, resourceOutlook] = await Promise.all([
    loadDashboardAttention(DB,{connections:data.connections,windows,now,expanded:attentionExpanded})
      .then(result => ({...result,unavailable:false}))
      .catch(() => {
        console.warn('dashboard_attention_unavailable');
        return {items:[],more:false,unavailable:true};
      }),
    addDisplayConversions(DB, data.metrics, locals.settings.displayCurrency),
    loadDashboardCostComparison(DB,{now,connections:data.connections,includeBreakdown:breakdownRequested}).catch(() => {
      console.warn('dashboard_comparison_unavailable');
      return null;
    }),
    loadDashboardResourceOutlook(DB,{now,connections:data.connections,windows})
  ]);
  return {
    ...data, monthEndForecast, costComparison, breakdownRequested, budgetProgress, resourceOutlook,
    balanceSupported:data.connections.some(connection => !findProvider(connection.providerId)?.synthetic &&
      findProvider(connection.providerId)?.capabilities.includes('balance')),
    monthlyCosts, quotaLeaders:Object.fromEntries(quotaLeaders),
    attention, attentionExpanded, metrics
  };
};
