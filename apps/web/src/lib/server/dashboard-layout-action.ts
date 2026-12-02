import { fail, isHttpError, redirect, type RequestEvent } from '@sveltejs/kit';
import { parseDashboardLayoutForm, type DashboardLayoutKind, type DashboardLayoutTarget } from '../dashboard-layout';
import { dashboardFilterQuery, readDashboardFilters } from '../dashboard-filters';
import { writeDashboardLayout } from './dashboard-layouts';
import { readForm } from './forms';

const filters = {
  overview: ['attention','breakdown'],
  provider: ['page']
} as const;

export function dashboardLayoutQuery(url: URL, kind: DashboardLayoutKind) {
  const query = dashboardFilterQuery(readDashboardFilters(url.searchParams).filters);
  for (const key of filters[kind]) {
    const [value,...extras] = url.searchParams.getAll(key);
    if (value && value.length <= 512 && !extras.length && (kind === 'provider' || value === 'all')) query.set(key,value);
  }
  return query;
}

export async function saveDashboardLayout({ locals, request, url }: Pick<RequestEvent,'locals'|'request'|'url'>,
  target: DashboardLayoutTarget) {
  let body: FormData;
  try {
    body = await readForm(request,locals.locale,4096);
  } catch (cause) {
    if (isHttpError(cause) && [400,413,415].includes(cause.status)) {
      return fail(cause.status,{layoutError:'invalid' as const});
    }
    throw cause;
  }
  const draft = parseDashboardLayoutForm(target.kind,body);
  if (!draft) return fail(400,{layoutError:'invalid' as const});
  if (!await writeDashboardLayout(locals.env.DB,target,draft.revision,draft.widgets)) {
    return fail(409,{layoutError:'conflict' as const});
  }
  const query = dashboardLayoutQuery(url,target.kind);
  query.set('layoutSaved','1');
  const path = target.kind === 'overview' ? '/' : '/dashboards/' + encodeURIComponent(target.providerId);
  redirect(303,path + '?' + query + '#dashboard-layout-editor');
}
