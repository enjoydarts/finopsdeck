import { findProvider, providerCatalog } from '../../../../../packages/providers/src/catalog.ts';
import { findProviderDashboard } from '../../../../../packages/providers/src/dashboard.ts';
import { readDashboardFilters, type DashboardFilterState } from '../dashboard-filters.ts';
import { connectionLimit } from './connection-limit.ts';

type Account = DashboardFilterState['accounts'][number];
type Project = DashboardFilterState['projects'][number];
type Section = DashboardFilterState['sections'][number];
const categoryCache = new Map<string,readonly string[]>();
const other = 'other' as const;
const sharedSections = ['billing','balance','usage','resources','limits'] as const;

function sectionsOf(providerId: string) {
  return findProviderDashboard(providerId)?.sections ?? [];
}

export function dashboardSectionMetricIds(section: string, providerId?: string): readonly string[] {
  const key = `${providerId ?? ''}:${section}`;
  const cached = categoryCache.get(key);
  if (cached) return cached;
  const providers = providerId ? [providerId] : providerCatalog.filter(provider => !provider.synthetic).map(provider => provider.id);
  const ids = [...new Set(providers.flatMap(id => sectionsOf(id).flatMap(group =>
    (section === 'other' || group.id === section) ? group.metrics.map(metric => metric.id) : [])))];
  categoryCache.set(key,ids);
  return ids;
}

export async function loadDashboardFilterState(db: D1Database, params: URLSearchParams, options: {
  providerId?: string;
  connections?: readonly Account[];
} = {}): Promise<DashboardFilterState> {
  const {filters,invalid:malformed} = readDashboardFilters(params);
  const requestedProvider = filters.provider && findProvider(filters.provider);
  const providerId = options.providerId ?? (requestedProvider && !requestedProvider.synthetic ? requestedProvider.id : undefined);
  const [available, projects] = await Promise.all([
    options.connections ?? db.prepare(`SELECT id,label,provider_id AS providerId FROM connections
      WHERE provider_id <> 'fixture' ORDER BY label COLLATE NOCASE,id LIMIT ${connectionLimit}`)
      .all<Account>().then(result => result.results),
    db.prepare('SELECT id,name FROM projects ORDER BY name COLLATE NOCASE,id').all<Project>().then(result => result.results)
  ]);
  const accounts = available.filter(account => (!providerId || account.providerId === providerId) &&
    (options.providerId === 'fixture' || !findProvider(account.providerId)?.synthetic))
    .map(({id,label,providerId})=>({id,label,providerId}));
  const selected = accounts.find(account => account.id === filters.connection);
  const providerIds = providerId ? [providerId] : [...new Set(accounts.map(account => account.providerId))];
  const sections = new Map<string,Section>();
  for (const id of providerIds) {
    for (const {id:sectionId,label} of sectionsOf(id)) {
      const shared = sharedSections.find(id => id === sectionId);
      sections.set(sectionId,{id:sectionId,label:providerId ? label : shared ?? label});
    }
  }
  sections.set(other,{id:other,label:other});
  // A portable category may legitimately have no observations on this provider.
  if (filters.section && !sections.has(filters.section)) {
    const matching = providerCatalog.flatMap(provider => sectionsOf(provider.id))
      .find(section => section.id === filters.section);
    if (matching) sections.set(matching.id,{id:matching.id,label:matching.label});
  }
  const invalid = malformed || Boolean(
    filters.provider && (!requestedProvider || requestedProvider.synthetic || filters.provider !== providerId) ||
    filters.connection && !selected || filters.section && !sections.has(filters.section) ||
    filters.project && !projects.some(project => project.id === filters.project)
  );
  return {filters,invalid,active:invalid || Object.keys(filters).length > 0,accounts,projects,sections:[...sections.values()],providerId};
}
