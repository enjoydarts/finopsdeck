import { formatCalendarDate, formatNumber, t, type Locale } from '../../../../../packages/i18n/src/index.ts';
import { currency as checkedCurrency } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { nextContractRenewal, type ContractSchedule } from '../../../../../packages/pricing/src/contract-schedule.ts';
import { formatDecimal, parseDecimal, type Decimal } from '../../../../../packages/pricing/src/decimal.ts';
import { formatAlertValue } from '../alert-values.ts';
import { paidContractLinkExists } from './contracts.ts';
import { loadDailyCostEvidence, type DailyCostEvidenceReport } from './daily-cost-evidence.ts';
import type { ReportCadence, ReportSeverity, ScheduledReportWindow } from './scheduled-reports.ts';

const dayMs = 86_400_000;
const countLimit = 500;
const activeContractLimit = 250;
const snapshotLimit = 8192;
const messageLimit = 1999;
const providers = {anthropic:'Anthropic',oci:'OCI'} as const;
type Provider = keyof typeof providers;
const eventCategories = ['anomalies','budgets','allowances','balances','failures'] as const;
type EventCategory = typeof eventCategories[number];
type ReportCategory = EventCategory | 'renewals';
type ReportCount = {count: number; atLeast: boolean};
type ReportCost = {provider: Provider; currency: string | null; amount: string | null; observedDays: number};

export interface ReportSnapshot {
  // End labels are exclusive. Date-only labels are formatted without a timezone conversion.
  startDate: string;
  endDate: string;
  costStartDate: string;
  costEndDate: string;
  costDays: number;
  costs: ReportCost[];
  moreCosts: boolean;
  renewalStartDate?: string;
  renewalEndDate?: string;
  counts: Partial<Record<ReportCategory, ReportCount>>;
}

const utcDate = (time: number) => new Date(time).toISOString().slice(0,10);
const utcMidnight = (time: number) => Math.floor(time / dayMs) * dayMs;

const alertEvents = (kind: 'low_balance' | 'connection_failed') => `SELECT connection_id
  FROM alerts INDEXED BY scheduled_report_alerts_by_kind_time
  WHERE kind = '${kind}' AND created_at >= ?1 AND created_at < ?2`;

function thresholdEvents(kind: 'budget_threshold' | 'quota_threshold', criticalQuota = false) {
  const index = criticalQuota ? 'scheduled_report_critical_quota_by_time' : 'scheduled_report_thresholds_by_kind_time';
  return `SELECT connection_id FROM threshold_alerts INDEXED BY ${index}
    WHERE kind = '${kind}' ${criticalQuota ? "AND threshold = '100'" : ''}
      AND created_at >= ?1 AND created_at < ?2`;
}

// The pagination indexes lead with status. Seek both partitions to include open and resolved incidents.
const anomalyPageKey = "((resolved_at IS NULL) || '|' || opened_at || '|' || id)";
const anomalyEvents = [
  ['cost_anomaly_incidents','cost_anomaly_page_key'],
  ['oci_cost_dimension_incidents','oci_cost_dimension_page_key']
].flatMap(([table,index]) => [0,1].map(status => `SELECT connection_id FROM ${table} INDEXED BY ${index}
  WHERE ${anomalyPageKey} >= '${status}|' || ?1 AND ${anomalyPageKey} < '${status}|' || ?2`));

function countEventsIn(category: EventCategory, spans: string[]) {
  // Limit each indexed scan before the fixture check, so even a run of fixture rows is bounded.
  const counts = spans.map(sql => `SELECT COUNT(c.id) AS matched, COUNT(*) > ${countLimit} AS truncated
    FROM (${sql} LIMIT ${countLimit + 1}) e LEFT JOIN connections c ON c.id = e.connection_id AND c.provider_id <> 'fixture'`);
  return `SELECT '${category}' AS category, SUM(matched) AS count, MAX(truncated) AS truncated FROM (${counts.join(' UNION ALL ')})`;
}

