import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import type { Money } from '../../../../../packages/pricing/src/index.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { loadFixedCostForecast, type fixedCostStates } from './fixed-cost-forecast.ts';

type FixedCostState = 'ready' | 'empty' | 'choose_connection' | 'unsupported_scope' | 'unsupported_period' |
  'too_many' | 'unavailable';

export interface OverviewScopedFixedCosts {
  state: FixedCostState;
  periodStart: string;
  periodEnd: string;
  timeZone: 'UTC';
  connection: {id:string;label:string} | null;
  project: {id:string;name:string} | null;
  totals: {currency:string;scheduled:Money|null;billed:Money|null;recordedInvoiceBilled?:Money;unresolved:number}[];
  rows: {
    contractId:string;contractName:string;renewalOn:string;state:typeof fixedCostStates[number];
    connectionId:string|null;payable:Money|null;billed:Money|null;recordedInvoice?:true;
  }[];
  more: boolean;
}

const previewLimit = 8;

export async function loadOverviewScopedFixedCosts(db: D1Database, filterState: DashboardFilterState,
  {now,authenticated}: {now:Date;authenticated:boolean}): Promise<OverviewScopedFixedCosts|null> {
  if (!authenticated || !filterState.active || filterState.invalid) return null;
  const {filters,accounts,projects} = filterState;
  const project = filters.project ? projects.find(row=>row.id === filters.project) : undefined;
  // Project-only scopes can include directly assigned manual contracts regardless of the available connections.
  const selectsConnection = !!filters.connection || !!filters.provider || !project;
  const account = filters.connection ? accounts.find(row=>row.id === filters.connection)
    : selectsConnection && accounts.length === 1 ? accounts[0] : undefined;
  const connection = account ? {id:account.id,label:account.label} : null;
  const month = utcCalendarMonth(now.toISOString());
  const periodStart = month.periodStart.slice(0,10);
  const periodEnd = month.periodEnd.slice(0,10);
  const lastDay = new Date(Date.parse(month.periodEnd)-1).toISOString().slice(0,10);
  const empty: OverviewScopedFixedCosts = {state:'unavailable',periodStart,periodEnd,timeZone:'UTC',
    connection,project:project ?? null,rows:[],totals:[],more:false};
  if (filters.project && !project) return null;
  if (filters.section && filters.section !== 'billing') return {...empty,state:'unsupported_scope'};
  if ((filters.from || filters.to) && (filters.from !== periodStart || filters.to !== lastDay)) {
    return {...empty,state:'unsupported_period'};
  }
  if (selectsConnection && !account) return {...empty,state:'choose_connection'};

  try {
    const report = await loadFixedCostForecast(db,now,{connectionId:account?.id,projectId:project?.id,currency:filters.currency});
    if (report.truncated) return {...empty,state:'too_many'};
    if (!report.rows.length) return {...empty,state:'empty'};
    const statesByCurrency = Map.groupBy(report.rows,row=>row.quoted.currency);
    const totals = report.totals.map(({currency,billed,scheduled,recordedInvoiceBilled,unresolved})=>{
      const rows = statesByCurrency.get(currency)!;
      return {currency,unresolved,
        billed: unresolved && !rows.some(row=>row.state === 'billed') ? null : billed,
        scheduled: unresolved && !rows.some(row=>row.state === 'scheduled') ? null : scheduled,
        ...(recordedInvoiceBilled && {recordedInvoiceBilled})};
    });
    const rows = report.rows.slice(0,previewLimit).map(({contractId,contractName,renewalOn,state,connectionId,payable,billed,recordedInvoice})=>
      ({contractId,contractName,renewalOn,state,connectionId,payable:state === 'scheduled' ? payable : null,billed,
        ...(recordedInvoice && {recordedInvoice})}));
    return {...empty,state:'ready',rows,totals:totals.slice(0,previewLimit),
      more:report.rows.length > previewLimit || totals.length > previewLimit};
  } catch {
    console.warn('dashboard_scoped_fixed_costs_unavailable');
    return empty;
  }
}
