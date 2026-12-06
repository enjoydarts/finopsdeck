import { instant } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { findProvider } from '../../../../../packages/providers/src/catalog.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { loadDashboardAttention, type AttentionItem } from './dashboard-attention.ts';
import { loadScopedAttentionRenewals } from './dashboard-attention-renewals.ts';
import { dashboardSectionMetricIds } from './dashboard-filters.ts';
import { connection, type Connection } from './data.ts';
import { measurementWindow } from './measurement-window.ts';
import { listQuotaWindows } from './quota-windows.ts';

export type ScopedQuotaWindowReader = (options:Parameters<typeof listQuotaWindows>[1])=>ReturnType<typeof listQuotaWindows>;

export interface OverviewScopedAttention {
  items: AttentionItem[];
  more: boolean;
  state: 'ready'|'choose_connection'|'renewals_only'|'no_connection'|'unavailable';
  connection: {id:string;label:string} | null;
  limited?: true;
}

export function requestScopedQuotaReader(db:D1Database):ScopedQuotaWindowReader {
  const reads = new Map<string,ReturnType<typeof listQuotaWindows>>();
  return options => {
    const {authenticated,connectionId,scopeId,asOf,currency,sectionMetrics,observedFrom,observedTo,onlyIncluded} = options;
    const section = sectionMetrics ? [[...new Set(sectionMetrics.ids)].sort(),sectionMetrics.other] : null;
    const key = JSON.stringify([authenticated,connectionId,scopeId,asOf,currency,section,observedFrom,observedTo,onlyIncluded]);
    let result = reads.get(key);
    if (!result) {
      result = listQuotaWindows(db,options);
      reads.set(key,result);
    }
    return result;
  };
}

function createdAfter(connection: Connection, asOf: string) {
  try { return instant(connection.createdAt) > asOf; } catch { return false; }
}

export async function loadOverviewScopedAttention(db:D1Database,filterState:DashboardFilterState,options:{
  now:Date; timeZone:string; authenticated:boolean; expanded?:boolean; readQuotaWindows?:ScopedQuotaWindowReader;
}):Promise<OverviewScopedAttention|null> {
  if (!options.authenticated || !filterState.active || filterState.invalid) return null;
  const {filters,accounts} = filterState;
  const selected = filters.connection ? accounts.find(account=>account.id===filters.connection)
    : accounts.length===1 ? accounts[0] : undefined;
  const scopedConnection = selected ? {id:selected.id,label:selected.label} : null;
  const unavailable:OverviewScopedAttention = {state:'unavailable',items:[],more:false,connection:scopedConnection};
  const {now,expanded} = options;
  const asOf = now.toISOString();
  try {
    const bounds = measurementWindow(filters.from ?? null,filters.to ?? null,options.timeZone);
    if (!bounds) return null;
    const provider = selected && !filters.project && findProvider(selected.providerId);
    let current: Connection | null = null;
    if (provider && !provider.synthetic) {
      const row = await connection(db,selected!.id);
      if (row?.id===selected!.id && row.providerId===provider.id && row.status!=='paused' && !createdAfter(row,asOf) &&
        provider.jobs.some(job=>job.id==='snapshot')) current = row;
    }
    const sectionMetrics = filters.section && current ? {
      ids:dashboardSectionMetricIds(filters.section,current.providerId),other:filters.section==='other'
    } : undefined;
    const scope = {currency:filters.currency,sectionMetrics,observedFrom:bounds.from,observedTo:bounds.to,
      from:filters.from,to:filters.to};
    const readQuotaWindows = options.readQuotaWindows ?? (args=>listQuotaWindows(db,args));
    let quotaUnavailable = false;
    const windows = current ? await readQuotaWindows({
      ...scope,authenticated:true,connectionId:current.id,asOf,onlyIncluded:true
    }).catch(() => {
      quotaUnavailable = true;
      console.warn('dashboard_scoped_attention_quotas_unavailable');
      return [];
    }) : [];
    const readRenewals = !filters.section || filters.section==='billing' ? (limit:number)=>
      loadScopedAttentionRenewals(db,{now,limit,connectionId:filters.connection,providerId:filters.provider,
        projectId:filters.project,currency:filters.currency,from:filters.from,to:filters.to})
      : undefined;
    const report = await loadDashboardAttention(db,{connections:current ? [current] : [],windows,now,expanded,scope,readRenewals});
    const state = quotaUnavailable ? 'unavailable' : filters.project ? 'renewals_only' : current ? 'ready'
      : !selected && accounts.length ? 'choose_connection' : 'no_connection';
    return {state,connection:current ? {id:current.id,label:current.label} : scopedConnection,
      items:report.items,more:report.more,...(report.unavailable && {limited:true})};
  } catch {
    console.warn('dashboard_scoped_attention_unavailable');
    return unavailable;
  }
}
