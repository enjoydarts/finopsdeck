import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { loadAimlapiCostEvidence, loadAimlapiPostedCostEvidence } from './aimlapi-cost-evidence.ts';
import { loadCloudflareCostEvidence } from './cloudflare-cost-evidence.ts';
import { evidenceWindowCurrencies, loadDailyCostEvidence, loadOciComparisonEvidence, loadOpenAiComparisonEvidence, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { loadGitHubOverviewCostEvidence } from './github-cost-comparison.ts';
import { historyDate } from './history.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';
import { isOpenRouterLedgerAmount, openRouterDayJoins, openRouterMatchedAmount } from './openrouter-activity-evidence.ts';
import { loadVercelCostEvidence } from './vercel-cost-evidence.ts';

const dayMs = 86_400_000;
const maxDays = 62;
const civilDate = (time:number) => new Date(time).toISOString().slice(0,10);
type Range = {start:string;end:string};
type SourceSelection = Range & {connectionId:string;observedThrough:string;exclude?:Range;currentStart?:string};
type OverviewSpendSource = {
  basis:'billed'|'reported';
  timeZone:'UTC'|'America/Los_Angeles'|'Asia/Shanghai';
  today:string;
  readyEnd:string;
};

export function overviewSpendSource(providerId:string,now:Date):OverviewSpendSource|null {
  const time = now.getTime();
  if (!Number.isFinite(time)) return null;
  const utcToday = civilDate(time);
  switch (providerId) {
    case 'vercel': {
      const today = previousPacificDay(now.toISOString()).periodEnd.slice(0,10);
      return {basis:'billed',timeZone:'America/Los_Angeles',today,readyEnd:today};
    }
    case 'moonshot': {
      const today = civilDate(time+8*3_600_000);
      const {reportedDate} = moonshotDailyPeriod(now.toISOString());
      // Publication can lag the Shanghai month boundary. The two labels serve different purposes.
      const readyEnd = civilDate(Date.parse(reportedDate)+dayMs);
      return {basis:'reported',timeZone:'Asia/Shanghai',today,readyEnd};
    }
    case 'cloudflare':
      return {basis:'billed',timeZone:'UTC',today:utcToday,readyEnd:utcToday};
    case 'oci':
    case 'openai': {
      const {maturityDays} = utcDailyReportedCostSources[providerId];
      return {basis:'reported',timeZone:'UTC',today:utcToday,readyEnd:civilDate(time-maturityDays*dayMs)};
    }
    case 'anthropic':
    case 'github':
    case 'openrouter':
    case 'aimlapi':
      return {basis:'reported',timeZone:'UTC',today:utcToday,readyEnd:utcToday};
    default:
      return null;
  }
}

async function readOpenRouterEvidence(db:D1Database,{start,end,connectionId,observedThrough,exclude,currentStart}:SourceSelection):
Promise<DailyCostEvidenceReport> {
  // The Activity receipt, its ledger amount and withdrawals must agree for the selected connection.
  const {results} = await db.prepare(`WITH RECURSIVE
    windows(start,end) AS (VALUES (?1,?5),(?6,?2)),
    days(date,end) AS (SELECT start,end FROM windows WHERE start<end UNION ALL SELECT date(date,'+1 day'),end FROM days
      WHERE date(date,'+1 day')<end LIMIT ${maxDays})
    SELECT a.id,a.label,d.date,m.charge_period_start AS chargeStart,m.charge_period_end AS chargeEnd,
      m.source_record_key AS sourceRecordKey,
      CASE WHEN length(CAST(r.observed_at AS BLOB))=24 AND r.observed_at BETWEEN m.charge_period_end AND ?3 THEN r.observed_at END AS observedAt,
      CASE WHEN length(CAST(m.reported_cost AS BLOB))<=228 THEN ${openRouterMatchedAmount('d.date')} END AS amount,
      CASE WHEN r.observed_at BETWEEN d.date AND ?3 OR w.observed_at IS NOT NULL THEN 'USD' END AS currency
    FROM connections a CROSS JOIN days d
    ${openRouterDayJoins('a.id','d.date','?3')}
    WHERE a.provider_id='openrouter' AND a.id=?4
    ORDER BY d.date`).bind(start,end,observedThrough,connectionId,exclude?.start ?? end,exclude?.end ?? end).all<{
      id:string;label:string;date:string;chargeStart:string|null;chargeEnd:string|null;
      sourceRecordKey:string|null;observedAt:string|null;amount:string|null;currency:string|null;
    }>();
  const account = results[0];
  if (!account) return {state:'no_connection',connection:null,currencies:[],rows:[]};
  const rows = results.flatMap(({date,chargeStart,chargeEnd,sourceRecordKey,observedAt,amount}) =>
    chargeStart && chargeEnd && sourceRecordKey && observedAt && amount!==null && isOpenRouterLedgerAmount(amount,observedAt)
      ? [{date,chargeStart,chargeEnd,sourceRecordKey,observedAt,amount,currency:'USD',projects:[]}] : []);
  return {state:'ready',connection:{id:account.id,label:account.label},currencies:['USD'],rows,
    ...evidenceWindowCurrencies(currentStart,results,{implicitCurrentCurrency:'USD'})};
}

async function readCloudflareEvidence(db:D1Database,selected:SourceSelection,
  productMetricId?:string):Promise<DailyCostEvidenceReport> {
  const includeProduct = productMetricId!==undefined;
  const evidence = await loadCloudflareCostEvidence(db,{...selected,includeServices:includeProduct,
    includeIndependentProducts:includeProduct,rejectConflictingPeers:true,requireAdjustmentProvenance:true,allowOversizedGaps:true,
    witnessedProductMetricId:productMetricId});
  if (!includeProduct || evidence.state!=='ready') return evidence;

  const readings = new Map<string,DailyCostReading>();
  for (const {services,...row} of evidence.rows) {
    const product = services?.find(({id})=>id===productMetricId);
    if (product) readings.set(row.sourceRecordKey,{...row,amount:product.amount});
  }
  // Independent product readings have already passed the selected receipt's payer, date and peer checks.
  // The disjoint partition takes precedence because it also proves explicit signed adjustments.
  for (const {id,currency,date,observedAt,amount} of evidence.products) {
    if (id!==productMetricId || amount===null) continue;
    const sourceRecordKey = JSON.stringify([date,currency,observedAt]);
    if (readings.has(sourceRecordKey)) continue;
    const chargeStart = date+'T00:00:00.000Z';
    const chargeEnd = new Date(Date.parse(chargeStart)+dayMs).toISOString();
    readings.set(sourceRecordKey,{date,currency,observedAt,amount,sourceRecordKey,chargeStart,chargeEnd,projects:[]});
  }
  const rows = [...readings.values()].sort((a,b)=>a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency));
  const {currentCurrencies,previousCurrencies}=evidence;
  return {state:'ready',connection:evidence.connection,currencies:evidence.currencies,rows,
    ...(currentCurrencies && {currentCurrencies}),...(previousCurrencies && {previousCurrencies})};
}

