import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { findProvider, findProviderDashboard } from '$lib/providers';
import { providerConnections } from '$lib/server/data';
import { measurementWindow } from '$lib/server/measurement-window';
import { loadDashboardSeries } from '$lib/server/provider-dashboard';
import type { PageServerLoad } from './$types';

function todayIn(timeZone: string) {
  const format = new Intl.DateTimeFormat('en',{
    calendar:'iso8601',numberingSystem:'latn',timeZone,year:'numeric',month:'2-digit',day:'2-digit'
  });
  const parts = new Map(format.formatToParts().map(({type,value}) => [type,value]));
  return [parts.get('year'),parts.get('month'),parts.get('day')].join('-');
}

export const load: PageServerLoad = async ({locals,params,url}) => {
  const provider = findProvider(params.provider);
  const definition = findProviderDashboard(params.provider);
  if (!provider || !definition) error(404,t(locals.locale,'error.notFound'));

  const db = locals.env.DB;
  const connections = await providerConnections(db,provider.id);
  const requested = url.searchParams.get('connection');
  const selected = requested ? connections.find(connection => connection.id === requested) : connections[0];
  if (requested && !selected) error(404,t(locals.locale,'error.connectionNotFound'));

  const resource = url.searchParams.get('resource');
  let resourceName: string | null = null;
  if (resource !== null) {
    if (!selected || !resource || resource.length > 512) error(404,t(locals.locale,'providerDashboard.resourceMissing'));
    const scoped = await db.prepare(`SELECT COALESCE((SELECT name FROM collection_resources
        WHERE connection_id = ?1 AND resource_id = ?2),?2) AS name
      WHERE EXISTS (SELECT 1 FROM collection_resources WHERE connection_id = ?1 AND resource_id = ?2)
        OR EXISTS (SELECT 1 FROM observations WHERE connection_id = ?1 AND resource_id = ?2 AND coverage = 'resource')
        OR EXISTS (SELECT 1 FROM metric_current WHERE connection_id = ?1 AND resource_id = ?2 AND coverage = 'resource')`)
      .bind(selected.id,resource).first<{name:string}>();
    if (!scoped) error(404,t(locals.locale,'providerDashboard.resourceMissing'));
    resourceName = scoped.name;
  }

  const timeZone = locals.settings.timeZone;
  const today = todayIn(timeZone);
  const fromDate = url.searchParams.get('from') || new Date(Date.parse(today) - 29 * 86_400_000).toISOString().slice(0,10);
  const toDate = url.searchParams.get('to') || today;
  const window = measurementWindow(fromDate,toDate,timeZone);
  const invalidRange = !window?.from || !window.to;
  const requestedSection = url.searchParams.get('section');
  const sections = definition.sections.map(({id,label}) => ({id,label}));
  const unregisteredSection = 'other' as const;
  sections.push({id:unregisteredSection,label:unregisteredSection});
  const section = sections.find(group => group.id === requestedSection)?.id;
  const pageText = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(pageText) ? Number(pageText) : 1;
  const available = selected && window?.from && window.to ? await loadDashboardSeries(db,{
    connectionId:selected.id,resourceId:resource ?? undefined,sections:definition.sections,section,
    interval:{from:window.from,to:window.to,fromDate,toDate},page
  }) : {series:[],hasNext:false};
  const shown = new Set(available.series.map(series => series.section));
  const groups = sections.filter(group => shown.has(group.id)).map(group => ({
    ...group,series:available.series.filter(series => series.section === group.id)
  }));
  return {
    providerId:provider.id,connections,selected,resource,resourceName,sections,section,groups,
    fromDate,toDate,invalidRange,page,hasNext:available.hasNext
  };
};
