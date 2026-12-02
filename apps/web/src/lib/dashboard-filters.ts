import type { DashboardSectionLabel } from '../../../../packages/providers/src/public.ts';

const keys = ['from','to','connection','section','project','currency','provider'] as const;
type FilterKey = typeof keys[number];
export type DashboardFilters = Partial<Record<FilterKey,string>>;

export interface DashboardFilterState {
  filters: DashboardFilters;
  invalid: boolean;
  active: boolean;
  accounts: {id:string;label:string;providerId:string}[];
  projects: {id:string;name:string}[];
  sections: {id:string;label:DashboardSectionLabel}[];
  providerId?: string;
}

function filterValue(key: FilterKey, value: string): string | null {
  if (value.trim() !== value) return null;
  if (key === 'from' || key === 'to') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || /^(0000|9999)-/.test(value)) return null;
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0,10) === value ? value : null;
  }
  if (key === 'currency') return /^[a-zA-Z]{3}$/.test(value) ? value.toUpperCase() : null;
  if (key === 'provider' || key === 'section') return /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;
  return /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : null;
}

export function readDashboardFilters(params: URLSearchParams) {
  const filters: DashboardFilters = {};
  let invalid = false;
  for (const key of keys) {
    const [raw,...more] = params.getAll(key);
    if (more.length) {
      invalid = true;
    } else if (raw) {
      const value = filterValue(key,raw);
      if (value === null) invalid = true;
      else filters[key] = value;
    }
  }
  if (filters.from && filters.to && filters.from > filters.to) invalid = true;
  return {filters,invalid};
}

export function dashboardFilterQuery(filters: DashboardFilters) {
  const query = new URLSearchParams();
  for (const key of keys) {
    const value = filters[key];
    if (value) query.set(key,value);
  }
  return query;
}

export function dashboardFilterHref(path: string, filters: DashboardFilters) {
  const query = dashboardFilterQuery(filters);
  if (!query.size) return path;
  const fragment = path.indexOf('#');
  return fragment === -1 ? path + '?' + query : path.slice(0,fragment) + '?' + query + path.slice(fragment);
}
