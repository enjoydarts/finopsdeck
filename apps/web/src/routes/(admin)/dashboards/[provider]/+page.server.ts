import { error, fail, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { t } from '$lib/i18n';
import { findProvider, findProviderContract, findProviderDashboard } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { measurementWindow } from '$lib/server/measurement-window';
import { loadDashboardSeries, loadProviderDashboardResources, usesChartPagedResources, type DashboardResource } from '$lib/server/provider-dashboard';
import { loadProviderSpend } from '$lib/server/provider-spend';
import { loadOciIncidentResource } from '$lib/server/oci-cost-dimension-incidents';
import { defaultDashboardLayout } from '$lib/dashboard-layout';
import { loadDashboardLayout } from '$lib/server/dashboard-layouts';
import { dashboardLayoutQuery, saveDashboardLayout } from '$lib/server/dashboard-layout-action';
import { openaiSnapshotDays } from '../../../../../../../packages/providers/openai/collection.ts';
import type { Actions, PageServerLoad } from './$types';

const dayMs = 86_400_000;
function showSpendEvidence(url: URL) {
  return url.searchParams.get('evidence') === 'spend' &&
    !url.searchParams.has('resource') && !url.searchParams.has('dimensionIncident');
}

function providerLayoutEditable(url: URL) {
  return !showSpendEvidence(url) && !url.searchParams.has('resource') && !url.searchParams.has('dimensionIncident');
}

function dateIn(timeZone: string, date: Date) {
  const format = new Intl.DateTimeFormat('en',{
    calendar:'iso8601',numberingSystem:'latn',timeZone,year:'numeric',month:'2-digit',day:'2-digit'
  });
  const parts = new Map(format.formatToParts(date).map(({type,value}) => [type,value]));
  return [parts.get('year'),parts.get('month'),parts.get('day')].join('-');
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
  const scopedConnections = selected ? [selected] : connections;
  const pageResources = resource === null && usesChartPagedResources(provider.id);
  const chartsVisible = shown.has('providerCharts');
  const resourceSpendPaged = pageResources && !chartsVisible && shown.has('resourceSpend');
  const readsSpend = shown.has('providerSpend') || (shown.has('resourceSpend') && resource === null);
  const needsResources = chartsVisible || readsSpend;
  const [inventory,spend] = await Promise.all([
    pageResources || !needsResources ? [] : loadProviderDashboardResources(db,provider.id,scopedConnections,resource ?? undefined),
    loadProviderSpend(db,provider.id,readsSpend ? scopedConnections.map(connection=>connection.id) : [],{resourceId:resource ?? undefined})
  ]);
  if (resource !== null && !inventory.some(entry => entry.scope === 'resource')) {
    error(404,t(locals.locale,'providerDashboard.resourceMissing'));
  }
  const resourceName = resource !== null && inventory.length === 1 ? inventory[0]!.resourceName : null;

  const timeZone = locals.settings.timeZone;
  const now = new Date();
  const today = dateIn(timeZone,now);
  const rollingFrom = provider.id === 'openai'
    ? dateIn(timeZone,new Date((Math.floor(now.getTime() / dayMs) - openaiSnapshotDays) * dayMs))
    : new Date(Date.parse(today) - 29 * dayMs).toISOString().slice(0,10);
  // Closed monthly observations are charted at their period start.
  const priorMonth = definition.sections.some(section => section.metrics.some(metric => metric.grain === 'monthly'))
    ? dateIn(timeZone,new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth() - 1,1)))
    : rollingFrom;
  const defaultFrom = priorMonth < rollingFrom ? priorMonth : rollingFrom;
  const fromDate = url.searchParams.get('from') || defaultFrom;
  const toDate = url.searchParams.get('to') || today;
  const window = measurementWindow(fromDate,toDate,timeZone);
  const invalidRange = !window?.from || !window.to;
  const requestedSection = url.searchParams.get('section');
  const billingAvailable = findProviderContract(provider.id)?.capabilities.billing !== 'unknown';
  const sections = definition.sections.filter(({id})=>billingAvailable || id !== 'billing').map(({id,label}) => ({id,label}));
  const unregisteredSection = 'other' as const;
  sections.push({id:unregisteredSection,label:unregisteredSection});
  const section = sections.find(group => group.id === requestedSection)?.id;
  const pageText = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(pageText) ? Number(pageText) : 1;
  const needsSeries = chartsVisible || resourceSpendPaged;
  const available = needsSeries && (pageResources || inventory.length) && window?.from && window.to ? await loadDashboardSeries(db,{
    ...(pageResources ? {providerId:provider.id,connections:scopedConnections,resourcePageOnly:resourceSpendPaged} :
      {resources:inventory,includeCloudflareDailyCosts:provider.id === 'cloudflare' && resource === null}),
    sections:definition.sections,section,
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
  return {
    providerId:provider.id,connections,selected:selected ?? null,resource,dimensionIncident,resourceName,sections,section,groups,resources,spend,
    fromDate,toDate,invalidRange,page:available.page,totalPages:available.totalPages,layout,layoutEditable,resourceSpendPaged,focusedSpend,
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
