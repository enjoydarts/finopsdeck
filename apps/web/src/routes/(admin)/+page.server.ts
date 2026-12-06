import type { Actions, PageServerLoad } from './$types';
import { countLiveConnections, dashboard } from '$lib/server/data';
import { addDisplayConversions } from '$lib/server/fx';
import { loadDashboardForecast } from '$lib/server/fixed-cost-forecast';
import { readForecastScope } from '$lib/server/forecast-scope';
import { loadMonthlyCosts } from '$lib/server/cost-records';
import { loadDashboardCostComparison } from '$lib/server/cost-changes';
import { listQuotaWindows } from '$lib/server/quota-windows';
import { loadDashboardAttention } from '$lib/server/dashboard-attention';
import { loadOverviewScopedAttention, requestScopedQuotaReader } from '$lib/server/overview-scoped-attention';
import { loadDashboardBudget } from '$lib/server/dashboard-budget';
import { emptyDashboardResourceOutlook, loadDashboardResourceOutlook } from '$lib/server/dashboard-resource-outlook';
import { loadDashboardLayout } from '$lib/server/dashboard-layouts';
import { dashboardLayoutQuery, saveDashboardLayout } from '$lib/server/dashboard-layout-action';
import { loadDashboardFilterState } from '$lib/server/dashboard-filters';
import { loadDashboardProjectCosts } from '$lib/server/dashboard-project-costs';
import { loadMeasurements } from '$lib/server/measurements';
import type { DashboardWidgetId } from '$lib/dashboard-layout';
import { findProvider } from '$lib/providers';
import { loadOverviewScopedBudget } from '$lib/server/overview-scoped-budget';
import { loadOverviewScopedForecast } from '$lib/server/overview-scoped-forecast';
import { loadOverviewScopedFixedCosts } from '$lib/server/overview-scoped-fixed-costs';
import { loadOverviewScopedResourceOutlook } from '$lib/server/overview-scoped-resource-outlook';
import { loadOverviewScopedSpend } from '$lib/server/overview-scoped-spend';
import { overviewSpendComparisonWindows } from '$lib/server/overview-spend-model';
import { overviewSpendSource } from '$lib/server/overview-spend-sources';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';

const target = {kind:'overview'} as const;

