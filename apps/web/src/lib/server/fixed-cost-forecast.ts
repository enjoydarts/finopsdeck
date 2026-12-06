import { contractAmounts, contractRenewals, isContractDate } from '../../../../../packages/pricing/src/contract-schedule.ts';
import { addDecimal, subtractDecimal, type Money } from '../../../../../packages/pricing/src/index.ts';
import { utcCalendarMonth } from '../../../../../packages/plugin-sdk/src/time.ts';
import { aimlapiWalletCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { utcDailyVariableCostSources } from '../../../../../packages/providers/src/forecast-sources.ts';
import { aimlapiWalletTransactionsSourceRef } from './aimlapi-wallet-receipts.ts';
import { activeContractLimit, listActiveContracts, loadPeriodContractLinks, loadScopedContractInputs, type ContractBillingScope, type ContractLink, type FixedContract } from './contracts.ts';
import { loadCurrentForecasts, type ForecastOptions, type UtcReportedForecastCoverage } from './forecasts.ts';
import type { CloudflareForecastCoverage } from './cloudflare-cost-forecast.ts';

export const fixedCostStates = ['scheduled','billed','review','unknown_tax','payer_missing'] as const;
type State = typeof fixedCostStates[number];

interface Occurrence {
  contractId: string;
  contractName: string;
  connectionId: string | null;
  projectId: string | null;
  renewalOn: string;
  quoted: Money;
  payable: Money | null;
  billed: Money | null;
  state: State;
  recordedInvoice?: true;
}

interface Total {
  currency: string;
  billed: Money;
  scheduled: Money;
  unresolved: number;
  recordedInvoiceBilled?: Money;
}

interface FixedCostReport {
  periodStart: string;
  periodEnd: string;
  rows: Occurrence[];
  totals: Total[];
  truncated: boolean;
}

interface VariableForecast {
  connectionId: string;
  currency: string;
  forecast: Money | null;
  scenarioRange: { low: Money; high: Money } | null;
}

type CurrentForecastRow = Awaited<ReturnType<typeof loadCurrentForecasts>>['rows'][number];
type FixedCostForecastSource = Pick<CurrentForecastRow, 'method' | 'providerId' | 'currency' | 'metricId' | 'sourceRef'>;
type DashboardForecastRow = Pick<CurrentForecastRow, 'connectionId' | 'connectionLabel' | 'providerId' | 'currency'
  | 'forecast' | 'scenarioRange' | 'observedDays' | 'observedThrough' | 'lastObservedAt' | 'reason' | 'method' | 'sourceRef' | 'reportingPeriod'> & {
  fixedCosts: ReturnType<typeof addFixedCosts>;
};

export interface DashboardForecastReport {
  periodStart: string;
  periodEnd: string;
  rows: DashboardForecastRow[];
  truncated: boolean;
  more: boolean;
  anthropicCoverage: UtcReportedForecastCoverage;
  ociCoverage: UtcReportedForecastCoverage;
  openaiCoverage: UtcReportedForecastCoverage;
  githubCoverage: UtcReportedForecastCoverage;
  cloudflareCoverage: CloudflareForecastCoverage;
  cloudflareBillingCycle?: Awaited<ReturnType<typeof loadCurrentForecasts>>['cloudflareBillingCycle'];
  moonshotCoverage: Awaited<ReturnType<typeof loadCurrentForecasts>>['moonshotCoverage'];
  openrouterCoverage: Awaited<ReturnType<typeof loadCurrentForecasts>>['openrouterCoverage'];
  vercelCoverage: Awaited<ReturnType<typeof loadCurrentForecasts>>['vercelCoverage'];
  aimlapiCoverage: Awaited<ReturnType<typeof loadCurrentForecasts>>['aimlapiCoverage'];
  fixed: { totals: Total[]; truncated: boolean; more: boolean };
}

const linkLimit = 1000;
const dashboardLimit = 6;
const key = (id: string, date: string) => id + '/' + date;
const money = (currency: string, amount = '0'): Money => ({ currency, amount });
const supportsFixedCosts = (row:FixedCostForecastSource) =>
  row.method === 'utc_daily_usage_run_rate' || row.method === 'utc_daily_metered_cost_run_rate' ||
  // The wallet forecast includes only posted model usage, so a separately recorded fee can be added.
  (row.providerId === 'aimlapi' && row.method === 'utc_daily_reported_cost_run_rate' && row.currency === 'USD' &&
    row.metricId === aimlapiWalletCharge && row.sourceRef === aimlapiWalletTransactionsSourceRef);

function totalsFor(currency: string, rows: Occurrence[]): Total {
  let billed = '0';
  let recordedAmount: string | null = null;
  let scheduled = '0';
  let unresolved = 0;
  for (const row of rows) {
    if (row.billed !== null) {
      billed = addDecimal(billed,row.billed.amount);
      if (row.recordedInvoice) recordedAmount = addDecimal(recordedAmount ?? '0',row.billed.amount);
    }
    else if (row.state === 'scheduled' && row.payable !== null) scheduled = addDecimal(scheduled,row.payable.amount);
    else unresolved++;
  }
  return { currency,billed:money(currency,billed),scheduled:money(currency,scheduled),unresolved,
    ...(recordedAmount !== null && {recordedInvoiceBilled:money(currency,recordedAmount)}) };
}

export function summarizeFixedCosts(contracts: readonly FixedContract[], links: readonly ContractLink[],
  periodStart: string, periodEnd: string, scopedLinks = false): FixedCostReport {
  const empty = { periodStart,periodEnd,rows:[],totals:[] };
  if (links.length > linkLimit) return { ...empty,truncated:true };
  const byEvent = new Map(links.filter(link => link.status !== 'unlinked' &&
    link.renewalOn >= periodStart && link.renewalOn < periodEnd).map(link => [key(link.contractId,link.renewalOn),link]));
  const rows: Occurrence[] = [];
  for (const contract of contracts) {
    if (contract.archivedAt !== null) continue;
    const { payable,quoted } = contractAmounts(contract,contract.cadence);
    const { id: contractId,name: contractName,connectionId,projectId } = contract;
    for (const renewalOn of contractRenewals(contract,periodStart,periodEnd)) {
      const event = key(contractId,renewalOn);
      const link = byEvent.get(event);
      byEvent.delete(event);
      const reconciled = (link?.status === 'paid' || link?.status === 'recorded') && connectionId === link.connectionId &&
        payable?.currency === link.currency && subtractDecimal(payable.amount,link.amount) === '0';
      const billed = reconciled ? money(link.currency,link.amount) : null;
      const state = billed ? 'billed' : link ? 'review' : !payable ? 'unknown_tax' :
        contract.billingMode === 'connection' && !connectionId ? 'payer_missing' : 'scheduled';
      rows.push({ contractId,contractName,connectionId,projectId,renewalOn,quoted,payable,billed,state,
        ...(billed && link?.sourceType === 'manual_invoice' && {recordedInvoice:true}) });
    }
  }

  // Ending or archiving a contract does not remove an already matched billed charge.
  const active = scopedLinks ? new Map(contracts.filter(contract=>contract.archivedAt === null).map(contract=>[contract.id,contract]))
    : null;
  for (const link of byEvent.values()) {
    const contract = active?.get(link.contractId);
    if (contract && (contract.connectionId !== link.connectionId || contract.currency !== link.currency)) {
      // A changed renewal can leave a link without a current occurrence. Keep any conflicting
      // evidence under the active contract's scope rather than reporting it as a matched bill.
      rows.push({contractId:contract.id,contractName:contract.name,connectionId:contract.connectionId,
        projectId:contract.projectId,renewalOn:link.renewalOn,quoted:contractAmounts(contract,contract.cadence).quoted,
        payable:null,billed:null,state:'review'});
      continue;
    }
    const billed = link.status === 'paid' || link.status === 'recorded' ? money(link.currency,link.amount) : null;
    const { contractId,contractName,connectionId,projectId,renewalOn } = link;
    rows.push({ contractId,contractName,connectionId,projectId,renewalOn,quoted:money(link.currency,link.amount),
      payable:billed,billed,state:billed ? 'billed' : 'review',
      ...(billed && link.sourceType === 'manual_invoice' && {recordedInvoice:true}) });
  }
  rows.sort((left,right) => left.renewalOn.localeCompare(right.renewalOn) ||
    left.contractName.localeCompare(right.contractName) || left.contractId.localeCompare(right.contractId));
  const byCurrency = Map.groupBy(rows,row => row.quoted.currency);
  const totals = [...byCurrency.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([currency,rows]) => totalsFor(currency,rows));
  return { periodStart,periodEnd,rows,totals,truncated:false };
}

export interface CombinedFixedCosts {
  billed: Money | null;
  scheduled: Money | null;
  recordedInvoiceBilled?: Money;
  unresolved: number | null;
  monthEndTotal: Money | null;
  scenarioRange: VariableForecast['scenarioRange'];
}

export function addFixedCosts(row: VariableForecast, report: FixedCostReport): CombinedFixedCosts | null {
  if (report.truncated) return { billed:null,scheduled:null,unresolved:null,monthEndTotal:null,scenarioRange:null };
  const rows = report.rows.filter(occurrence => occurrence.connectionId === row.connectionId &&
    occurrence.quoted.currency === row.currency);
  if (!rows.length) return null;
  const { billed,scheduled,unresolved,recordedInvoiceBilled } = totalsFor(row.currency,rows);
  const fixed = addDecimal(billed.amount,scheduled.amount);
  const combine = (variable: Money) => money(row.currency,addDecimal(variable.amount,fixed));
  return {
    billed,scheduled,unresolved,...(recordedInvoiceBilled && {recordedInvoiceBilled}),
    monthEndTotal: !unresolved && row.forecast ? combine(row.forecast) : null,
    scenarioRange: !unresolved && row.scenarioRange
      ? { low:combine(row.scenarioRange.low),high:combine(row.scenarioRange.high) } : null
  };
}

async function loadFixedCostsForPeriod(db: D1Database, periodStart: string, periodEnd: string) {
  const [contracts,links] = await Promise.all([
    listActiveContracts(db),loadPeriodContractLinks(db,periodStart,periodEnd)
  ]);
  return summarizeFixedCosts(contracts,links,periodStart,periodEnd);
}

async function loadScopedFixedCostsForPeriod(db: D1Database, periodStart: string, periodEnd: string, scope: ContractBillingScope) {
  const {contracts,links} = await loadScopedContractInputs(db,periodStart,periodEnd,scope);
  if (contracts.length > activeContractLimit) return {periodStart,periodEnd,rows:[],totals:[],truncated:true};
  return summarizeFixedCosts(contracts,links,periodStart,periodEnd,true);
}

export async function loadFixedCostForecast(db: D1Database, now = new Date(), scope?: ContractBillingScope): Promise<FixedCostReport> {
  const period = utcCalendarMonth(now.toISOString());
  const periodStart = period.periodStart.slice(0,10);
  const periodEnd = period.periodEnd.slice(0,10);
  return scope ? loadScopedFixedCostsForPeriod(db,periodStart,periodEnd,scope)
    : loadFixedCostsForPeriod(db,periodStart,periodEnd);
}

export async function loadScopedForecastFixedCosts(db: D1Database, row: VariableForecast & FixedCostForecastSource,
  reportingPeriod: { timeZone: string; periodStart: string; periodEnd: string }): Promise<CombinedFixedCosts | null> {
  const { timeZone,periodStart,periodEnd } = reportingPeriod;
  if (timeZone !== 'UTC' || !isContractDate(periodStart)) return null;
  const month = utcCalendarMonth(periodStart);
  if (month.periodStart.slice(0,10) !== periodStart || month.periodEnd.slice(0,10) !== periodEnd) return null;

  const anthropicUsage = row.providerId === 'anthropic' && row.method === 'utc_daily_usage_run_rate' &&
    utcDailyVariableCostSources.some(source => source.providerId === row.providerId && source.metricId === row.metricId &&
      source.sourceRef === row.sourceRef && source.currency === row.currency);
  const aimlapiWalletUsage = row.providerId === 'aimlapi' && row.method === 'utc_daily_reported_cost_run_rate';
  if (!(anthropicUsage || aimlapiWalletUsage) || !supportsFixedCosts(row)) return null;
  const scope = { connectionId: row.connectionId,currency: row.currency };
  return addFixedCosts(row,await loadScopedFixedCostsForPeriod(db,periodStart,periodEnd,scope));
}

export async function loadMonthlyForecastWithContracts(db: D1Database, options: ForecastOptions = {}) {
  const now = options.now ?? new Date();
  const report = await loadCurrentForecasts(db,{...options,now});
  const fixedCosts = report.rows.some(supportsFixedCosts) ? await loadFixedCostForecast(db,now) : null;
  const byPayer = Map.groupBy(fixedCosts?.rows ?? [],row => key(row.connectionId ?? '',row.quoted.currency));
  return { ...report,rows:report.rows.map(row => ({
    ...row,
    fixedCosts: fixedCosts && supportsFixedCosts(row)
      ? addFixedCosts(row,{...fixedCosts,rows:byPayer.get(key(row.connectionId,row.currency)) ?? []}) : null
  })) };
}

function dashboardForecastRows(rows: CurrentForecastRow[]) {
  const projected: CurrentForecastRow[] = [];
  const unavailableByReason = new Map<CurrentForecastRow['reason'], CurrentForecastRow>();
  const remaining: CurrentForecastRow[] = [];
  for (const row of rows) {
    if (row.forecast !== null) projected.push(row);
    else if (unavailableByReason.has(row.reason)) remaining.push(row);
    else unavailableByReason.set(row.reason, row);
  }
  return [...projected, ...unavailableByReason.values(), ...remaining].slice(0, dashboardLimit);
}

export async function loadDashboardForecast(db: D1Database,
  options: Pick<ForecastOptions, 'vercelConnectionId' | 'aimlapiConnectionId'> & { now: Date }): Promise<DashboardForecastReport> {
  const [variable, fixed] = await Promise.all([loadCurrentForecasts(db, options), loadFixedCostForecast(db, options.now)]);
  const rows = dashboardForecastRows(variable.rows).map(row => ({
    connectionId: row.connectionId, connectionLabel: row.connectionLabel, providerId: row.providerId,
    currency: row.currency, method:row.method, sourceRef:row.sourceRef, forecast: row.forecast,
    scenarioRange: row.scenarioRange, observedDays: row.observedDays,
    observedThrough: row.observedThrough, lastObservedAt: row.lastObservedAt, reason: row.reason,
    ...(row.reportingPeriod ? {reportingPeriod:row.reportingPeriod} : {}),
    fixedCosts: supportsFixedCosts(row) ? addFixedCosts(row,fixed) : null
  }));
  return {
    periodStart: variable.periodStart, periodEnd: variable.periodEnd, rows,
    anthropicCoverage:variable.anthropicCoverage,ociCoverage:variable.ociCoverage,
    openaiCoverage: variable.openaiCoverage,cloudflareCoverage: variable.cloudflareCoverage,
    ...(variable.cloudflareBillingCycle && {cloudflareBillingCycle:variable.cloudflareBillingCycle}),
    moonshotCoverage: variable.moonshotCoverage,githubCoverage: variable.githubCoverage,
    openrouterCoverage: variable.openrouterCoverage,vercelCoverage: variable.vercelCoverage,aimlapiCoverage: variable.aimlapiCoverage,
    truncated: variable.truncated, more: variable.rows.length > dashboardLimit,
    fixed: {
      totals: fixed.totals.slice(0, dashboardLimit), truncated: fixed.truncated, more: fixed.totals.length > dashboardLimit
    }
  };
}
