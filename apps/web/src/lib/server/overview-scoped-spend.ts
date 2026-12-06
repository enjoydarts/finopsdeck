import { allocateMoney } from '../../../../../packages/pricing/src/index.ts';
import type { DashboardFilterState } from '../dashboard-filters.ts';
import { isCloudflareBudgetMetric } from './cloudflare-cost-evidence.ts';
import { dashboardSectionMetricIds } from './dashboard-filters.ts';
import { loadDailyProjectRules, type DailyCostEvidenceReport } from './daily-cost-evidence.ts';
import {
  overviewSpendComparisonWindows, overviewSpendDateRange, summarizeOverviewSpend, summarizeOverviewSpendComparison,
  type OverviewSpendComparison, type OverviewSpendReport
} from './overview-spend-model.ts';
import { overviewSpendSource, readOverviewSpendEvidence } from './overview-spend-sources.ts';

const dayMs = 86_400_000;

async function projectEvidence(db:D1Database,evidence:DailyCostEvidenceReport,providerId:string,projectId:string) {
  const excluded=new Set<string>();
  if (!evidence.connection || evidence.state!=='ready' || !evidence.rows.length) return {evidence,excluded};
  const rules=await loadDailyProjectRules(db,evidence.connection.id,evidence.rows,providerId==='aimlapi');
  const rows=evidence.rows.flatMap(row=>{
    const allocations=rules.get(row.chargeEnd);
    try {
      if (allocations) {
        const share=allocateMoney(row,allocations).projects.find(result=>result.projectId===projectId);
        if (share) return [{...row,amount:share.amount}];
      }
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
    }
    excluded.add(row.date);
    return [];
  });
  return {evidence:{...evidence,rows},excluded};
}

/** Summarize saved paid-charge evidence for one connection without reusing the observation table's range or page limit. */
export async function loadOverviewScopedSpend(db:D1Database,filterState:DashboardFilterState,now:Date):Promise<OverviewSpendReport|null> {
  if (!filterState.active || filterState.invalid) return null;
  const {filters,accounts,projects}=filterState;
  const selected=filters.connection ? accounts.find(account=>account.id===filters.connection)
    : accounts.length===1 ? accounts[0] : undefined;
  const providerId=selected?.providerId ?? filterState.providerId ?? null;
  const connection=selected ? {id:selected.id,label:selected.label} : null;
  const project=projects.find(candidate=>candidate.id===filters.project) ?? null;
  const base:OverviewSpendReport={state:'unavailable',providerId,connection,project,basis:null,window:null,series:[]};
  if (!selected) return {...base,state:accounts.length ? 'choose_connection' : 'no_connection'};
  const productSection=filters.section && filters.section!=='billing' ? filters.section : null;
  const productMetrics=productSection && selected.providerId==='cloudflare'
    ? dashboardSectionMetricIds(productSection,'cloudflare').filter(isCloudflareBudgetMetric) : [];
  const [productMetricId]=productMetrics.length===1 ? productMetrics : [];
  if (productSection && !productMetricId) return {...base,state:'unsupported_section'};
  const source=overviewSpendSource(selected.providerId,now);
  if (!source) return {...base,state:'unsupported_source'};
  const range=overviewSpendDateRange(filters,source);
  const scoped={...base,basis:source.basis,window:range.window,...(productMetricId && {productMetricId})};
  if (range.state!=='ready') return {...scoped,state:range.state};

  const {window,readyEnd}=range;
  const {from,to}=window;
  const provider=selected.providerId;
  const inclusiveEnd=Date.parse(to);
  const next=new Date(inclusiveEnd+dayMs).toISOString().slice(0,10);
  const end=next<readyEnd ? next : readyEnd;
  if (from>=end) {
    const start=Date.parse(from);
    const pendingDates=Array.from({length:(inclusiveEnd-start)/dayMs+1},(_,index)=>
      new Date(start+index*dayMs).toISOString().slice(0,10));
    return {...scoped,state:'no_complete_days',pendingDates};
  }
  const windows=overviewSpendComparisonWindows(window,source);
  const readEvidence=(previousRange?:{start:string;end:string})=>
    readOverviewSpendEvidence(db,provider,selected.id,{start:from,end},now,{productMetricId,previousRange});

  async function spendReport(evidence:DailyCostEvidenceReport):Promise<OverviewSpendReport> {
    // Keep provider receipt ranking and scope resolution ahead of native currency and project filters.
    const filtered=filters.currency ? {...evidence,rows:evidence.rows.filter(row=>row.currency===filters.currency)} : evidence;
    const allocation=project ? await projectEvidence(db,filtered,provider,project.id) : null;
    const readings=allocation?.evidence ?? filtered;
    const current=summarizeOverviewSpend(window,readyEnd,
      {...readings,currencies:evidence.currentCurrencies ?? evidence.currencies},filters.currency);
    let comparison:OverviewSpendComparison|undefined;
    if (windows && evidence.previousCurrencies) {
      const currencies=new Set(current.series.map(({currency})=>currency));
      const previous=summarizeOverviewSpend(windows.previous,readyEnd,{
        ...readings,currencies:evidence.previousCurrencies.filter(currency=>currencies.has(currency)),
        rows:readings.rows.filter(row=>currencies.has(row.currency))
      });
      comparison=current.state==='too_many'
        ? {windows,state:'unavailable',reason:'too_many',series:[]}
        : summarizeOverviewSpendComparison(windows,current.series,previous.series,evidence.previousCurrencies);
    }
    const allocationGapDays=allocation && [...allocation.excluded].filter(date=>date>=from && date<end).length;
    return {...scoped,...current,...(allocationGapDays && {allocationGapDays}),...(comparison && {comparison})};
  }

  let comparison:OverviewSpendComparison|undefined;
  if (windows) {
    try {
      const joint=await readEvidence({start:windows.previous.from,end:windows.previous.to});
      const sameConnection=joint?.state==='ready' && joint.connection.id===selected.id;
      if (sameConnection && joint.currentCurrencies && joint.previousCurrencies) return await spendReport(joint);
      const reason=joint?.state==='too_many' ? 'too_many'
        : joint?.state==='ambiguous_scope' || joint?.state==='ready' && !sameConnection ? 'ambiguous_scope'
          : 'source_unavailable';
      comparison={windows,state:'unavailable',reason,series:[]};
    } catch {
      comparison={windows,state:'unavailable',reason:'source_unavailable',series:[]};
    }
  }

  // Retry the current range alone when shared receipt or allocation evidence is unavailable.
  const scopedResult={...scoped,...(comparison && {comparison})};
  try {
    const evidence=await readEvidence();
    if (!evidence) return scopedResult;
    if (evidence.state!=='ready') return {...scopedResult,state:evidence.state};
    if (evidence.connection.id!==selected.id) return {...scopedResult,state:'ambiguous_scope'};
    return {...await spendReport(evidence),...(comparison && {comparison})};
  } catch {
    console.warn('dashboard_scoped_spend_unavailable');
    return scopedResult;
  }
}
