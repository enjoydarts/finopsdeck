import type { CollectionPage, CollectionSource, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { moonshotDailyPeriod, moonshotOrgId, moonshotReportingDay } from '../../../../../packages/plugin-sdk/src/ai-account-reads.ts';
import { accountKey, moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { costRecordWrites } from './cost-records.ts';
import type { CollectionJob } from './collector.ts';
import { historyDate } from './history.ts';
import { prepareMoonshotProductProof } from './moonshot-product-proof.ts';
import { moonshotProductReceiptWrite } from './moonshot-product-receipts.ts';
import { moonshotEmptyDailyBillVersion } from './moonshot-bill-coverage.ts';
import { moonshotCostAnomalyPendingWrite, revokeMismatchedMoonshotPending } from './moonshot-cost-anomaly-tracking.ts';

function sourceStatus(page: CollectionPage, id: string): CollectionSource['status'] | undefined {
  const matches = page.sources?.filter(source => source.id === id);
  const source = matches?.length === 1 ? matches[0] : undefined;
  return source && !source.error && !source.restriction ? source.status : undefined;
}

// Admin API money is a signed int64 in milli-cent or milli-fen, normalized by the adapter.
function nativeMoney(value: unknown): value is string {
  if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d{0,13})(?:\.\d{0,4}[1-9])?$/.test(value) || value === '-0') return false;
  const [whole,fraction = ''] = value.split('.');
  const minor = BigInt(whole + fraction.padEnd(5,'0'));
  return minor >= -(1n << 63n) && minor < (1n << 63n);
}

