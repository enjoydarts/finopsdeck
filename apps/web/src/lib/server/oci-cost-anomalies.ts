import { evaluateDailyCostAnomaly, minimumBaselineDays, type DailyCostAnomaly, type DailyCostAnomalyThresholds, type DailyCostSample } from '../../../../../packages/pricing/src/anomalies.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { loadDailyCostEvidence, loadOciCostDetails, loadOciScheduledCostDetails, type DailyCostReading, type OciCostDetail } from './daily-cost-evidence.ts';
import { defaultCostAnomalyThresholds, loadCostAnomalyThresholds } from './cost-anomaly-thresholds.ts';

const dayMs = 86_400_000;
const maxCurrencies = 16;
const maxDetailCandidates = 64;
const maxFindings = 5;
const maxReportBytes = 64 * 1024;
const dayOf = (time: number) => new Date(time).toISOString().slice(0,10);

interface Finding {
  id: string;
  label: string;
  assessment: DailyCostAnomaly;
}

interface DimensionReport {
  present: number;
  comparable: number;
  anomalous: number;
  findings: Finding[];
}

interface Series {
  assessment: DailyCostAnomaly;
  details: {
    state: 'ready' | 'unavailable' | 'too_many';
    services: DimensionReport;
    resources: DimensionReport;
  };
}

interface OciCostAnomalyReport {
  provider: 'oci';
  date: string;
  state: 'no_connection' | 'ambiguous_scope' | 'too_many' | 'unavailable' | 'assessed';
  connection: {id: string; label: string} | null;
  series: Series[];
}

interface DetailReading {
  date: string;
  rows: OciCostDetail[];
}

const emptyDimension = (): DimensionReport => ({present:0,comparable:0,anomalous:0,findings:[]});
const emptyDetails = (state: 'unavailable' | 'too_many'): Series['details'] =>
  ({state,services:emptyDimension(),resources:emptyDimension()});

function evaluate(date: string, currency: string, samples: readonly DailyCostSample[], thresholds: DailyCostAnomalyThresholds) {
  const {minimumAbsoluteIncrease,minimumRelativeIncreaseBps} = thresholds;
  return evaluateDailyCostAnomaly({date,currency,samples,minimumAbsoluteIncrease,minimumRelativeIncreaseBps});
}

function loadOciDailyHistory(db: D1Database, date: string, observedThrough: string, connectionId?: string) {
  const candidate = Date.parse(date);
  return loadDailyCostEvidence(db,{
    provider:'oci',start:dayOf(candidate - 28 * dayMs),end:dayOf(candidate + dayMs),observedThrough,connectionId
  });
}

export interface OciScheduledDimensions {
  assessments: Array<Finding & {kind: OciCostDetail['kind']}>;
  receipts: Array<[sourceRecordKey:string,observedAt:string,hasStoredDetail:boolean]>;
}

/** Scheduled account scoring uses the causal cutoff and the single live receipt behind the marker. */
export async function loadOciCostIncidentAssessment(db: D1Database, marker: {
  connectionId: string; date: string; currency: string; sourceRecordKey: string | null; observedThrough: string;
}): Promise<{account: DailyCostAnomaly; dimensions: OciScheduledDimensions | null} | null> {
  const {connectionId,date,currency,sourceRecordKey,observedThrough} = marker;
  const history = await loadOciDailyHistory(db,date,observedThrough,connectionId);
  if (history.state !== 'ready') return null;
  const rows = history.rows.filter(row => row.currency === currency);
  const candidate = rows.findIndex(row => row.date === date && row.sourceRecordKey === sourceRecordKey && row.observedAt === observedThrough);
  if (candidate < 0) return null;
  const [rule] = await loadCostAnomalyThresholds(db,[currency]);
  const account = evaluate(date,currency,rows,rule ?? defaultCostAnomalyThresholds);
  const details = rows.length > minimumBaselineDays
    ? await loadOciScheduledCostDetails(db,connectionId,rows,candidate,maxDetailCandidates) : null;
  if (!details) return {account,dimensions:null};
  const assessments = (['service','resource'] as const).flatMap(kind =>
    assessDimension(account,details.days,kind).comparable.map(entry => ({kind,...entry})));
  return {account,dimensions:assessments.length ? {assessments,receipts:details.receipts} : null};
}

