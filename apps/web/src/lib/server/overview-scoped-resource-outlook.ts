import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { connection, type Metric } from './data.ts';
import { dashboardSectionMetricIds } from './dashboard-filters.ts';
import { emptyDashboardResourceOutlook, loadScopedDashboardResourceOutlook, type DashboardResourceOutlook } from './dashboard-resource-outlook.ts';
import { measurementWindow } from './measurement-window.ts';
import type { ScopedQuotaWindowReader } from './overview-scoped-attention.ts';

export interface DashboardResourceScope {
  state:'ready'|'choose_connection'|'no_connection'|'unsupported_scope'|'unsupported_period'|'paused'|'unavailable';
  providerId?:string|null;
  connection?:{id:string;label:string}|null;
  asOf?:string;
  currency?:string|null;
  kinds?:{balance:boolean;allowance:boolean;quotas:boolean};
  observedBalances?:{rows:Metric[];more:boolean}|null;
}

interface ScopedResourceOutlook {
  scope:DashboardResourceScope;
  outlook:DashboardResourceOutlook;
}

export async function loadOverviewScopedResourceOutlook(db:D1Database,filterState:DashboardFilterState,options:{
  now:Date; timeZone:string; authenticated:boolean; readQuotaWindows?:ScopedQuotaWindowReader;
}):Promise<ScopedResourceOutlook|null> {
  if (!options.authenticated || !filterState.active || filterState.invalid) return null;
  const {accounts,filters}=filterState;
  const selected=filters.connection ? accounts.find(account=>account.id===filters.connection)
    : accounts.length===1 ? accounts[0] : undefined;
  const asOf=options.now.toISOString();
  const base={providerId:selected?.providerId ?? filterState.providerId ?? null,
    connection:selected ? {id:selected.id,label:selected.label} : null,asOf,currency:filters.currency ?? null};
  const empty=(state:DashboardResourceScope['state']):ScopedResourceOutlook=>
    ({scope:{...base,state},outlook:emptyDashboardResourceOutlook});
  if (!selected) return empty(accounts.length ? 'choose_connection' : 'no_connection');
  const provider=findProvider(selected.providerId);
  if (!provider || provider.synthetic || filters.project) return empty('unsupported_scope');
  const sectionMetrics=filters.section ? {
    ids:dashboardSectionMetricIds(filters.section,provider.id),other:filters.section==='other'
  } : undefined;
  if (sectionMetrics && !sectionMetrics.other && !sectionMetrics.ids.length) return empty('unsupported_scope');
  const window=measurementWindow(filters.from ?? null,filters.to ?? null,options.timeZone);
  if (!window || window.from && window.from>asOf || window.to && window.to<=asOf) return empty('unsupported_period');

  try {
    const current=await connection(db,selected.id);
    if (!current || current.providerId!==provider.id) return empty('no_connection');
    if (current.status==='paused') return empty('paused');
    const {outlook,observedBalances,kinds}=await loadScopedDashboardResourceOutlook(db,{
      connection:current,now:options.now,authenticated:options.authenticated,readQuotaWindows:options.readQuotaWindows,
      scope:{sectionMetrics,currency:filters.currency,observedFrom:window.from,observedTo:window.to}
    });
    return {outlook,scope:{...base,state:'ready',connection:{id:current.id,label:current.label},observedBalances,kinds}};
  } catch {
    console.warn('dashboard_scoped_resource_outlook_unavailable');
    return empty('unavailable');
  }
}
