import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { isCloudflareBudgetMetric } from './cloudflare-cost-evidence.ts';
import { loadDashboardBudget, type DashboardBudgetReport } from './dashboard-budget.ts';
import { dashboardSectionMetricIds } from './dashboard-filters.ts';
import { measurementWindow } from './measurement-window.ts';
import { moonshotBudgetMonth } from './moonshot-budget-evidence.ts';
import { vercelBudgetMonth } from './vercel-budget-evidence.ts';

export interface DashboardBudgetScope {
  state:'ready'|'choose_connection'|'no_connection'|'unsupported_scope'|'unsupported_period'|
    'missing_currency'|'no_rules'|'waiting'|'unavailable';
  providerId?:string|null;
  connection?:{id:string;label:string}|null;
  reportingPeriod?:{periodStart:string;timeZone:string}|null;
}

interface ScopedBudget {
  scope:DashboardBudgetScope;
  report:DashboardBudgetReport|null;
}

function reportingMonth(providerId:string,now:Date) {
  if (providerId==='vercel') return {...vercelBudgetMonth(now),timeZone:'America/Los_Angeles'};
  if (providerId==='moonshot') return {...moonshotBudgetMonth(now),timeZone:'Asia/Shanghai'};
  return {...utcCalendarMonth(now.toISOString()),timeZone:'UTC'};
}

export async function loadOverviewScopedBudget(
  db:D1Database,filterState:DashboardFilterState,now:Date
):Promise<ScopedBudget|null> {
  if (!filterState.active || filterState.invalid) return null;
  const {accounts,filters}=filterState;
  const selected=filters.connection ? accounts.find(account=>account.id===filters.connection)
    : accounts.length===1 ? accounts[0] : undefined;
  const providerId=selected?.providerId ?? filterState.providerId ?? null;
  const connection=selected ? {id:selected.id,label:selected.label} : null;
  const scope:DashboardBudgetScope={state:'unavailable',providerId,connection};
  const empty=(state:DashboardBudgetScope['state'])=>({scope:{...scope,state},report:null});
  if (!selected) return empty(accounts.length ? 'choose_connection' : 'no_connection');
  if (filters.project) return empty('unsupported_scope');
  const product=filters.section && filters.section!=='billing' ? filters.section : undefined;
  const matches=product && product!=='other' && selected.providerId==='cloudflare'
    ? dashboardSectionMetricIds(product,'cloudflare').filter(isCloudflareBudgetMetric) : [];
  const metricId=matches.length===1 ? matches[0] : undefined;
  if (product && !metricId) return empty('unsupported_scope');

  const {periodStart,periodEnd,timeZone}=reportingMonth(selected.providerId,now);
  scope.reportingPeriod={periodStart,timeZone};
  const bounds=measurementWindow(filters.from ?? null,filters.to ?? null,timeZone);
  if (!bounds || bounds.from && bounds.from!==periodStart ||
    bounds.to && (bounds.to<=periodStart || bounds.to>periodEnd)) return empty('unsupported_period');

  try {
    const report=await loadDashboardBudget(db,{now,scope:{connectionId:selected.id,metricId,
      currency:filters.currency,from:filters.from,to:filters.to}});
    if (report.rows.length) return {scope:{...scope,state:'ready'},report};
    if (report.more) return {scope:{...scope,state:'waiting'},report};
    if (report.scopedEmptyReason==='currency_mismatch') return empty('missing_currency');
    if (report.scopedEmptyReason==='period_mismatch') return empty('unsupported_period');
    return empty('no_rules');
  } catch {
    console.warn('dashboard_scoped_budget_unavailable');
    return empty('unavailable');
  }
}