function canonicalTime(value: string) {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export async function moonshotBillingWrites(db: D1Database, job: CollectionJob, page: CollectionPage,
  records: readonly CostRecord[], observedAt: string, requestedAt: string, budgetEvidenceWrites?:D1PreparedStatement[]) {
  const evidence = page.moonshotBillingEvidence;
  if (!evidence || sourceStatus(page,'moonshot-admin-organization') !== 'available' ||
      !historyDate(evidence.reportedDate) || !canonicalTime(requestedAt) || !canonicalTime(observedAt) ||
      observedAt < requestedAt || typeof evidence.billingAccountId !== 'string') return [];
  const {currency,reportedDate,billingAccountId} = evidence;
  const [region,org,...extra] = billingAccountId.split('/');
  if (!org || !moonshotOrgId.test(org) || extra.length ||
      !(region === 'global' && currency === 'USD' || region === 'china' && currency === 'CNY')) return [];
  const native = moonshotReportingDay(reportedDate);
  // Requests that finish across 07:00 UTC+08 still cover the day selected on intake.
  if ((job.historyDate ?? moonshotDailyPeriod(requestedAt).reportedDate) !== reportedDate || native.readyAt > requestedAt) return [];

  const billingAccountKey = await accountKey('moonshot',billingAccountId);
  const sourceRef = currency === 'USD' ? 'https://platform.kimi.ai/docs/admin-api/billing-daily-bills' :
    'https://platform.kimi.com/docs/admin-api/billing-daily-bills';
  const sourceRecordKey = JSON.stringify([moonshotDailyCharge,billingAccountKey,reportedDate]);
  const writes: D1PreparedStatement[] = [];
  if (job.historyDate === undefined) {
    // The organization response identifies the payer even when both financial sources fail.
    // The payer update settles the prior balance episode before the new wallet receipt replaces its proof.
    // last_collected_at also fences a delayed switch after a newer unchanged identity.
    const payerWrite = db.prepare(`INSERT INTO moonshot_forecast_payers(connection_id,billing_account_key,currency,observed_at)
      SELECT c.id,?4,?5,?6 FROM connections c
      WHERE c.id=?1 AND c.generation=?2 AND c.lease_token=?3 AND c.provider_id='moonshot' AND c.status<>'paused'
        AND (c.last_collected_at IS NULL OR c.last_collected_at<?6)
      ON CONFLICT(connection_id) DO UPDATE SET billing_account_key=excluded.billing_account_key,
        currency=excluded.currency,observed_at=excluded.observed_at
      WHERE excluded.observed_at>moonshot_forecast_payers.observed_at AND
        (excluded.billing_account_key<>moonshot_forecast_payers.billing_account_key OR excluded.currency<>moonshot_forecast_payers.currency)`)
      .bind(job.connectionId,job.generation,job.leaseToken,billingAccountKey,currency,observedAt);
    writes.push(payerWrite);
    budgetEvidenceWrites?.push(payerWrite);
    writes.push(revokeMismatchedMoonshotPending(db,job,billingAccountKey,currency,observedAt));
  }
  const balanceRows = page.observations.filter(point => point.metricId === 'moonshot.admin_available_balance');
  const balance = balanceRows.length === 1 ? balanceRows[0] : undefined;
  if (!job.historyDate && sourceStatus(page,'moonshot-admin-account') === 'available' && balance &&
      balance.resourceId === 'account' && balance.coverage === 'account' && balance.source === 'api' &&
      balance.quality === 'actual' && balance.completeness === 'complete' && balance.kind === 'balance' &&
      balance.unit === 'money' && balance.currency === currency && balance.observedAt === observedAt && nativeMoney(balance.value) &&
      balance.periodStart === undefined && balance.periodEnd === undefined && balance.reportedDate === undefined &&
      balance.providerUpdatedAt === undefined && balance.resetAt === undefined && balance.costEvidence === undefined &&
      balance.quotaLimitKind === undefined && balance.quotaAccountId === undefined) {
    writes.push(db.prepare(`INSERT INTO moonshot_wallet_receipts
      (connection_id,generation,billing_account_key,currency,observed_at,latest_bill_day)
      SELECT c.id,c.generation,?,?,?,? FROM connections c
      WHERE c.id=? AND c.provider_id='moonshot' AND c.generation=? AND c.lease_token=? AND c.status<>'paused'
      ON CONFLICT (connection_id) DO UPDATE SET generation=excluded.generation,billing_account_key=excluded.billing_account_key,
        currency=excluded.currency,observed_at=excluded.observed_at,latest_bill_day=excluded.latest_bill_day
      WHERE excluded.generation>moonshot_wallet_receipts.generation OR
        (excluded.generation=moonshot_wallet_receipts.generation AND excluded.observed_at>moonshot_wallet_receipts.observed_at)`)
      .bind(billingAccountKey,currency,observedAt,reportedDate,job.connectionId,job.generation,job.leaseToken));
  }
  const daily = sourceStatus(page,'moonshot-admin-daily-bills');
  const charges = page.observations.filter(point => point.metricId === moonshotDailyCharge);
  const charge = charges.length === 1 ? charges[0] : undefined;
  const record = records.length === 1 ? records[0] : undefined;
  if (daily === 'available' && charge?.costEvidence?.billingAccountId === billingAccountId &&
      Object.keys(charge.costEvidence).length === 1 && charge.resetAt === undefined && record &&
      charge.source === 'api' && charge.kind === 'cost' && charge.quality === 'actual' && charge.unit === 'money' &&
      charge.coverage === 'account' && charge.resourceId === 'account' && charge.completeness === 'complete' &&
      charge.reportedDate === reportedDate && charge.observedAt === observedAt && charge.currency === currency &&
      charge.periodStart === native.periodStart && charge.periodEnd === native.periodEnd &&
      record.connectionId === job.connectionId && record.metricId === moonshotDailyCharge && record.mappingVersion === 'moonshot/1' &&
      record.grain === 'daily' && record.scope === 'account' && record.completeness === 'complete' &&
      record.serviceName === null && record.resourceId === null && record.focusInputVersion === null &&
      record.estimatedCost === null && record.manualCost === null && record.billingPeriodStart === null && record.billingPeriodEnd === null &&
      record.billingAccountKey === billingAccountKey && record.reportedDate === reportedDate && record.sourceRecordKey === sourceRecordKey &&
      record.sourceType === 'provider_api' && record.sourceRef === sourceRef && record.billingCurrency === currency &&
      record.sourceRevision === null && record.observedAt === observedAt && nativeMoney(record.reportedCost) &&
      !record.reportedCost.startsWith('-') && record.reportedCost === charge.value && record.billedCost === null && record.effectiveCost === null &&
      record.listCost === null && record.contractedCost === null && record.chargePeriodStart === native.periodStart &&
      record.chargePeriodEnd === native.periodEnd) {
    const billWrites = costRecordWrites(db,job,[record]);
    budgetEvidenceWrites?.push(...billWrites);
    writes.push(...billWrites);
    writes.push(moonshotProductReceiptWrite(db,job,record,prepareMoonshotProductProof(page,record)));
    if (job.historyDate === undefined && reportedDate === moonshotDailyPeriod(observedAt).reportedDate) {
      writes.push(moonshotCostAnomalyPendingWrite(db,job,record));
    }
  } else if (daily === 'no_data' && !charges.length && !records.length) {
    // The same source key lets an explicit empty revision supersede a charge without manufacturing zero.
    const empty:CostRecord = {
      connectionId:job.connectionId,sourceRecordKey,sourceRevision:null,mappingVersion:moonshotEmptyDailyBillVersion,
      focusInputVersion:null,sourceType:'provider_api',sourceRef,billingAccountKey,billingCurrency:currency,
      billingPeriodStart:null,billingPeriodEnd:null,chargePeriodStart:native.periodStart,chargePeriodEnd:native.periodEnd,
      reportedDate,billedCost:null,effectiveCost:null,listCost:null,contractedCost:null,reportedCost:null,
      estimatedCost:null,manualCost:null,serviceName:null,resourceId:null,metricId:moonshotDailyCharge,grain:'daily',
      scope:'account',completeness:'unknown',observedAt
    };
    const billWrites = costRecordWrites(db,job,[empty]);
    budgetEvidenceWrites?.push(...billWrites);
    writes.push(...billWrites);
    writes.push(moonshotProductReceiptWrite(db,job,empty,null));
  }
  return writes;
}