export const load: PageServerLoad = async ({ locals, url }) => {
  const { DB } = locals.env;
  const now = new Date();
  const [layout, filters] = await Promise.all([loadDashboardLayout(DB,target),loadDashboardFilterState(DB,url.searchParams)]);
  const visible = new Set(layout.widgets.filter(widget=>widget.visible).map(widget=>widget.id));
  const shows = (...ids:DashboardWidgetId[]) => !filters.active && ids.some(id=>visible.has(id));
  const attentionExpanded = url.searchParams.get('attention') === 'all';
  const readQuotaWindows = requestScopedQuotaReader(DB);
  const breakdownRequested = url.searchParams.get('breakdown') === 'all';
  const vercelForecastScope = readForecastScope(url.searchParams,'vercelForecastConnection');
  const aimlapiForecastScope = readForecastScope(url.searchParams,'aimlapiForecastConnection');
  const needsMonthlyCosts = shows('financialSummary','billingCycles','connectionHealth');
  const [data, monthEndForecast, monthlyCosts, connectionCount, windows, budgetProgress, scopedMeasurements, projectCosts,
    scopedSpend, scopedForecast, scopedFixedCosts, scopedBudget, scopedResources, scopedAttention] = await Promise.all([
    dashboard(DB,{
      metrics:shows('financialSummary','overviewFacts','trendAndSources','observations'),
      history:shows('trendAndSources'),
      connections:shows('attention','financialSummary','monthOutlook','resourceOutlook','billingCycles','connectionHealth','trendAndSources'),
      alerts:shows('trendAndSources'),resourceCounts:shows('connectionHealth')
    }),
    shows('monthOutlook') ? loadDashboardForecast(DB,{
      now,vercelConnectionId:vercelForecastScope.invalid ? null : vercelForecastScope.selected,
      aimlapiConnectionId:aimlapiForecastScope.invalid ? null : aimlapiForecastScope.selected
    }).catch(() => {
      console.warn('dashboard_forecast_unavailable');
      return null;
    }) : null,
    needsMonthlyCosts ? loadMonthlyCosts(DB,{now}) : null,
    !needsMonthlyCosts && shows('attention','overviewFacts') ? countLiveConnections(DB) : 0,
    shows('attention','resourceOutlook','connectionHealth') ? listQuotaWindows(DB,{authenticated:locals.authenticated,asOf:now.toISOString()}) : [],
    shows('budgets') ? loadDashboardBudget(DB,{now}).catch(() => {
      console.warn('dashboard_budget_unavailable');
      return null;
    }) : null,
    filters.active && !filters.invalid && !filters.filters.project
      ? loadMeasurements(DB,locals.settings.timeZone,url.searchParams,'overview',filters) : null,
    filters.filters.project && !filters.invalid
      ? loadDashboardProjectCosts(DB,filters,url.searchParams,locals.settings.timeZone,now,{preserveDateFilters:true}) : null,
    visible.has('financialSummary') && filters.active ? loadOverviewScopedSpend(DB,filters,now) : null,
    visible.has('monthOutlook') && filters.active ? loadOverviewScopedForecast(DB,filters,now) : null,
    visible.has('monthOutlook') && filters.active ? loadOverviewScopedFixedCosts(DB,filters,{now,authenticated:locals.authenticated}) : null,
    visible.has('budgets') && filters.active ? loadOverviewScopedBudget(DB,filters,now) : null,
    visible.has('resourceOutlook') && filters.active ? loadOverviewScopedResourceOutlook(DB,filters,{
      now,timeZone:locals.settings.timeZone,authenticated:locals.authenticated,readQuotaWindows
    }) : null,
    visible.has('attention') && filters.active ? loadOverviewScopedAttention(DB,filters,{
      now,timeZone:locals.settings.timeZone,authenticated:locals.authenticated,expanded:attentionExpanded,readQuotaWindows
    }) : null
  ]);
  const quotaLeaders = new Map<string, typeof windows[number]>();
  for (const window of shows('connectionHealth') ? windows : []) {
    if (window.utilizationPercent === null || window.availability !== 'available') continue;
    const current = quotaLeaders.get(window.connectionId)?.utilizationPercent;
    if (current == null || !subtractDecimal(window.utilizationPercent,current).startsWith('-')) {
      quotaLeaders.set(window.connectionId,window);
    }
  }
  const [attention, metrics, costComparison, resourceOutlook] = await Promise.all([
    shows('attention') ? loadDashboardAttention(DB,{connections:data.connections,windows,now,expanded:attentionExpanded})
      .then(result => ({...result,unavailable:false}))
      .catch(() => {
        console.warn('dashboard_attention_unavailable');
        return {items:[],more:false,unavailable:true};
      }) : {items:[],more:false,unavailable:false},
    shows('observations') ? addDisplayConversions(DB,data.metrics,locals.settings.displayCurrency) : data.metrics,
    shows('monthOutlook') ? loadDashboardCostComparison(DB,{now,connections:data.connections,includeBreakdown:breakdownRequested}).catch(() => {
      console.warn('dashboard_comparison_unavailable');
      return null;
    }) : null,
    shows('resourceOutlook') ? loadDashboardResourceOutlook(DB,{now,connections:data.connections,windows}) : emptyDashboardResourceOutlook
  ]);
  const scopedOciWindows = scopedSpend?.providerId === 'oci' && !scopedSpend.project ? scopedSpend.comparison?.windows : undefined;
  const ociSource = scopedOciWindows ? overviewSpendSource('oci',now) : null;
  const fullOciComparison = scopedOciWindows && ociSource
    ? overviewSpendComparisonWindows({...scopedOciWindows.current,to:ociSource.today},ociSource) : null;
  const scopedOciDetails = Boolean(fullOciComparison && scopedOciWindows &&
    fullOciComparison.current.to === scopedOciWindows.current.to &&
    fullOciComparison.previous.to === scopedOciWindows.previous.to);
  return {
    ...data, monthEndForecast, vercelForecastScope, aimlapiForecastScope, costComparison, breakdownRequested, budgetProgress, resourceOutlook,
    balanceSupported:data.connections.some(connection => !findProvider(connection.providerId)?.synthetic &&
      findProvider(connection.providerId)?.capabilities.includes('balance')),
    monthlyCosts, liveConnectionCount:monthlyCosts?.connections ?? connectionCount, quotaLeaders:Object.fromEntries(quotaLeaders),
    attention, attentionExpanded, metrics, layout, filters, scopedMeasurements, projectCosts, scopedSpend, scopedOciDetails, scopedForecast, scopedFixedCosts, scopedBudget, scopedResources, scopedAttention,
    layoutQuery:dashboardLayoutQuery(url,'overview').toString(),
    layoutSaved:url.searchParams.get('layoutSaved') === '1'
  };
};

export const actions: Actions = {
  saveLayout: event => saveDashboardLayout(event,target)
};
