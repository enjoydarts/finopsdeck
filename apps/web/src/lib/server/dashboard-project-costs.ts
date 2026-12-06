import { allocateMoney, type Weight } from '../../../../../packages/pricing/src/index.ts';
import { dashboardFilterQuery, type DashboardFilterState } from '../dashboard-filters.ts';
import { dashboardSectionMetricIds } from './dashboard-filters.ts';
import { loadDailyCostEvidence } from './daily-cost-evidence.ts';
import { measurementWindow } from './measurement-window.ts';
import { projectRulesAt, queryProjectCosts } from './project-history.ts';

const day = 86_400_000;
const pageSize = 50;
const dailyProviders = ['anthropic','oci'] as const;
type DailyProvider = typeof dailyProviders[number];
const ledgerMetrics = ['anthropic.daily_cost','oci.daily_cost','oci.daily_resource_cost','oci.daily_service_cost'];
type HistoricalRule = Weight & {projectName:string};
type DailyProjectCost = HistoricalRule & {
  connectionId:string; connectionLabel:string; providerId:DailyProvider; amount:string; original:string;
  currency:string; chargeStart:string; chargeEnd:string; observedAt:string;
};
type Warning = {provider:DailyProvider; reason:'ambiguous_scope'|'too_many'};

export interface DashboardProjectCostReport {
  from:string; to:string; invalidRange:boolean; daily:DailyProjectCost[]; warnings:Warning[];
  snapshots:Awaited<ReturnType<typeof queryProjectCosts>>;
  previous:string | null; next:string | null;
}

async function dailyShares(db: D1Database, provider: DailyProvider, projectId: string,
  range: {start:string;end:string;observedThrough:string}, connectionId?: string, currency?: string
): Promise<{rows:DailyProjectCost[];warnings:Warning[]}> {
  const evidence = await loadDailyCostEvidence(db,{provider,...range,connectionId});
  if (evidence.state !== 'ready') return {rows:[],warnings:evidence.state === 'no_connection' ? [] : [{provider,reason:evidence.state}]};
  const receipts = evidence.rows.filter(row => !currency || row.currency === currency);
  if (!receipts.length) return {rows:[],warnings:[]};
  // A project's share depends only on its basis points. Restrict the lookup to the
  // selected project so a year's report never materializes other projects' rules.
  const ends = [...new Set(receipts.map(row => row.chargeEnd))];
  const {results} = await db.prepare(`
    WITH cutoffs AS (
      SELECT value AS chargeEnd, strftime('%Y-%m-%dT%H:%M:%fZ',value,'-0.001 seconds') AS cutoff FROM json_each(?1)
    )
    SELECT chargeEnd, ${projectRulesAt('?2','cutoffs.cutoff',2,'?3')} AS rules FROM cutoffs
  `).bind(JSON.stringify(ends),evidence.connection.id,projectId).all<{chargeEnd:string;rules:string}>();
  const rules = new Map(results.map(({chargeEnd,rules}) => [chargeEnd,JSON.parse(rules) as HistoricalRule[]]));
  const rows = receipts.flatMap(row => {
    const [rule,duplicate] = rules.get(row.chargeEnd)!;
    if (!rule || duplicate) return [];
    const share = allocateMoney(row,[rule]).projects[0]!;
    return [{...share,projectName:rule.projectName,weightBps:rule.weightBps,
      original:row.amount,connectionId:evidence.connection.id,connectionLabel:evidence.connection.label,
      providerId:provider,chargeStart:row.chargeStart,chargeEnd:row.chargeEnd,observedAt:row.observedAt}];
  });
  return {rows,warnings:[]};
}

export async function loadDashboardProjectCosts(db: D1Database, state: DashboardFilterState, params: URLSearchParams,
  timeZone: string, now = new Date(), options:{preserveDateFilters?:boolean} = {}): Promise<DashboardProjectCostReport | null> {
  const {filters,providerId} = state;
  const {project,connection,currency,section} = filters;
  if (!project || state.invalid) return null;
  const today = new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  const to = filters.to ?? today;
  const from = filters.from ?? new Date(Date.parse(to) - 29 * day).toISOString().slice(0,10);
  const window = measurementWindow(from,to,timeZone);
  const invalidRange = !window?.from || !window.to || Date.parse(to) - Date.parse(from) >= 366 * day;
  const report: DashboardProjectCostReport = {from,to,invalidRange,daily:[],snapshots:[],warnings:[],previous:null,next:null};
  if (invalidRange || !window?.from || !window.to) return report;
  const pageText = params.get('projectPage') ?? '';
  const page = /^[1-9]\d{0,5}$/.test(pageText) ? Number(pageText) : 1;
  const offset = (page - 1) * pageSize;
  const metricIds = section ? dashboardSectionMetricIds(section,providerId) : undefined;
  const accounts = state.accounts.filter(account => (!providerId || account.providerId === providerId) &&
    (!connection || account.id === connection));
  const sources = dailyProviders.filter(provider => accounts.some(account => account.providerId === provider) &&
    (!metricIds || (metricIds.includes(provider + '.daily_cost') !== (section === 'other'))));
  const end = new Date(Date.parse(to) + day).toISOString().slice(0,10);
  const reports = await Promise.all(sources.map(provider =>
    dailyShares(db,provider,project,{start:from,end,observedThrough:now.toISOString()},connection,currency)));
  report.warnings = reports.flatMap(item => item.warnings);
  const daily = reports.flatMap(item => item.rows).sort((a,b) => b.chargeStart.localeCompare(a.chargeStart) ||
    a.providerId.localeCompare(b.providerId) || a.currency.localeCompare(b.currency));
  report.daily = daily.slice(offset,offset + pageSize);
  // Page the two sources in a fixed order, taking just one lookahead row from the second.
  const limit = pageSize + 1 - report.daily.length;
  const snapshots = offset + pageSize < daily.length ? [] : await queryProjectCosts(db,project,
    {from:window.from,to:window.to},{offset:Math.max(0,offset - daily.length),limit,connectionId:connection,
      providerId,currency,metricIds,otherSection:section === 'other',excludeMetrics:ledgerMetrics,includeCurrentReports:true});
  report.snapshots = snapshots.slice(0,limit - 1);

  const href = (target: number) => {
    const query = dashboardFilterQuery(options.preserveDateFilters ? filters : {...filters,from,to});
    if (target > 1) query.set('projectPage',String(target));
    return '?' + query + '#dashboard-project-costs';
  };
  if (page > 1) report.previous = href(page - 1);
  if (offset + pageSize < daily.length || snapshots.length === limit) report.next = href(page + 1);
  return report;
}