export async function readOverviewSpendEvidence(db:D1Database,providerId:string,connectionId:string,range:Range,now:Date,
  {productMetricId,previousRange}:{productMetricId?:string;previousRange?:Range}={}):Promise<DailyCostEvidenceReport|null> {
  const source = overviewSpendSource(providerId,now);
  if (!source || !connectionId || (productMetricId!==undefined && providerId!=='cloudflare') ||
    !historyDate(range.start) || !historyDate(range.end) ||
    Date.parse(range.end)-Date.parse(range.start)>maxDays*dayMs) return null;
  const start = range.start;
  const end = range.end < source.readyEnd ? range.end : source.readyEnd;
  if (start>=end) return null;
  let previous:Range|undefined;
  if (previousRange) {
    // The external comparison range is inclusive. All saved source readers use half-open ranges.
    if (!historyDate(previousRange.start) || !historyDate(previousRange.end) ||
      previousRange.start<'0001-01-01' || previousRange.start>previousRange.end || previousRange.end>=start ||
      Date.parse(end)-Date.parse(previousRange.start)>maxDays*dayMs) return null;
    previous = {start:previousRange.start,end:civilDate(Date.parse(previousRange.end)+dayMs)};
  }
  const observedThrough = now.toISOString();
  const current = {start,end};
  const windows = previous ? {current,previous} : undefined;
  const selected:SourceSelection = {start:previous?.start ?? start,end,connectionId,observedThrough,
    ...(previous && {currentStart:start,exclude:{start:previous.end,end:start}})};

  // Billed sources supply their saved BilledCost axis. Other sources supply exact provider-reported spend.
  // Forecasts and estimates use different evidence and do not contribute to either axis.
  switch (providerId) {
    case 'aimlapi':
      return windows ? loadAimlapiCostEvidence(db,windows,observedThrough,connectionId,false,{currentStart:start})
        : loadAimlapiPostedCostEvidence(db,start,end,observedThrough,{connectionId});
    case 'cloudflare':
      return readCloudflareEvidence(db,selected,productMetricId);
    case 'github':
      return loadGitHubOverviewCostEvidence(db,selected);
    case 'moonshot':
      return loadMoonshotCostEvidence(db,selected);
    case 'openrouter':
      return readOpenRouterEvidence(db,selected);
    case 'vercel':
      return loadVercelCostEvidence(db,windows ?? current,observedThrough,connectionId,{currentStart:selected.currentStart});
    case 'openai':
      return loadOpenAiComparisonEvidence(db,selected);
    case 'oci':
      return loadOciComparisonEvidence(db,selected);
    case 'anthropic': {
      const evidence = await loadDailyCostEvidence(db,{provider:providerId,...selected,canonicalObservedAt:true,limitReportedAmount:true,limitInput:true});
      const rows = evidence.rows.filter(row => /^-?\d+(?:\.\d+)?$/.test(row.amount) &&
        Date.parse(row.observedAt)>=Date.parse(row.chargeEnd));
      return {...evidence,rows};
    }
    default:
      return null;
  }
}
