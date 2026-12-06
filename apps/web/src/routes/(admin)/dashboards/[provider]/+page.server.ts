import { error, fail, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { t } from '$lib/i18n';
import { findProvider, findProviderContract, findProviderDashboard } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { loadDashboardFilterState } from '$lib/server/dashboard-filters';
import { loadDashboardProjectCosts } from '$lib/server/dashboard-project-costs';
import { measurementWindow } from '$lib/server/measurement-window';
import { loadDashboardSeries, loadProviderDashboardResources, providerDashboardDates, usesChartPagedResources, type DashboardResource } from '$lib/server/provider-dashboard';
import { loadProviderSpend } from '$lib/server/provider-spend';
import { loadOciIncidentResource } from '$lib/server/oci-cost-dimension-incidents';
import { defaultDashboardLayout } from '$lib/dashboard-layout';
import { loadDashboardLayout } from '$lib/server/dashboard-layouts';
import { dashboardLayoutQuery, saveDashboardLayout } from '$lib/server/dashboard-layout-action';
import type { Actions, PageServerLoad } from './$types';

function showSpendEvidence(url: URL) {
  return url.searchParams.get('evidence') === 'spend' &&
    !url.searchParams.has('resource') && !url.searchParams.has('dimensionIncident');
}

function providerLayoutEditable(url: URL) {
  return !showSpendEvidence(url) && !url.searchParams.has('resource') && !url.searchParams.has('dimensionIncident');
}

export const load: PageServerLoad = async ({locals,params,url}) => {
  const provider = findProvider(params.provider);
  const definition = findProviderDashboard(params.provider);
  if (!provider || !definition) error(404,t(locals.locale,'error.notFound'));

  const db = locals.env.DB;
  const editableScope = providerLayoutEditable(url);
  const focusedSpend = showSpendEvidence(url);
  const [connections,layout] = await Promise.all([
    providerConnections(db,provider.id),
    editableScope ? loadDashboardLayout(db,{kind:'provider',providerId:provider.id}) : defaultDashboardLayout('provider')
  ]);
  if (focusedSpend) layout.widgets = layout.widgets.filter(widget=>widget.id === 'providerSpend');
  const layoutEditable = editableScope && connections.length > 0;
  const shown = new Set(layout.widgets.filter(widget=>widget.visible).map(widget=>widget.id));
  const requested = url.searchParams.get('connection');
  const selected = requested ? connections.find(connection => connection.id === requested) : undefined;
  if (requested && !selected) error(404,t(locals.locale,'error.connectionNotFound'));

  let resource = url.searchParams.get('resource');
  if (resource !== null && (!resource || resource.length > 512)) error(404,t(locals.locale,'providerDashboard.resourceMissing'));
  const dimensionIncident = url.searchParams.get('dimensionIncident');
  if (dimensionIncident !== null) {
    const id = z.uuid().safeParse(dimensionIncident);
    if (provider.id !== 'oci' || !selected || resource !== null || !id.success) {
      error(404,t(locals.locale,'providerDashboard.resourceMissing'));
    }
    const evidence = await loadOciIncidentResource(db,id.data.toLowerCase(),selected.id);
    if (!evidence) error(404,t(locals.locale,'providerDashboard.resourceMissing'));
    resource = evidence.resourceId;
  }
  const filterState = await loadDashboardFilterState(db,url.searchParams,{providerId:provider.id,connections});
  const {filters} = filterState;
  const accountView = !filterState.invalid && !filters.project;
  const scopedConnections = selected ? [selected] : connections;
  const pageResources = resource === null && usesChartPagedResources(provider.id);
  const chartsVisible = accountView && shown.has('providerCharts');
  const resourceSpendPaged = accountView && pageResources && !chartsVisible && shown.has('resourceSpend');
  const readsSpend = accountView && (shown.has('providerSpend') || (shown.has('resourceSpend') && resource === null));
  const needsResources = resource !== null || chartsVisible || readsSpend;
  const [inventory,spend] = await Promise.all([
    pageResources || !needsResources ? [] : loadProviderDashboardResources(db,provider.id,scopedConnections,resource ?? undefined),
    loadProviderSpend(db,provider.id,readsSpend ? scopedConnections.map(connection=>connection.id) : [],{resourceId:resource ?? undefined,currency:filters.currency})
  ]);
  if (resource !== null && !inventory.some(entry => entry.scope === 'resource')) {
    error(404,t(locals.locale,'providerDashboard.resourceMissing'));
  }
  const resourceName = resource !== null && inventory.length === 1 ? inventory[0]!.resourceName : null;

  const timeZone = locals.settings.timeZone;
  const now = new Date();
  const monthly = definition.sections.some(section => section.metrics.some(metric => metric.grain === 'monthly'));
  const {fromDate,toDate} = providerDashboardDates(provider.id,monthly,filters,timeZone,now);
  const window = measurementWindow(fromDate,toDate,timeZone);
  const invalidRange = !window?.from || !window.to;
  const billingAvailable = findProviderContract(provider.id)?.capabilities.billing !== 'unknown';
  const sections = filterState.sections.filter(({id}) => billingAvailable || id !== 'billing' || id === filters.section);
  const pageText = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(pageText) ? Number(pageText) : 1;
  const projectCosts = filters.project && !filterState.invalid && resource === null && !focusedSpend
    ? await loadDashboardProjectCosts(db,filterState,url.searchParams,timeZone,now)
    : null;
  const needsSeries = chartsVisible || resourceSpendPaged;
  const available = needsSeries && (pageResources || inventory.length) && window?.from && window.to ? await loadDashboardSeries(db,{
    ...(pageResources ? {providerId:provider.id,connections:scopedConnections,resourcePageOnly:resourceSpendPaged} :
      {resources:inventory,includeCloudflareDailyCosts:provider.id === 'cloudflare' && resource === null}),
    sections:definition.sections,section:filters.section,currency:filters.currency,
    currentMoonshotWallet:provider.id === 'moonshot' && !filters.from && !filters.to,
    interval:{from:window.from,to:window.to,fromDate,toDate},page
  }) : {series:[],page:1,totalPages:0};
  if (available.totalPages && available.page !== page) {
    const query = new URLSearchParams(url.searchParams);
    query.set('page',String(available.page));
    redirect(302,url.pathname + '?' + query);
  }
  const chartsByScope = Map.groupBy(available.series,row => row.groupOrder);
  const resources = pageResources ? [...chartsByScope.values()].map(([row]): DashboardResource => {
    const {connectionId,coverage:scope,resourceName,resourceId} = row!;
    return {
      connectionId,connectionIds:[connectionId],scope,
      resourceId:scope === 'account' ? '' : resourceId,
      resourceName:scope === 'account' ? scopedConnections.find(connection => connection.id === connectionId)!.label : resourceName ?? resourceId
    };
  }) : inventory;
  const groups = (chartsVisible ? resources : []).flatMap(entry => {
    const series = available.series.filter(row => row.connectionId === entry.connectionId && row.coverage === entry.scope &&
      (entry.scope === 'account' || row.resourceId === entry.resourceId));
    return series.length ? [{connectionId:entry.connectionId,resourceId:entry.resourceId,
      resourceName:entry.resourceName,scope:entry.scope,series}] : [];
  });
  const billingConnection = provider.id === 'cloudflare' && accountView && resource === null &&
    locals.member && locals.member.role !== 'viewer'
    ? selected ?? (connections.length === 1 ? connections[0] : undefined) : undefined;
  return {
    providerId:provider.id,connections,selected:selected ?? null,resource,dimensionIncident,resourceName,groups,resources,spend,
    cloudflareBillingConnectionId:billingConnection && billingConnection.status !== 'paused' ? billingConnection.id : null,
    filterState:{...filterState,sections},projectCosts,fromDate,toDate,invalidRange,page:available.page,totalPages:available.totalPages,layout,layoutEditable,resourceSpendPaged,focusedSpend,
    layoutQuery:layoutEditable ? dashboardLayoutQuery(url,'provider').toString() : '',
    layoutSaved:layoutEditable && url.searchParams.get('layoutSaved') === '1'
  };
};

export const actions: Actions = {
  saveLayout: async event => {
    const {locals,params,url} = event;
    const provider = findProvider(params.provider);
    if (!provider || !findProviderDashboard(provider.id)) error(404,t(locals.locale,'error.notFound'));
    if (!providerLayoutEditable(url)) return fail(400,{layoutError:'invalid' as const});
    const connectionId = url.searchParams.get('connection') || null;
    const connection = await locals.env.DB.prepare(`
      SELECT 1 FROM connections WHERE provider_id = ?1 AND (?2 IS NULL OR id = ?2) LIMIT 1
    `).bind(provider.id,connectionId).first();
    if (!connection && connectionId) error(404,t(locals.locale,'error.connectionNotFound'));
    if (!connection) return fail(400,{layoutError:'invalid' as const});
    return saveDashboardLayout(event,{kind:'provider',providerId:provider.id});
  }
};