async function loadEventCounts(db: D1Database, window: ScheduledReportWindow, severity: ReportSeverity) {
  const critical = severity === 'critical';
  const queries = [
    ...(critical ? [] : [countEventsIn('anomalies',anomalyEvents),countEventsIn('balances',[alertEvents('low_balance')])]),
    countEventsIn('budgets',[thresholdEvents('budget_threshold')]),
    countEventsIn('allowances',[thresholdEvents('quota_threshold',critical)]),
    countEventsIn('failures',[alertEvents('connection_failed')])
  ];
  const {results} = await db.prepare(queries.join(' UNION ALL ')).bind(window.startAt,window.endAt)
    .all<{category: EventCategory; count: number; truncated: number}>();
  return Object.fromEntries(results.map(({category,count,truncated}) =>
    [category,{count:Math.min(count,countLimit),atLeast:Boolean(truncated) || count > countLimit}]));
}

async function loadRenewalCount(db: D1Database, start: string, end: string): Promise<ReportCount> {
  type ActiveContract = ContractSchedule & {id: string; fixture: number | null};
  const {results} = await db.prepare(`SELECT c.id, c.cadence, c.starts_on AS startsOn, c.ends_on AS endsOn,
      c.first_renewal_on AS firstRenewalOn, p.provider_id = 'fixture' AS fixture
    FROM fixed_contracts c LEFT JOIN connections p ON p.id = c.connection_id
    WHERE c.archived_at IS NULL ORDER BY c.name,c.id LIMIT ${activeContractLimit + 1}`).all<ActiveContract>();
  const atLeast = results.length > activeContractLimit;
  const candidates = results.slice(0,activeContractLimit).flatMap(({fixture,...contract}) => {
    if (fixture) return [];
    const renewal = nextContractRenewal(contract,start);
    return renewal && renewal < end ? [{...contract,renewal}] : [];
  });
  if (!candidates.length) return {count:0,atLeast};

  const row = await db.prepare(`SELECT COUNT(*) AS count FROM json_each(?1) r JOIN fixed_contracts c ON c.id = r.value ->> '$.id'
    WHERE c.archived_at IS NULL AND c.cadence = r.value ->> '$.cadence'
      AND c.starts_on = r.value ->> '$.startsOn' AND c.ends_on IS r.value ->> '$.endsOn'
      AND c.first_renewal_on = r.value ->> '$.firstRenewalOn'
      AND NOT EXISTS (SELECT 1 FROM connections p WHERE p.id = c.connection_id AND p.provider_id = 'fixture')
      AND NOT ${paidContractLinkExists('c.id', "r.value ->> '$.renewal'")}`)
    .bind(JSON.stringify(candidates)).first<{count: number}>();
  return {count:row!.count,atLeast};
}

function amountFromEvidence(reading: {amount: string}): Decimal | null {
  try { return parseDecimal(reading.amount); }
  catch (error) { if (error instanceof RangeError) return null; throw error; }
}

function reportCosts(provider: Provider, evidence: DailyCostEvidenceReport): ReportCost[] {
  const byCurrency = Map.groupBy(evidence.rows,row => row.currency);
  const costs = evidence.currencies.flatMap(currency => {
    try { checkedCurrency(currency); }
    catch { return []; }
    const amounts = (byCurrency.get(currency) ?? []).flatMap(reading => amountFromEvidence(reading) ?? []);
    const scale = Math.max(0,...amounts.map(amount => amount.scale));
    const total = amounts.reduce((sum,{coefficient,scale: digits}) => sum + coefficient * 10n ** BigInt(scale - digits),0n);
    return [{provider,currency,amount:amounts.length ? formatDecimal(total,scale) : null,observedDays:amounts.length}];
  });
  return costs.length ? costs : [{provider,currency:null,amount:null,observedDays:0}];
}

