import { previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { loadAimlapiPostedCostEvidence } from './aimlapi-cost-evidence.ts';
import { loadCloudflareCostEvidence } from './cloudflare-cost-evidence.ts';
import { connectionLimit } from './connection-limit.ts';
import { loadDailyCostEvidence, type DailyCostEvidenceReport } from './daily-cost-evidence.ts';
import { loadGitHubOverviewCostEvidence } from './github-cost-comparison.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';
import { isOpenRouterLedgerAmount, openRouterDayJoins, openRouterMatchedAmount } from './openrouter-activity-evidence.ts';
import type { ScheduledReportWindow } from './scheduled-reports.ts';
import { loadVercelCostEvidence } from './vercel-cost-evidence.ts';

const dayMs = 86_400_000;
const maxDays = 32; // A monthly cadence can cross an extra native midnight when time zones change offset.
const providers = ['openai','openrouter','vercel','cloudflare','github','moonshot','aimlapi'] as const;
type Provider = typeof providers[number];
type Boundaries = Pick<ScheduledReportWindow,'startAt'|'endAt'>;
interface NativeWindow {
  startDate:string;
  endDate:string;
  timeZone:'UTC'|'America/Los_Angeles'|'Asia/Shanghai';
  days:number;
}
export interface AdditionalScheduledCostEvidence {
  provider:Provider;
  window:NativeWindow;
  evidence:DailyCostEvidenceReport|null;
}

function nativeWindow({startAt,endAt}:Boundaries,timeZone:NativeWindow['timeZone']):NativeWindow {
  // The charge dates closing in (startAt,endAt] form [nativeDate(startAt),nativeDate(endAt)).
  // A Pacific midnight always has the same UTC date label as the Pacific date it opens.
  const date = (at:string) => {
    if (timeZone==='America/Los_Angeles') return previousPacificDay(at).periodEnd.slice(0,10);
    // The Kimi daily-bill API defines its reporting calendar at UTC+08:00.
    const offset = timeZone==='Asia/Shanghai' ? 8*3_600_000 : 0;
    return new Date(Date.parse(at)+offset).toISOString().slice(0,10);
  };
  const startDate=date(startAt),endDate=date(endAt);
  return {startDate,endDate,timeZone,days:(Date.parse(endDate)-Date.parse(startDate))/dayMs};
}

async function openRouterEvidence(db:D1Database,window:NativeWindow,asOf:string):Promise<DailyCostEvidenceReport> {
  // Recheck account scope and prove each day's Activity receipt, amount and withdrawal in one read.
  const {results} = await db.prepare(`WITH RECURSIVE accounts AS (
      SELECT id,label FROM connections WHERE provider_id='openrouter' LIMIT 2
    ), scope AS (SELECT count(*) AS connections,min(id) AS id FROM accounts),
    days(date) AS (SELECT ?1 WHERE ?1<?2 UNION ALL SELECT date(date,'+1 day') FROM days
      WHERE date(date,'+1 day')<?2 LIMIT ${maxDays})
    SELECT s.connections,a.id,a.label,d.date,m.charge_period_start AS chargeStart,m.charge_period_end AS chargeEnd,
      m.source_record_key AS sourceRecordKey,
      CASE WHEN length(CAST(r.observed_at AS BLOB))=24 AND r.observed_at BETWEEN m.charge_period_end AND ?3 THEN r.observed_at END AS observedAt,
      CASE WHEN length(CAST(m.reported_cost AS BLOB))<=228 THEN ${openRouterMatchedAmount('d.date')} END AS amount
    FROM scope s LEFT JOIN accounts a ON s.connections=1 AND a.id=s.id
    LEFT JOIN days d ON s.connections=1
    ${openRouterDayJoins('a.id','d.date','?3')}
    ORDER BY d.date`).bind(window.startDate,window.endDate,asOf).all<{
      connections:number;id:string|null;label:string|null;date:string|null;chargeStart:string|null;chargeEnd:string|null;
      sourceRecordKey:string|null;observedAt:string|null;amount:string|null;
    }>();
  const {connections,id,label}=results[0]!;
  if (connections!==1 || id===null || label===null) {
    return {state:connections ? 'ambiguous_scope' : 'no_connection',connection:null,currencies:[],rows:[]};
  }
  const rows=results.flatMap(({date,chargeStart,chargeEnd,sourceRecordKey,observedAt,amount})=>
    date && chargeStart && chargeEnd && sourceRecordKey && observedAt && amount!==null && isOpenRouterLedgerAmount(amount,observedAt)
      ? [{date,chargeStart,chargeEnd,sourceRecordKey,observedAt,amount,currency:'USD',projects:[]}] : []);
  return {state:'ready',connection:{id,label},currencies:['USD'],rows};
}

async function readProvider(db:D1Database,provider:Provider,window:NativeWindow,observedThrough:string) {
  if (!(window.days>0 && window.days<=maxDays)) return null;
  const start=window.startDate,end=window.endDate;
  const range={start,end,observedThrough};
  if (provider==='cloudflare') {
    return loadCloudflareCostEvidence(db,{...range,rejectConflictingPeers:true,requireAdjustmentProvenance:true,allowOversizedGaps:true});
  }
  if (provider==='github') return loadGitHubOverviewCostEvidence(db,range);
  if (provider==='moonshot') return loadMoonshotCostEvidence(db,range);
  if (provider==='vercel') return loadVercelCostEvidence(db,{start,end},observedThrough);
  if (provider==='openrouter') return openRouterEvidence(db,window,observedThrough);
  if (provider==='aimlapi') return loadAimlapiPostedCostEvidence(db,start,end,observedThrough);
  const evidence=await loadDailyCostEvidence(db,{provider,start,end,observedThrough,canonicalObservedAt:true,limitReportedAmount:true});
  const lag=utcDailyReportedCostSources.openai.maturityDays*dayMs;
  const asOf=Date.parse(observedThrough);
  const rows=evidence.rows.filter(row=>{
    const acquired=Date.parse(row.observedAt);
    return /^-?\d+(?:\.\d+)?$/.test(row.amount) && acquired>=Date.parse(row.chargeEnd)+lag && acquired<=asOf;
  });
  return {...evidence,rows};
}

export async function loadAdditionalScheduledCostEvidence(db:D1Database,boundaries:Boundaries,observedThrough:string):
Promise<AdditionalScheduledCostEvidence[]> {
  // Connection creation enforces a workspace-wide limit. Bound this single inventory scan even for imported data.
  const {results}=await db.prepare(`SELECT provider_id AS provider FROM connections LIMIT ${connectionLimit+1}`).all<{provider:string}>();
  if (results.length>connectionLimit) throw new RangeError('connection_limit_exceeded');
  const existing=new Set(results.map(row=>row.provider));
  const through=new Date(observedThrough).toISOString();
  return Promise.all(providers.filter(provider=>existing.has(provider)).map(async provider=>{
    const window=nativeWindow(boundaries,provider==='vercel' ? 'America/Los_Angeles' : provider==='moonshot' ? 'Asia/Shanghai' : 'UTC');
    try {
      const evidence=await readProvider(db,provider,window,through);
      return {provider,window,evidence};
    } catch {
      return {provider,window,evidence:null};
    }
  }));
}