function assessDimension(assessed: DailyCostAnomaly, days: DetailReading[], kind: OciCostDetail['kind']) {
  const candidates = days.find(day => day.date === assessed.date)?.rows.filter(row => row.kind === kind) ?? [];
  const byId = Map.groupBy(candidates,row => row.id);

  const history = new Map<string, DailyCostSample[]>();
  for (const {date,rows} of days) {
    const scopedRows = rows.filter(row => row.kind === kind && byId.has(row.id));
    for (const [id, copies] of Map.groupBy(scopedRows,row => row.id)) {
      const prior = history.get(id) ?? [];
      prior.push({date,amount:copies.length === 1 ? copies[0]!.amount : null});
      history.set(id,prior);
    }
  }

  const comparable: Finding[] = [];
  for (const [id, rows] of byId) {
    const assessment = evaluate(assessed.date,assessed.currency,history.get(id) ?? [],assessed.thresholds);
    if (assessment.kind === 'unavailable') continue;
    comparable.push({id,label:rows[0]!.label,assessment});
  }
  return {present:byId.size,comparable};
}

function dimensionReport(assessed: DailyCostAnomaly, days: DetailReading[], kind: OciCostDetail['kind']): DimensionReport {
  const {present,comparable} = assessDimension(assessed,days,kind);
  const findings = comparable.filter(entry => entry.assessment.kind !== 'normal');
  findings.sort((a,b) => {
    const difference = subtractDecimal(b.assessment.delta!,a.assessment.delta!);
    return difference === '0' ? a.id.localeCompare(b.id) : difference.startsWith('-') ? -1 : 1;
  });
  return {present,comparable:comparable.length,anomalous:findings.length,findings:findings.slice(0,maxFindings)};
}

export async function loadOciCostAnomalies(db: D1Database, now = new Date(), connectionId?: string): Promise<OciCostAnomalyReport> {
  const cutoff = Math.floor(now.getTime() / dayMs) * dayMs - 2 * dayMs;
  const date = dayOf(cutoff - dayMs);
  const history = await loadOciDailyHistory(db,date,now.toISOString(),connectionId);
  const empty = (state: OciCostAnomalyReport['state']): OciCostAnomalyReport =>
    ({provider:'oci',date,state,connection:history.connection,series:[]});
  if (history.state !== 'ready') return empty(history.state);
  if (!history.currencies.length) return empty('unavailable');
  if (history.currencies.length > maxCurrencies) return empty('too_many');

  const byCurrency = Map.groupBy(history.rows,row => row.currency);
  const overrides = history.currencies.length ? await loadCostAnomalyThresholds(db,history.currencies) : [];
  const series: Series[] = history.currencies.map(currency => ({
    assessment:evaluate(date,currency,byCurrency.get(currency) ?? [],
      overrides.find(rule => rule.currency === currency) ?? defaultCostAnomalyThresholds),details:emptyDetails('unavailable')
  }));
  // A signed account total can still identify a complete receipt. Each detail
  // series applies its own eligibility checks to its own amounts.
  const detailCurrencies = new Set([...byCurrency].filter(([,rows]) =>
    rows.length > minimumBaselineDays && rows.some(row => row.date === date)).map(([currency]) => currency));
  const receipts: DailyCostReading[] = history.rows.filter(row => detailCurrencies.has(row.currency));
  const report: OciCostAnomalyReport = {provider:'oci',date,state:'assessed',connection:history.connection,series};
  if (!receipts.length) return report;

  const result = await loadOciCostDetails(db,history.connection.id,receipts);
  if (result === null || receipts.reduce((total,row,index) =>
    row.date === date ? total + result[index]!.length : total,0) > maxDetailCandidates) {
    for (const item of series) if (detailCurrencies.has(item.assessment.currency)) item.details = emptyDetails('too_many');
    return report;
  }

  const detailed = Map.groupBy(receipts.map((row,index) => ({currency:row.currency,date:row.date,rows:result[index]!})),
    row => row.currency);
  for (const item of series) {
    const days = detailed.get(item.assessment.currency);
    if (!days?.some(day => day.date === date && day.rows.length)) continue;
    item.details = {
      state:'ready',
      services:dimensionReport(item.assessment,days,'service'),
      resources:dimensionReport(item.assessment,days,'resource')
    };
  }
  // Keep the original account assessment if the detailed evidence exceeds
  // the report budget shared by the API routes and the page.
  if (new TextEncoder().encode(JSON.stringify(report)).byteLength > maxReportBytes) {
    for (const item of series) if (item.details.state === 'ready') item.details = emptyDetails('too_many');
  }
  return report;
}
