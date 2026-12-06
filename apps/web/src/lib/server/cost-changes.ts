import { moonshotDailyPeriod } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { previousPacificDay } from '../../../../../packages/plugin-sdk/src/time.ts';
import { compareCostChanges, compareNativeCostChanges, getCostChangeWindows, type CostChangePeriod,
  type CostChangeWindows } from '../../../../../packages/pricing/src/cost-changes.ts';
import { addDecimal, multiplyDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { utcDailyReportedCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { loadAimlapiCostEvidence, type AimlapiCostEvidence } from './aimlapi-cost-evidence.ts';
import { loadDailyCostEvidence, loadDailyProjectRules, loadOciComparisonEvidence, loadOciCostDetails, loadOpenAiComparisonEvidence, type DailyCostEvidenceReport, type DailyCostReading } from './daily-cost-evidence.ts';
import { loadCloudflareCostEvidence } from './cloudflare-cost-evidence.ts';
import { loadGitHubOverviewCostEvidence } from './github-cost-comparison.ts';
import { loadGitHubCostProducts } from './github-cost-product-receipts.ts';
import { loadGitHubManualCostEvidence } from './github-manual-cost-comparison.ts';
import { loadGitHubSpendDrivers, type GitHubSpendDrivers } from './github-spend-drivers.ts';
import { loadMoonshotCostEvidence } from './moonshot-cost-evidence.ts';
import { loadMoonshotProductReceipts } from './moonshot-product-receipts.ts';
import { loadOpenAiArchivedCostChanges, type OpenAiArchivedCostChanges } from './openai-archive-comparison.ts';
import { loadOpenRouterActivityBreakdowns } from './openrouter-activity-evidence.ts';
import { loadOpenRouterSpendDrivers, type OpenRouterSpendDrivers } from './openrouter-spend-drivers.ts';
import { loadVercelCostEvidence } from './vercel-cost-evidence.ts';
import { loadVercelCostBreakdown } from './vercel-cost-breakdown.ts';
import { computeVercelSpendDrivers, type VercelSpendDrivers } from './vercel-spend-drivers.ts';
import { addDisplayConversions } from './fx.ts';
export const costChangeProviders = ['oci','anthropic','cloudflare','openai','github','openrouter','moonshot','vercel','aimlapi'] as const;
export const costChangeConnectionProviders = new Set<string>(['cloudflare','oci','openai','github','openrouter','moonshot','vercel','aimlapi']);
export { costChangePeriods } from '../../../../../packages/pricing/src/cost-changes.ts';
type Provider = typeof costChangeProviders[number];
type State = 'no_connection' | 'ambiguous_scope' | 'unavailable' | 'ready' | 'too_many';
const moonshotTimeZone = 'Asia/Shanghai';
const vercelTimeZone = 'America/Los_Angeles';
const dayMs = 86_400_000;
const comparisonBytesLimit = 64 * 1024;
const dashboardCurrencyLimit = 6;
const dashboardProjectShareLimit = 4096;
const maximumRateAgeDays = 7;
const reportBytes = (report: unknown) => new TextEncoder().encode(JSON.stringify(report)).byteLength;
// MCP represents this report as both JSON text and structured content.
const reportFits = (report: unknown) => reportBytes(report) <= comparisonBytesLimit;

type DetailCoverage = 'complete'|'unavailable'|'too_many';
type NativeComparison = ReturnType<typeof compareCostChanges>['comparisons'][number] & {
  aimlapiModelCoverage?:DetailCoverage;
  aimlapiProjectCoverage?:DetailCoverage;
  cloudflareZoneCoverage?:DetailCoverage;
  githubSpendDrivers?:GitHubSpendDrivers;
  openRouterProviderCoverage?:DetailCoverage;
  openRouterModelCoverage?:DetailCoverage;
  openRouterProjectCoverage?:DetailCoverage;
  openRouterSpendDrivers?:OpenRouterSpendDrivers;
  moonshotProductCoverage?:DetailCoverage;
  vercelProductCoverage?:DetailCoverage;
  vercelSpendDrivers?:VercelSpendDrivers;
  vercelTeamCoverage?:DetailCoverage;
  vercelTeams?:ReturnType<typeof compareCostChanges>['comparisons'][number]['services'];
};
type NativeSummary = ReturnType<typeof compareNativeCostChanges>;
type CoverageGap = NativeSummary['gaps'][number];
type ExchangeRateEvidence = { date: string; rateDate: string; rate: string; source: string };
type ExchangeComparison = { currency: string } & (
  { state: 'missing_rate'; missingDates: string[] } |
  { state: 'ready'; current: string; previous: string; delta: string; constantRateDelta: string; fxEffect: string;
    referenceDate: string; rates: ExchangeRateEvidence[] }
);

interface ExchangeReport {
  currency: string;
  state: 'ready' | 'too_many';
  comparisons: ExchangeComparison[];
}

type Dimension = NativeComparison['projects'];
type LoadedDimension = {state:'ready';dimension:Dimension} | {state:'unavailable'|'too_many'|'unsupported'};
export type DashboardCostDimension =
  | ({state:'ready'; other:Dimension['residual'] | null} & Dimension)
  | {state:'unavailable' | 'unsupported' | 'too_many'};
export type DashboardCostBreakdown = {services:DashboardCostDimension; projects:DashboardCostDimension};

export interface DashboardCostComparisonReport {
  provider: Provider;
  connection: DailyCostEvidenceReport['connection'];
  windows: CostChangeWindows | null;
  reportingTimeZone?: typeof moonshotTimeZone | typeof vercelTimeZone | 'UTC';
  state: State | 'waiting_for_period';
  comparisons: NativeSummary['comparisons'];
  gaps: CoverageGap[];
  more: boolean;
  breakdowns?: Record<string,DashboardCostBreakdown>;
}

function comparisonScope(provider: Provider, period: CostChangePeriod, now: Date):
  Pick<DashboardCostComparisonReport, 'windows' | 'reportingTimeZone'> {
  if (provider === 'aimlapi') return {windows:getCostChangeWindows(period,now),reportingTimeZone:'UTC'};
  if (provider === 'vercel') {
    if (!Number.isFinite(now.getTime())) return {windows:null,reportingTimeZone:vercelTimeZone};
    const {date} = previousPacificDay(now.toISOString());
    const today = new Date(Date.parse(date) + dayMs);
    return {windows:getCostChangeWindows(period,today),reportingTimeZone:vercelTimeZone};
  }
  if (provider === 'openai') {
    // The previous full month stays fixed while its last day is still publishing.
    const lag = period === 'month' ? 0 : utcDailyReportedCostSources.openai.maturityDays;
    return {windows:getCostChangeWindows(period,now,lag)};
  }
  if (provider !== 'moonshot') {
    // OCI reports can take up to 48 hours to appear.
    return {windows:getCostChangeWindows(period,now,provider === 'oci' ? 2 : 0)};
  }
  const time = now.getTime();
  if (!Number.isFinite(time)) return {windows:null,reportingTimeZone:moonshotTimeZone};
  const localClock = new Date(time + 8 * 60 * 60_000);
  const localDay = Math.floor(localClock.getTime() / dayMs);
  const lastReadyDay = Date.parse(moonshotDailyPeriod(now.toISOString()).reportedDate) / dayMs;
  // Keep the current Shanghai month as the anchor while the latest closed day is publishing.
  return {windows:getCostChangeWindows(period,localClock,localDay - lastReadyDay - 1),reportingTimeZone:moonshotTimeZone};
}

async function comparisonWithoutWindow(db:D1Database,provider:Provider,connectionId?:string):
Promise<{state:State;connection:DailyCostEvidenceReport['connection']}> {
  if (provider!=='oci') return {state:'unavailable',connection:null};
  const selected=connectionId===undefined ? [] : [connectionId];
  const {results}=await db.prepare(`SELECT id,label FROM connections WHERE provider_id='oci'
    ${selected.length ? 'AND id=?' : ''} LIMIT 2`).bind(...selected).all<{id:string;label:string}>();
  if (results.length>1) return {state:'ambiguous_scope',connection:null};
  const [connection]=results;
  if (!connection) return {state:'no_connection',connection:null};
  return {state:'unavailable',connection:{id:connection.id,label:connection.label}};
}

async function loadComparisonEvidence(db: D1Database, provider: Provider, windows: CostChangeWindows, now: Date,
  options: {includeProjects?:boolean;includeServices?:boolean;includeResources?:boolean;connectionId?:string;manualGitHubScope?:boolean} = {}):
  Promise<DailyCostEvidenceReport & Pick<AimlapiCostEvidence,'modelCoverage'> & {billingAccountKey?:string|null}> {
  const {includeProjects,includeServices,includeResources,connectionId,manualGitHubScope} = options;
  const range = {start:windows.previous.start,end:windows.current.end,observedThrough:now.toISOString(),
    exclude:{start:windows.previous.end,end:windows.current.start}};
  if (provider === 'aimlapi') return loadAimlapiCostEvidence(db,windows,range.observedThrough,connectionId,includeResources);
  if (provider === 'github') {
    const loadGitHub = manualGitHubScope ? loadGitHubManualCostEvidence : loadGitHubOverviewCostEvidence;
    return loadGitHub(db,{...range,includeProjects,connectionId});
  }
  if (provider === 'oci') return loadOciComparisonEvidence(db,{...range,connectionId,includeProjects});
  if (provider === 'openai') return loadOpenAiComparisonEvidence(db,{...range,connectionId,includeProjects});
  if (provider !== 'cloudflare' && provider !== 'moonshot' && provider !== 'vercel') return loadDailyCostEvidence(db,{provider,...range,includeProjects,
    connectionId:costChangeConnectionProviders.has(provider) ? connectionId : undefined});

  const evidence = provider === 'vercel' ? await loadVercelCostEvidence(db,windows,range.observedThrough,connectionId)
    : provider === 'moonshot' ? await loadMoonshotCostEvidence(db,{...range,connectionId})
    : await loadCloudflareCostEvidence(db,{...range,connectionId,includeServices,includeResources,rejectConflictingPeers:true});
  if (!includeProjects || evidence.state !== 'ready' || !evidence.rows.length) return evidence;
  const rules = await loadDailyProjectRules(db,evidence.connection.id,evidence.rows);
  let remainingShares = dashboardProjectShareLimit;
  for (const row of evidence.rows) {
    const projects = rules.get(row.chargeEnd);
    if (!projects || projects.length > remainingShares) {
      return {state:'too_many',connection:evidence.connection,currencies:evidence.currencies,rows:[]};
    }
    row.projects = projects;
    remainingShares -= projects.length;
  }
  return evidence;
}

function includeAbsentCurrencyGaps(evidence: DailyCostEvidenceReport, gaps: CoverageGap[]) {
  const observedCurrencies = new Set(evidence.rows.map(row => row.currency));
  const absentCurrencies = evidence.currencies.filter(currency => !observedCurrencies.has(currency));
  return [...gaps,...absentCurrencies.map(currency => ({currency,currentObservedDays:0,previousObservedDays:0}))]
    .sort((a,b) => a.currency.localeCompare(b.currency));
}

export function loadDashboardCostComparison(db: D1Database, {now,connections,includeBreakdown = false}: {
  now: Date; connections: readonly {providerId:string}[]; includeBreakdown?: boolean;
}): Promise<DashboardCostComparisonReport[]> {
  const providers = new Set(connections.map(({providerId}) => providerId));
  const active = costChangeProviders.filter(provider => providers.has(provider));
  const bytesLimit = Math.floor((comparisonBytesLimit - 3) / Math.max(2,active.length));
  return Promise.all(active.map(provider => loadDashboardProviderComparison(db,provider,now,includeBreakdown,bytesLimit)));
}

async function loadDashboardProviderComparison(db: D1Database, provider: Provider, now: Date, includeBreakdown: boolean, bytesLimit: number): Promise<DashboardCostComparisonReport> {
  const scope = comparisonScope(provider,'monthToDate',now);
  const { windows } = scope;
  const empty = (state: DashboardCostComparisonReport['state'], connection: DashboardCostComparisonReport['connection'] = null) =>
    ({provider,connection,...scope,state,comparisons:[],gaps:[],more:state === 'too_many'});
  if (!windows) return empty('waiting_for_period');

  const evidence = await loadComparisonEvidence(db,provider,windows,now,{includeServices:includeBreakdown});
  if (evidence.state !== 'ready') return empty(evidence.state,evidence.connection);
  const { comparisons, gaps } = compareNativeCostChanges(windows,evidence.rows);
  const allGaps = includeAbsentCurrencyGaps(evidence,gaps);
  const report: DashboardCostComparisonReport = {
    ...empty(comparisons.length ? 'ready' : 'unavailable',evidence.connection),
    comparisons:comparisons.slice(0,dashboardCurrencyLimit).map(({samples: _samples,...totals}) => ({...totals,samples:[]})),
    gaps:allGaps.slice(0,Math.max(0,dashboardCurrencyLimit - comparisons.length)),
    more:comparisons.length + allGaps.length > dashboardCurrencyLimit
  };
  let remainingBytes = bytesLimit - reportBytes(report);
  if (remainingBytes < 0) return empty('too_many');
  for (const [index,row] of report.comparisons.entries()) {
    const { samples } = comparisons[index]!;
    // The empty array brackets are already in the report, so count only the contents.
    const sampleBytes = reportBytes(samples) - 2;
    if (sampleBytes > remainingBytes) {
      report.more = true;
      continue;
    }
    row.samples = samples;
    remainingBytes -= sampleBytes;
  }
  if (includeBreakdown && report.comparisons.length) {
    await addDashboardBreakdowns(db,report,evidence.connection.id,windows,evidence.rows,bytesLimit,now.toISOString(),evidence.billingAccountKey);
  }
  return report;
}

function previewDimension({items,residual}: Dimension): DashboardCostDimension {
  // Input items already have a stable ID ordering, including on monetary ties.
  const byMagnitude = (field: 'current' | 'delta') => items.toSorted((a,b) => {
    const difference = subtractDecimal(b[field].replace(/^-/,''),a[field].replace(/^-/,''));
    return difference === '0' ? 0 : difference.startsWith('-') ? -1 : 1;
  });
  const largest = byMagnitude('current');
  const shown = items.length <= 6 ? new Set(largest)
    : new Set([...largest.slice(0,3),...byMagnitude('delta').slice(0,3)]);
  let other: Dimension['residual'] | null = null;
  for (const item of items) {
    if (shown.has(item)) continue;
    other ??= {current:'0',previous:'0',delta:'0'};
    other.current = addDecimal(other.current,item.current);
    other.previous = addDecimal(other.previous,item.previous);
    other.delta = addDecimal(other.delta,item.delta);
  }
  return {state:'ready',items:[...shown],other,residual};
}

async function projectDimensions(db: D1Database, connectionId: string, windows: CostChangeWindows,
  groups: DailyCostReading[][], rejectDuplicateAimlapiDays = false): Promise<LoadedDimension[]> {
  const rules = await loadDailyProjectRules(db,connectionId,groups.flat(),rejectDuplicateAimlapiDays).catch(() => null);
  let remainingShares = dashboardProjectShareLimit;
  return groups.map(receipts => {
    if (!rules || receipts.some(row => !rules.has(row.chargeEnd))) return {state:'unavailable'};
    if (receipts.some(row => rules.get(row.chargeEnd) === null)) return {state:'too_many'};
    try {
      const readings = receipts.map(row => ({...row,projects:rules.get(row.chargeEnd)!}));
      const shares = readings.reduce((count,row) => count + row.projects.length,0);
      if (shares > remainingShares) return {state:'too_many'};
      remainingShares -= shares;
      return {state:'ready',dimension:compareCostChanges(windows,readings).comparisons[0]!.projects};
    } catch {
      return {state:'unavailable'};
    }
  });
}

async function serviceDimension(db: D1Database, connectionId: string, windows: CostChangeWindows,
  receipts: DailyCostReading[]): Promise<LoadedDimension> {
  const details = await loadOciCostDetails(db,connectionId,receipts,'dashboardServices');
  if (details === null) return {state:'too_many'};
  if (details.some(day => day.length === 0)) return {state:'unavailable'};
  const readings = receipts.map((row,index) => ({...row,services:details[index]!}));
  return {state:'ready',dimension:compareCostChanges(windows,readings).comparisons[0]!.services};
}

async function githubProductDimension(db: D1Database, connectionId: string, windows: CostChangeWindows,
  receipts: DailyCostReading[], observedThrough?:string): Promise<LoadedDimension> {
  const products = await loadGitHubCostProducts(db,connectionId,receipts,observedThrough);
  if (!products) return {state:'unavailable'};
  const readings = receipts.map((row,index) => ({...row,services:products[index]}));
  const comparison = compareCostChanges(windows,readings).comparisons[0];
  return comparison ? {state:'ready',dimension:comparison.services} : {state:'unavailable'};
}

function cloudflareServiceDimension(windows: CostChangeWindows, receipts: DailyCostReading[]): LoadedDimension {
  if (receipts.some(day => day.services === undefined) || !receipts.some(day => day.services?.length)) return {state:'unavailable'};
  const comparison = compareCostChanges(windows,receipts).comparisons[0];
  return comparison ? {state:'ready',dimension:comparison.services} : {state:'unavailable'};
}

type VercelBreakdown = Awaited<ReturnType<typeof loadVercelCostBreakdown>>;

async function vercelBreakdowns(db:D1Database,connectionId:string,receipts:DailyCostReading[],
  payer?:string|null,observedThrough?:string,includeProductUsage=true):Promise<VercelBreakdown> {
  if (!payer || !observedThrough) return {products:null,teams:null};
  return loadVercelCostBreakdown(db,connectionId,payer,receipts,observedThrough,includeProductUsage).catch(()=>({products:null,teams:null}));
}

function vercelDimension(windows:CostChangeWindows,receipts:DailyCostReading[],
  details:VercelBreakdown['products'],kind:'products'|'teams',limited?:true):LoadedDimension {
  if (!details) return {state:limited ? 'too_many' : 'unavailable'};
  const readings=receipts.map((row,index)=>({...row,projects:[],resources:undefined,
    services:kind==='teams' ? details[index] : details[index]!.map(item=>({...item,id:'sku/'+encodeURIComponent(item.id)}))}));
  const [comparison]=compareCostChanges(windows,readings).comparisons;
  return comparison ? {state:'ready',dimension:comparison.services} : {state:'unavailable'};
}

async function moonshotProductDimension(db:D1Database,connectionId:string,windows:CostChangeWindows,
  receipts:DailyCostReading[],observedThrough:string|undefined):Promise<LoadedDimension> {
  if (!observedThrough) return {state:'unavailable'};
  const evidence=await loadMoonshotProductReceipts(db,connectionId,receipts,observedThrough);
  if (evidence.state!=='ready') return {state:evidence.state};
  const [comparison]=compareCostChanges(windows,receipts.map((row,index)=>({...row,projects:[],services:evidence.products[index]}))).comparisons;
  return comparison ? {state:'ready',dimension:comparison.services} : {state:'unavailable'};
}

async function loadServiceDimension(db: D1Database, provider: Provider, connectionId: string,
  windows: CostChangeWindows, receipts: DailyCostReading[], observedThrough?:string, payer?:string|null): Promise<LoadedDimension> {
  const unavailable = () => ({state:'unavailable' as const});
  switch (provider) {
    case 'oci': return serviceDimension(db,connectionId,windows,receipts).catch(unavailable);
    case 'github': return githubProductDimension(db,connectionId,windows,receipts,observedThrough).catch(unavailable);
    case 'cloudflare': return cloudflareServiceDimension(windows,receipts);
    case 'moonshot': return moonshotProductDimension(db,connectionId,windows,receipts,observedThrough).catch(unavailable);
    case 'vercel': {
      const {products,productsLimited}=await vercelBreakdowns(db,connectionId,receipts,payer,observedThrough,false);
      return vercelDimension(windows,receipts,products,'products',productsLimited);
    }
    case 'openrouter': {
      const activity = await loadOpenRouterActivityBreakdowns(db,connectionId,receipts).catch(()=>null);
      if (!activity?.providers) return unavailable();
      const {providers} = activity;
      const comparison = compareCostChanges(windows,receipts.map((row,index)=>({...row,services:providers[index]!}))).comparisons[0];
      return comparison ? {state:'ready',dimension:comparison.services} : unavailable();
    }
    default: return {state:'unsupported'};
  }
}

async function addDashboardBreakdowns(db: D1Database, report: DashboardCostComparisonReport, connectionId: string,
  windows: CostChangeWindows, readings: DailyCostReading[], bytesLimit: number, observedThrough:string, payer?:string|null) {
  const byCurrency = Map.groupBy(readings,row => row.currency);
  const groups = report.comparisons.map(({currency}) => byCurrency.get(currency)!);
  const [projects,services] = await Promise.all([
    projectDimensions(db,connectionId,windows,groups,report.provider === 'aimlapi'),
    Promise.all(groups.map(receipts => loadServiceDimension(db,report.provider,connectionId,windows,receipts,observedThrough,payer)))
  ]);
  const preview = (result: LoadedDimension): DashboardCostDimension => {
    if (result.state !== 'ready') return result;
    try { return previewDimension(result.dimension); }
    catch { return {state:'unavailable'}; }
  };
  const previews = report.comparisons.map(({currency},index) => ({
    currency,projects:preview(projects[index]!),services:preview(services[index]!)
  }));

  // Totals and complete daily series already own their budget. Reserve status
  // entries for all displayed currencies before spending the rest on ranked items.
  const breakdowns: Record<string,DashboardCostBreakdown> = {};
  const placeholder = (value: DashboardCostDimension): DashboardCostDimension =>
    value.state === 'ready' ? {state:'too_many'} : value;
  for (const preview of previews) {
    const {currency} = preview;
    breakdowns[currency] = {services:placeholder(preview.services),projects:placeholder(preview.projects)};
    if (reportBytes({...report,breakdowns}) > bytesLimit) {
      delete breakdowns[currency];
      report.more = true;
    }
  }
  if (!Object.keys(breakdowns).length) return;
  report.breakdowns = breakdowns;
  let remainingBytes = bytesLimit - reportBytes(report);
  for (const preview of previews) {
    const entry = breakdowns[preview.currency];
    if (!entry) continue;
    for (const name of ['services','projects'] as const) {
      if (preview[name].state !== 'ready') continue;
      const extraBytes = reportBytes(preview[name]) - reportBytes(entry[name]);
      if (extraBytes <= remainingBytes) {
        entry[name] = preview[name];
        remainingBytes -= extraBytes;
      }
    }
  }
}

/** Evidence for an authenticated Overview drilldown, restricted to its native currency and dimension. */
export async function loadFocusedCostChanges(db: D1Database, {provider,period,currency,dimension,connectionId,now = new Date()}: {
  provider: Provider; period: CostChangePeriod; currency:string; dimension:'services' | 'projects'; connectionId?:string; now?: Date;
}) {
  const scope = comparisonScope(provider,period,now);
  const { windows } = scope;
  type DetailState = 'ready' | 'unavailable' | 'too_many';
  const empty = (state: State, connection: DailyCostEvidenceReport['connection'] = null) => ({
    provider,period,...scope,state,connection,comparisons:[] as NativeComparison[],gaps:[] as CoverageGap[],fx:undefined,
    detailState:(state === 'too_many' ? 'too_many' : 'unavailable') as DetailState
  });
  if (!windows) {
    const waiting=await comparisonWithoutWindow(db,provider,connectionId);
    return empty(waiting.state,waiting.connection);
  }
  const evidence = await loadComparisonEvidence(db,provider,windows,now,{connectionId,includeServices:dimension === 'services',manualGitHubScope:true});
  if (evidence.state !== 'ready') return empty(evidence.state,evidence.connection);
  const receipts = evidence.rows.filter(row => row.currency === currency);
  const {comparisons,gaps} = compareCostChanges(windows,receipts.map(row=>({...row,services:undefined})));
  const report = empty(comparisons.length ? 'ready' : 'unavailable',evidence.connection);
  report.gaps = includeAbsentCurrencyGaps(evidence,gaps).filter(row => row.currency === currency);
  if (!comparisons.length) return report;
  report.comparisons = comparisons;
  if (!reportFits(report)) return empty('too_many',evidence.connection);
  const detail = dimension === 'projects'
    ? (await projectDimensions(db,evidence.connection.id,windows,[receipts],provider === 'aimlapi'))[0]!
    : await loadServiceDimension(db,provider,evidence.connection.id,windows,receipts,now.toISOString(),evidence.billingAccountKey);
  const coverageKey=dimension==='services' && (provider==='moonshot' ? 'moonshotProductCoverage' :
    provider==='vercel' ? 'vercelProductCoverage' : null);
  if (detail.state === 'ready') {
    const comparison:NativeComparison = {...comparisons[0]!,[dimension]:detail.dimension,
      ...(coverageKey ? {[coverageKey]:'complete' as const} : {})};
    const detailed = {...report,detailState:'ready' as const,comparisons:[comparison]};
    if (reportFits(detailed)) return detailed;
    report.detailState = 'too_many';
  } else {
    report.detailState = detail.state === 'too_many' ? 'too_many' : 'unavailable';
  }
  if (coverageKey) report.comparisons=[{...comparisons[0]!,[coverageKey]:report.detailState}];
  return report;
}

export async function loadCostChanges(db: D1Database, options: {
  provider: Provider; period: CostChangePeriod; now?: Date; displayCurrency?: string; connectionId?:string; openAiArchiveId?:string;
  openAiPreviousArchiveId?:string;
}) {
  const {provider,period,now = new Date(),displayCurrency,connectionId,openAiArchiveId,openAiPreviousArchiveId} = options;
  const oci = provider === 'oci';
  const requestedArchive = provider === 'openai' && connectionId ? openAiArchiveId : undefined;
  const archiveUnavailable = {state:'unavailable'} as const;
  const scope = comparisonScope(provider,period,now);
  const { windows } = scope;
  const requestedFx: ExchangeReport | undefined = displayCurrency ? {currency:displayCurrency,state:'ready',comparisons:[]} : undefined;
  const empty = (state: State, connection: {id:string;label:string} | null = null) =>
    ({provider,period,...scope,state,connection,comparisons:[],gaps:[],fx:requestedFx,
      ...(requestedArchive ? {openAiArchive:archiveUnavailable} : {})});
  if (!windows) {
    const waiting=await comparisonWithoutWindow(db,provider,connectionId);
    return empty(waiting.state,waiting.connection);
  }

  const cloudflare = provider === 'cloudflare';
  const openrouter = provider === 'openrouter';
  const aimlapi = provider === 'aimlapi';
  const evidence = await loadComparisonEvidence(db,provider,windows,now,{
    connectionId,includeProjects:!openrouter && !aimlapi,includeServices:true,includeResources:cloudflare || aimlapi,manualGitHubScope:true
  });
  if (evidence.state !== 'ready') return empty(evidence.state,evidence.connection);
  const {connection} = evidence;
  let {rows} = evidence;
  const {comparisons,gaps} = compareCostChanges(windows,cloudflare || aimlapi ? rows.map(row=>({...row,services:undefined,resources:undefined})) : rows);
  const nativeComparisons:NativeComparison[] = comparisons;
  let report = {
    provider,period,...scope,connection,state:comparisons.length ? 'ready' as const : 'unavailable' as const,
    comparisons:nativeComparisons,
    gaps:includeAbsentCurrencyGaps(evidence,gaps),
    fx: undefined as ExchangeReport | undefined,
    openAiArchive: undefined as OpenAiArchivedCostChanges | undefined
  };
  if (oci && !reportFits(report)) {
    rows = rows.map(row=>({...row,projects:[]}));
    report = {...report,comparisons:compareCostChanges(windows,rows).comparisons};
  }
  if (!reportFits(report)) return empty('too_many',connection);
  if (oci && comparisons.length) {
    const currencies = new Set(comparisons.map(row => row.currency));
    const enriched = await addOciBreakdown(db,connection.id,rows,currencies);
    if (enriched) {
      const detailReport = {...report,comparisons:compareCostChanges(windows,enriched).comparisons};
      if (reportFits(detailReport)) report = detailReport;
    }
  }
  const byCurrency = cloudflare || provider === 'github' ? Map.groupBy(rows,row=>row.currency) : null;
  if (byCurrency) {
    for (const [index,comparison] of comparisons.entries()) {
      const receipts = byCurrency.get(comparison.currency)!;
      const detail = await loadServiceDimension(db,provider,connection.id,windows,receipts,now.toISOString());
      if (detail.state === 'ready') {
        const withProducts = report.comparisons.with(index,{...report.comparisons[index]!,services:detail.dimension});
        if (reportFits({...report,comparisons:withProducts})) report = {...report,comparisons:withProducts};
      }
    }
  }
  if (requestedFx) {
    const exceeded = {...report,fx:{...requestedFx,state:'too_many' as const}};
    // Preserve dimension data if its size leaves no room for the optional exchange comparison.
    if (reportFits(exceeded)) {
      const inDisplayCurrency = {...report,fx:{...requestedFx,
        comparisons:await compareExchangeRates(db,rows,comparisons,requestedFx.currency,windows.previous.end,
          {now,refreshRates:provider !== 'moonshot' && provider !== 'vercel' && !aimlapi})
      }};
      report = reportFits(inDisplayCurrency) ? inDisplayCurrency : exceeded;
    }
  }
  if (provider === 'moonshot' && report.comparisons[0]) {
    const detail=await loadServiceDimension(db,provider,connection.id,windows,rows,now.toISOString());
    const base:NativeComparison={...report.comparisons[0],
      moonshotProductCoverage:detail.state==='unavailable' ? 'unavailable' : 'too_many'};
    if (reportFits({...report,comparisons:[base]})) {
      report.comparisons=[base];
      if (detail.state==='ready') {
        const precise:NativeComparison={...base,services:detail.dimension,moonshotProductCoverage:'complete'};
        if (reportFits({...report,comparisons:[precise]})) report.comparisons=[precise];
      }
    }
  }
  if (provider === 'vercel' && report.comparisons[0]) {
    const details=await vercelBreakdowns(db,connection.id,rows,evidence.billingAccountKey,now.toISOString());
    const products=vercelDimension(windows,rows,details.products,'products',details.productsLimited);
    const teams=vercelDimension(windows,rows,details.teams,'teams',details.teamsLimited);
    let comparison:NativeComparison={...report.comparisons[0],
      vercelProductCoverage:products.state==='unavailable' ? 'unavailable' : 'too_many',
      vercelTeamCoverage:teams.state==='unavailable' ? 'unavailable' : 'too_many'};
    if (reportFits({...report,comparisons:[comparison]})) {
      if (products.state==='ready') {
        const next:NativeComparison={...comparison,services:products.dimension,vercelProductCoverage:'complete'};
        if (reportFits({...report,comparisons:[next]})) comparison=next;
      }
      if (teams.state==='ready') {
        const next:NativeComparison={...comparison,vercelTeams:teams.dimension,vercelTeamCoverage:'complete'};
        if (reportFits({...report,comparisons:[next]})) comparison=next;
      }
      const drivers:VercelSpendDrivers=comparison.vercelProductCoverage==='complete' && details.products && details.productUsage
        ? computeVercelSpendDrivers(windows,rows,details.products,details.productUsage)
        : {state:details.productUsageLimited || (details.productUsage && comparison.vercelProductCoverage==='too_many')
          ? 'too_many' : 'unavailable'};
      const withDrivers:NativeComparison={...comparison,vercelSpendDrivers:drivers};
      if (reportFits({...report,comparisons:[withDrivers]})) comparison=withDrivers;
      else if (drivers.state==='ready') {
        const limited:NativeComparison={...comparison,vercelSpendDrivers:{state:'too_many'}};
        if (reportFits({...report,comparisons:[limited]})) comparison=limited;
      }
      report.comparisons=[comparison];
    }
  }
  if (aimlapi && report.comparisons[0]) {
    const modelCoverage = evidence.modelCoverage ?? 'unavailable';
    const [projects] = await projectDimensions(db,connection.id,windows,[rows],true);
    const base:NativeComparison = {...report.comparisons[0],
      aimlapiModelCoverage:modelCoverage === 'complete' ? 'too_many' : modelCoverage,
      aimlapiProjectCoverage:projects?.state === 'ready' || projects?.state === 'too_many' ? 'too_many' : 'unavailable'};
    if (reportFits({...report,comparisons:[base]})) {
      let comparison = base;
      if (modelCoverage === 'complete') {
        const {resources} = compareCostChanges(windows,rows).comparisons[0]!;
        const detail:NativeComparison = {...comparison,resources,aimlapiModelCoverage:'complete'};
        if (reportFits({...report,comparisons:[detail]})) comparison = detail;
      }
      if (projects?.state === 'ready') {
        const detail:NativeComparison = {...comparison,projects:projects.dimension,aimlapiProjectCoverage:'complete'};
        if (reportFits({...report,comparisons:[detail]})) comparison = detail;
      }
      report.comparisons[0] = comparison;
    }
  }
  if (provider === 'github' && byCurrency) {
    const index = report.comparisons.findIndex(({currency})=>currency === 'USD');
    if (index >= 0) {
      const base = report.comparisons[index]!;
      const drivers = await loadGitHubSpendDrivers(db,connection.id,windows,byCurrency.get('USD')!,now.toISOString())
        .catch(():GitHubSpendDrivers=>({state:'unavailable'}));
      const detailed = {...report,comparisons:report.comparisons.with(index,{...base,githubSpendDrivers:drivers})};
      if (reportFits(detailed)) report = detailed;
      else {
        const limited = {...report,comparisons:report.comparisons.with(index,
          {...base,githubSpendDrivers:{state:'too_many' as const}})};
        if (reportFits(limited)) report = limited;
      }
    }
  }
  // Give the existing product, project and exchange evidence room before adding any zones.
  if (cloudflare && byCurrency) {
    const describeMissing = {...report,comparisons:report.comparisons.map(comparison=>({
      ...comparison,cloudflareZoneCoverage:'unavailable' as const
    }))};
    if (reportFits(describeMissing)) report = describeMissing;
    for (const [index,current] of report.comparisons.entries()) {
      const receipts = byCurrency.get(current.currency)!;
      if (receipts.some(day=>day.resources === undefined)) continue;
      const zones = receipts.map(day=>({...day,projects:[],services:undefined}));
      const resources = compareCostChanges(windows,zones).comparisons[0]!.resources;
      const withZones = {...current,resources,cloudflareZoneCoverage:'complete' as const};
      const larger = {...report,comparisons:report.comparisons.with(index,withZones)};
      if (reportFits(larger)) report.comparisons[index] = withZones;
      else if (current.cloudflareZoneCoverage) report.comparisons[index] = {...current,cloudflareZoneCoverage:'too_many'};
    }
  }
  if (openrouter && report.comparisons[0]) {
    const [activity,[projects],drivers] = await Promise.all([
      loadOpenRouterActivityBreakdowns(db,connection.id,rows).catch(()=>({providers:null,models:null})),
      projectDimensions(db,connection.id,windows,[rows]),
      loadOpenRouterSpendDrivers(db,connection.id,windows,rows,now).catch(():OpenRouterSpendDrivers=>({state:'unavailable'}))
    ]);
    const base = report.comparisons[0];
    const withProjects:NativeComparison = projects?.state === 'ready' ? {...base,projects:projects.dimension,openRouterProjectCoverage:'complete'} :
      {...base,openRouterProjectCoverage:projects?.state === 'too_many' ? 'too_many' : 'unavailable'};
    if (reportFits({...report,comparisons:[withProjects]})) report.comparisons[0] = withProjects;
    else report.comparisons[0] = {...base,openRouterProjectCoverage:'too_many'};
    const {providers,models} = activity;
    const model = compareCostChanges(windows,rows.map((row,index)=>({...row,projects:[],
      services:providers?.[index],resources:models?.[index]}))).comparisons[0]!;
    const dimensions = [
      ['services','openRouterProviderCoverage',providers],['resources','openRouterModelCoverage',models]
    ] as const;
    for (const [name,status,available] of dimensions) {
      const base = report.comparisons[0]!;
      const detail = {...base,[name]:model[name],[status]:available ? 'complete' : 'unavailable'} satisfies NativeComparison;
      if (reportFits({...report,comparisons:[detail]})) report.comparisons[0] = detail;
      else {
        const limited = {...base,[status]:'too_many'} satisfies NativeComparison;
        if (reportFits({...report,comparisons:[limited]})) report.comparisons[0] = limited;
      }
    }
    const withDrivers = {...report.comparisons[0]!,openRouterSpendDrivers:drivers};
    if (reportFits({...report,comparisons:[withDrivers]})) report.comparisons[0] = withDrivers;
    else {
      const limited = {...report.comparisons[0]!,openRouterSpendDrivers:{state:'too_many' as const}};
      if (reportFits({...report,comparisons:[limited]})) report.comparisons[0] = limited;
    }
  }
  if (requestedArchive) {
    const openAiArchive = report.comparisons.length && connection.id === connectionId
      ? await loadOpenAiArchivedCostChanges(db,connection.id,requestedArchive,windows,rows,
        report.comparisons.map(({currency})=>currency),now.toISOString(),openAiPreviousArchiveId).catch(()=>archiveUnavailable)
      : archiveUnavailable;
    const detailed = {...report,openAiArchive};
    if (reportFits(detailed)) return detailed;
    const limited = {...report,openAiArchive:{state:'too_many' as const}};
    if (reportFits(limited)) return limited;
  }
  return report;
}

async function compareExchangeRates(db: D1Database, rows: DailyCostReading[], native: NativeComparison[],
  target: string, previousEnd: string, options: {now:Date;refreshRates:boolean}): Promise<ExchangeComparison[]> {
  const comparable = native.filter(row => row.currency !== target);
  const currencies = new Set(comparable.map(row => row.currency));
  const points = rows.filter(row => currencies.has(row.currency))
    .map(row => ({ ...row, value:row.amount, periodEnd:row.chargeEnd }));
  const converted = await addDisplayConversions(db,points,target,{...options,maximumRateAgeDays});
  const byCurrency = Map.groupBy(converted,row => row.currency);

  return comparable.map(({currency,delta}) => {
    const rates: ExchangeRateEvidence[] = [];
    const missingDates: string[] = [];
    let current = '0';
    let previous = '0';
    for (const {date,displayConversion} of byCurrency.get(currency) ?? []) {
      const rate = displayConversion?.rate;
      const convertedAmount = displayConversion?.converted?.amount;
      if (!rate || convertedAmount === undefined) {
        missingDates.push(date);
        continue;
      }
      rates.push({date,rateDate:rate.date,rate:rate.rate,source:rate.source});
      if (date < previousEnd) previous = addDecimal(previous,convertedAmount);
      else current = addDecimal(current,convertedAmount);
    }
    if (missingDates.length) return {currency,state:'missing_rate',missingDates};
    // Only complete native series reach this point. The rows are already ordered
    // by charge day, so the last previous day exists even across unequal months.
    const reference = rates.findLast(row => row.date < previousEnd)!;
    const constantRateDelta = multiplyDecimal(delta,reference.rate);
    const displayDelta = subtractDecimal(current,previous);
    return {currency,state:'ready',current,previous,delta:displayDelta,constantRateDelta,
      fxEffect:subtractDecimal(displayDelta,constantRateDelta),referenceDate:reference.date,rates};
  });
}

async function addOciBreakdown(db: D1Database, connectionId: string, rows: DailyCostReading[], currencies: Set<string>) {
  const comparable = rows.filter(row => currencies.has(row.currency));
  const details = await loadOciCostDetails(db,connectionId,comparable);
  if (!details) return null;
  const dimensions = comparable.map((row,index) => {
    const detail = details[index]!;
    return {...row,services:detail.filter(item => item.kind === 'service'),resources:detail.filter(item => item.kind === 'resource')};
  });
  // A currency-only fallback deliberately leaves older detail readings in the
  // dashboard. Require detail on each paired date before assigning its change.
  for (const group of Map.groupBy(dimensions,row => row.currency).values()) {
    if (group.some(row => row.services.length === 0)) for (const row of group) row.services = [];
    if (group.some(row => row.resources.length === 0)) for (const row of group) row.resources = [];
  }
  // Preserve all ineligible currencies so the comparison still reports gaps.
  const byDay = new Map(dimensions.map(row => [JSON.stringify([row.date,row.currency]),row]));
  return rows.map(row => byDay.get(JSON.stringify([row.date,row.currency])) ?? row);
}