export async function loadScheduledReport(db: D1Database, window: ScheduledReportWindow,
  severity: ReportSeverity, now: number): Promise<ReportSnapshot> {
  // A UTC cost bucket belongs to the report if it closes in (startAt, endAt]. Both floors
  // therefore identify its charge-date bounds. Event dates instead use [startAt, endAt).
  const costStart = utcMidnight(Date.parse(window.startAt));
  const costEnd = utcMidnight(Date.parse(window.endAt));
  const costDays = (costEnd - costStart) / dayMs;
  const start = utcDate(costStart), end = utcDate(costEnd);
  const observedThrough = new Date(now).toISOString();
  const renewalStartDate = utcDate(now), renewalEndDate = utcDate(utcMidnight(now) + 7 * dayMs);
  const [counts,renewals,costs] = await Promise.all([
    loadEventCounts(db,window,severity),
    severity === 'all' ? loadRenewalCount(db,renewalStartDate,renewalEndDate) : null,
    Promise.all((Object.keys(providers) as Provider[]).map(async provider => costDays
      ? reportCosts(provider,await loadDailyCostEvidence(db,{provider,start,end,observedThrough}))
      : []))
  ]);

  const snapshot: ReportSnapshot = {
    startDate:window.startDate,endDate:window.endDate,costStartDate:start,costEndDate:end,costDays,
    costs:[],moreCosts:false,counts:renewals ? {...counts,renewals} : counts,
    ...(renewals && {renewalStartDate,renewalEndDate})
  };
  // The snapshot contains only ASCII date labels, enumerated labels/currency codes, and exact numbers.
  let remaining = snapshotLimit - JSON.stringify(snapshot).length;
  for (const cost of costs.flat()) {
    const length = JSON.stringify(cost).length + Number(snapshot.costs.length > 0);
    if (length > remaining) {
      snapshot.moreCosts = true;
      continue;
    }
    snapshot.costs.push(cost);
    remaining -= length;
  }
  return snapshot;
}

function costValue(locale: Locale, amount: string | null, currency: string | null) {
  if (amount === null) {
    const unavailable = t(locale,'scheduledReports.costUnavailable');
    return currency ? `${unavailable} ${currency}` : unavailable;
  }
  // Intl handles an exact decimal string within its supported magnitude. The alert formatter
  // also falls back to the original string for more than 100 decimal places.
  if (amount.split('.')[0]!.replace('-','').length > 308) return `${amount} ${currency}`;
  return formatAlertValue(locale,amount,currency,'money');
}

export function formatScheduledReport(locale: Locale, origin: string, cadence: ReportCadence, timeZone: string,
  snapshot: ReportSnapshot): string {
  const dateRange = (start: string, end: string) => ({
    start:formatCalendarDate(locale,start),end:formatCalendarDate(locale,Date.parse(end) - dayMs)
  });
  const countLine = (category: ReportCategory, {count,atLeast}: ReportCount) => {
    let number = formatNumber(locale,count);
    if (atLeast) number = count === 0 ? t(locale,'common.unknown') : t(locale,'scheduledReports.atLeast',{count:number});
    return `${t(locale,`scheduledReports.${category}`)} · ${number}`;
  };
  const fixedStart = [
    t(locale,'scheduledReports.messageTitle',{cadence:t(locale,`scheduledReports.${cadence}`)}),
    t(locale,'scheduledReports.period',{...dateRange(snapshot.startDate,snapshot.endDate),timeZone}),
    snapshot.costDays ? t(locale,'scheduledReports.costPeriod',dateRange(snapshot.costStartDate,snapshot.costEndDate))
      : t(locale,'scheduledReports.noCostDays')
  ];
  const fixedEnd = eventCategories.flatMap(category => {
    const value = snapshot.counts[category];
    return value ? [countLine(category,value)] : [];
  });
  const renewals = snapshot.counts.renewals;
  if (renewals && snapshot.renewalStartDate && snapshot.renewalEndDate) fixedEnd.push(
    t(locale,'scheduledReports.renewalPeriod',dateRange(snapshot.renewalStartDate,snapshot.renewalEndDate)),countLine('renewals',renewals));
  const canonical = new URL(origin);
  if ((canonical.protocol === 'https:' || canonical.protocol === 'http:') && !canonical.username && !canonical.password
      && canonical.origin.length <= 300) {
    fixedEnd.push(canonical.origin + '/alerts',canonical.origin + '/costs');
    if (renewals) fixedEnd.push(canonical.origin + '/costs/contracts');
  }

  const omission = t(locale,'scheduledReports.moreCosts');
  let remaining = messageLimit - [...fixedStart,...fixedEnd,omission].join('\n').length;
  let moreCosts = snapshot.moreCosts;
  const costLines = snapshot.costs.flatMap(({provider,currency,amount,observedDays}) => {
    const line = t(locale,'scheduledReports.costLine',{
      provider:providers[provider], amount:costValue(locale,amount,currency),
      observed:formatNumber(locale,observedDays),days:formatNumber(locale,snapshot.costDays)
    });
    if (line.length + 1 > remaining) {
      moreCosts = true;
      return [];
    }
    remaining -= line.length + 1;
    return [line];
  });
  return [...fixedStart,...costLines,...(moreCosts ? [omission] : []),...fixedEnd].join('\n');
}
