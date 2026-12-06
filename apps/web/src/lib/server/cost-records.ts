import { activePosthogInvoice, posthogInvoiceNotVoided } from './posthog-invoice-voids.ts';
import { activeVercelTeamLedgerDay } from './vercel-billing-coverage.ts';
import { activeOpenRouterLedgerDay } from './openrouter-activity-evidence.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { utcCalendarMonth, type CollectionPage, type CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { githubPersonalSummaryUrl } from '../../../../../packages/providers/github/billing.ts';
import { aimlapiWalletCharge, calendarMonthSnapshotMetrics, elevenlabsWorkspaceCharge, falInvoiceAccountKeys, falInvoiceCharge, fastlyProductRegionCost, invoiceDocumentMetrics, moonshotDailyCharge, nanogptKeyCharge, plivoAccountCharge, twilioAccountCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { cloudflareDailyMetric } from './dashboard-reporting-day.ts';
import { providerResourceKey } from './provider-resource.ts';
import { activeGitHubPersonalLedgerDay, githubPersonalAbsenceVersion } from './github-cost-coverage.ts';
import { activeGitHubOrganizationLedgerDay, githubOrganizationAbsenceVersion } from './github-organization-cost-coverage.ts';
import { uncontradictedMoonshotBill } from './moonshot-bill-coverage.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';

const fields = {
  source_record_key:'sourceRecordKey',source_revision:'sourceRevision',mapping_version:'mappingVersion',
  focus_input_version:'focusInputVersion',source_type:'sourceType',source_ref:'sourceRef',billing_account_key:'billingAccountKey',
  billing_currency:'billingCurrency',billing_period_start:'billingPeriodStart',billing_period_end:'billingPeriodEnd',
  charge_period_start:'chargePeriodStart',charge_period_end:'chargePeriodEnd',billed_cost:'billedCost',effective_cost:'effectiveCost',
  reported_date:'reportedDate',
  list_cost:'listCost',contracted_cost:'contractedCost',reported_cost:'reportedCost',estimated_cost:'estimatedCost',manual_cost:'manualCost',
  service_name:'serviceName',resource_id:'resourceId',metric_id:'metricId',grain:'grain',scope:'scope',
  completeness:'completeness',observed_at:'observedAt'
} as const satisfies Record<string, keyof CostRecord>;
const fieldEntries = Object.entries(fields);
const columns = fieldEntries.map(([field]) => field);
const select = fieldEntries.map(([field, key]) => `m.${field} AS ${key}`).join(', ');
const ambiguousCloudflareCycle = 'cloudflare/ambiguous_cycle';
const ambiguousCloudflareDay = 'cloudflare/ambiguous_daily';

export async function cloudflareOmissionRecords(connectionId: string, observedAt: string, page: CollectionPage): Promise<CostRecord[]> {
  const omissions = page.cloudflareBillingOmissions;
  if (!omissions || !/^[a-f0-9]{32}$/.test(omissions.billingAccountId)) return [];
  const billingAccountKey = await accountKey('cloudflare',omissions.billingAccountId);
  const records = new Map<string,CostRecord>();
  for (const {currency,billingPeriodStart,chargePeriodStart} of omissions.charges) {
    if ((billingPeriodStart && billingPeriodStart > observedAt) || !/^[A-Z]{3}$/.test(currency)) continue;
    const daily = chargePeriodStart !== undefined;
    const date = chargePeriodStart?.slice(0,10);
    const chargePeriodEnd = daily ? new Date(Date.parse(chargePeriodStart) + 86_400_000).toISOString() : null;
    if (chargePeriodEnd && chargePeriodEnd > observedAt) continue;
    const mappingVersion = daily ? ambiguousCloudflareDay : ambiguousCloudflareCycle;
    const sourceRecordKey = JSON.stringify([mappingVersion,currency,daily ? chargePeriodStart : billingPeriodStart,observedAt]);
    records.set(sourceRecordKey,{
      connectionId,sourceRecordKey,sourceRevision:null,mappingVersion,focusInputVersion:null,sourceType:'provider_api',
      sourceRef:'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/',
      billingAccountKey,billingCurrency:currency,billingPeriodStart,billingPeriodEnd:null,chargePeriodStart:chargePeriodStart ?? null,chargePeriodEnd,
      ...(date && {reportedDate:date}),
      billedCost:null,effectiveCost:null,listCost:null,contractedCost:null,reportedCost:null,estimatedCost:null,manualCost:null,
      serviceName:null,resourceId:null,metricId:daily ? 'cloudflare.daily_billed_usage_cost' : 'cloudflare.current_period_billed_usage_cost',
      grain:daily ? 'daily' : 'billing_cycle',scope:'account',completeness:'partial',observedAt
    });
  }
  return [...records.values()];
}

const datedCloudflareLedger = `${cloudflareDailyMetric} AND m.grain='daily' AND m.scope='account' AND m.source_type='provider_api'`;
export const cloudflareReceiptJoin = `LEFT JOIN cloudflare_daily_billing_receipts cfReceipt
  ON ${datedCloudflareLedger} AND cfReceipt.connection_id=m.connection_id
  AND cfReceipt.charge_date=substr(m.charge_period_start,1,10)`;

function receiptCharge(currency:string,amount:string) {
  return `EXISTS (SELECT 1 FROM json_each(cfReceipt.charges) line WHERE CASE WHEN line.type='array' THEN
    line.value ->> '$[0]' = ${currency} AND line.value ->> '$[1]' = m.metric_id
    AND (line.value ->> '$[2]' IS NULL OR line.value ->> '$[2]' = ${amount}) END)`;
}

function cloudflareLedgerAt(asOf?: string) {
  const latestPeer = `NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts peer
    WHERE peer.billing_account_key=m.billing_account_key AND peer.charge_date=substr(m.charge_period_start,1,10)
      AND peer.observed_at>m.observed_at ${asOf ? `AND peer.observed_at<=${asOf}` : ''})`;
  const notOmitted = `NOT EXISTS (SELECT 1 FROM cost_records omission WHERE omission.billing_account_key=m.billing_account_key
    AND omission.reported_date=substr(m.charge_period_start,1,10) AND omission.billing_currency=m.billing_currency
    AND omission.mapping_version='${ambiguousCloudflareDay}' AND omission.observed_at>=m.observed_at
    ${asOf ? `AND omission.observed_at<=${asOf}` : ''})`;
  return `(NOT (${datedCloudflareLedger}) OR (${latestPeer} AND ((cfReceipt.connection_id IS NULL AND ${notOmitted}) OR (
    m.observed_at=cfReceipt.observed_at AND m.billing_account_key=cfReceipt.billing_account_key
    AND m.completeness IN ('complete','partial') AND ${receiptCharge('m.billing_currency','m.billed_cost')}))))`;
}

export const activeCloudflareLedger = cloudflareLedgerAt();

export const activeCloudflareDailyObservation = `(NOT (${cloudflareDailyMetric} AND m.coverage='account' AND m.kind='cost'
  AND m.source='api' AND m.quality='actual') OR NOT EXISTS (
    SELECT 1 FROM cloudflare_daily_billing_receipts cfReceipt WHERE cfReceipt.connection_id=m.connection_id
      AND cfReceipt.charge_date=COALESCE(m.reported_date,substr(m.period_start,1,10))
      AND NOT (cfReceipt.observed_at=m.observed_at AND cfReceipt.billing_account_key IS NOT NULL
        AND m.completeness IN ('complete','partial') AND ${receiptCharge('m.currency','m.value')})))`;

const fastlyDetailResource = `substr(m.resource_id,length('invoice-product-region/') + 1)`;
export const fastlyInvoiceResource = `CASE m.metric_id WHEN 'fastly.invoiced_amount' THEN m.resource_id
  ELSE 'invoice/' || substr(${fastlyDetailResource},1,instr(${fastlyDetailResource},'/') - 1) END`;
export const latestFastlyInvoice = `(m.metric_id NOT IN ('fastly.invoiced_amount','${fastlyProductRegionCost}') OR EXISTS (
  SELECT 1 FROM cost_records invoice
  WHERE invoice.connection_id = m.connection_id AND invoice.metric_id = 'fastly.invoiced_amount'
    AND invoice.resource_id = ${fastlyInvoiceResource}
    AND invoice.billing_currency = m.currency AND invoice.observed_at = m.observed_at
))`;

export const leasewebInvoiceAmounts = `'leaseweb.invoice_total','leaseweb.invoice_subtotal','leaseweb.invoice_tax'`;
const leasewebInvoiceMatch = `invoice.connection_id = m.connection_id AND invoice.resource_id = m.resource_id
  AND invoice.metric_id = 'leaseweb.invoice_total'`;
const withdrawnLeasewebInvoice = `invoice.mapping_version = 'leaseweb/cancelled_invoice'`;

// The issue date is independent of the collection revision. Outstanding amounts are observed only in snapshots.
export const currentLeasewebInvoiceRows = `
  FROM (SELECT DISTINCT connection_id,resource_id FROM metric_current WHERE metric_id = 'leaseweb.invoice_total') tracked
  JOIN cost_records invoice ON invoice.connection_id = tracked.connection_id AND invoice.resource_id = tracked.resource_id
    AND invoice.metric_id = 'leaseweb.invoice_total' AND NOT ${withdrawnLeasewebInvoice}
  JOIN observations m ON ${leasewebInvoiceMatch} AND m.currency = invoice.billing_currency AND m.observed_at = invoice.observed_at
  WHERE m.metric_id IN (${leasewebInvoiceAmounts})`;

export const activeLeasewebAmounts = `(
  (m.metric_id NOT IN (${leasewebInvoiceAmounts},'leaseweb.invoice_open_amount')
    OR NOT EXISTS (SELECT 1 FROM cost_records invoice WHERE ${leasewebInvoiceMatch}
      AND (${withdrawnLeasewebInvoice} OR invoice.billing_currency <> m.currency
        OR (m.metric_id <> 'leaseweb.invoice_open_amount' AND invoice.observed_at <> m.observed_at))))
  AND (m.metric_id NOT IN ('leaseweb.monthly_invoice_total','leaseweb.monthly_invoice_subtotal','leaseweb.monthly_invoice_tax')
    OR NOT EXISTS (SELECT 1 FROM observations item JOIN cost_records invoice
      ON invoice.connection_id = item.connection_id AND invoice.resource_id = item.resource_id AND invoice.metric_id = item.metric_id
      WHERE item.connection_id = m.connection_id AND item.metric_id = 'leaseweb.invoice_total' AND item.currency = m.currency
        AND item.observed_at = m.observed_at AND item.reported_date >= substr(m.period_start,1,10)
        AND item.reported_date < substr(m.period_end,1,10) AND invoice.observed_at > m.observed_at
        AND (${withdrawnLeasewebInvoice} OR NOT EXISTS (SELECT 1 FROM observations revised
          WHERE revised.connection_id = invoice.connection_id AND revised.resource_id = invoice.resource_id
            AND revised.metric_id = invoice.metric_id AND revised.currency = m.currency AND revised.observed_at = invoice.observed_at
            AND revised.reported_date >= substr(m.period_start,1,10) AND revised.reported_date < substr(m.period_end,1,10)))))
)`;

export const currentNorthflankDailyCurrency = `(m.metric_id <> 'northflank.daily_cost' OR NOT EXISTS (
  SELECT 1 FROM cost_records daily WHERE daily.connection_id = m.connection_id
    AND daily.source_record_key = json_array(m.metric_id,m.resource_id,m.period_start,m.period_end)
    AND daily.billing_currency <> m.currency
))`;

export const novitaInvoiceMetrics = "m.metric_id GLOB 'novita.invoice_*'";

// An issued revision or cancellation supersedes older copies from the same account.
export function activeNovitaInvoice(alias: 'm' | 'invoice') {
  return `(${alias}.metric_id <> 'novita.invoice_gross' OR
    (${alias}.mapping_version = 'novita/2' AND NOT EXISTS (
      SELECT 1 FROM cost_records revised WHERE revised.metric_id = 'novita.invoice_gross'
        AND revised.source_record_key = ${alias}.source_record_key
        AND (revised.observed_at > ${alias}.observed_at OR
          (revised.observed_at = ${alias}.observed_at AND revised.mapping_version = 'novita/cancelled_invoice'))
    )))`;
}

const novitaObservation = `invoice.connection_id = m.connection_id AND invoice.resource_id = m.resource_id
  AND invoice.metric_id = 'novita.invoice_gross' AND invoice.observed_at = m.observed_at
  AND invoice.billing_currency = m.currency AND ${activeNovitaInvoice('invoice')}`;

export const activeNovitaAmounts = `(NOT (${novitaInvoiceMetrics}) OR EXISTS (
  SELECT 1 FROM cost_records invoice WHERE ${novitaObservation}
))`;

export const auditedCostObservations = `(
  (m.source <> 'api' OR m.metric_id NOT IN ('vercel.daily_billed_cost','vercel.daily_effective_cost',
      'vercel.daily_consumed_quantity','vercel.daily_pricing_quantity') OR
    (substr(m.period_start,11) IN ('T07:00:00.000Z','T08:00:00.000Z')
      AND substr(m.period_end,11) IN ('T07:00:00.000Z','T08:00:00.000Z')))
  AND (m.metric_id NOT IN ('heroku.invoice_total','heroku.invoice_charges','heroku.invoice_credits') OR NOT EXISTS (
    SELECT 1 FROM cost_records legacy WHERE legacy.connection_id = m.connection_id AND legacy.resource_id = m.resource_id
      AND legacy.metric_id = 'heroku.invoice_total' AND legacy.mapping_version = 'heroku/legacy_invoice'
      AND legacy.observed_at = m.observed_at
  ))
  AND (m.metric_id NOT IN ('aircloud.daily_cost','aircloud.daily_billable_seconds','aircloud.daily_usage_records',
    'atlas_cloud.daily_model_cost','brightdata.daily_cost','brightdata.daily_product_cost') OR EXISTS (
    SELECT 1 FROM cost_records daily WHERE daily.connection_id = m.connection_id AND daily.resource_id IS NULL
      AND daily.metric_id = CASE m.metric_id WHEN 'aircloud.daily_billable_seconds' THEN 'aircloud.daily_cost'
        WHEN 'aircloud.daily_usage_records' THEN 'aircloud.daily_cost' WHEN 'brightdata.daily_product_cost' THEN 'brightdata.daily_cost'
        ELSE m.metric_id END
      AND daily.mapping_version IN ('aircloud/2','atlas_cloud/2','brightdata/2') AND daily.observed_at = m.observed_at
      AND daily.charge_period_start = m.period_start AND daily.charge_period_end = m.period_end
      AND (daily.billing_currency = m.currency OR (m.unit <> 'money' AND m.currency = ''))
  ))
  AND (m.metric_id <> '${aimlapiWalletCharge}' OR EXISTS (
    SELECT 1 FROM cost_records posted WHERE posted.connection_id = m.connection_id
      AND posted.metric_id = m.metric_id AND posted.observed_at = m.observed_at
      AND posted.charge_period_start = m.period_start AND posted.charge_period_end = m.period_end
      AND posted.billing_currency = m.currency
      AND posted.billing_account_key IS NOT NULL AND posted.mapping_version = 'aimlapi/2'
  ))
  AND (m.metric_id <> '${falInvoiceCharge}' OR EXISTS (
    SELECT 1 FROM cost_records invoice WHERE invoice.connection_id = m.connection_id AND invoice.metric_id = m.metric_id
      AND invoice.resource_id = m.resource_id AND invoice.observed_at = m.observed_at AND invoice.billing_currency = m.currency
      AND invoice.mapping_version = 'fal/1'
  ))
)`;

export const currentNovitaInvoiceRows = `
  FROM (SELECT DISTINCT connection_id,resource_id FROM metric_current WHERE metric_id = 'novita.invoice_gross') tracked
  JOIN observations m ON m.connection_id = tracked.connection_id AND m.resource_id = tracked.resource_id
  JOIN cost_records invoice ON ${novitaObservation}
  WHERE ${novitaInvoiceMetrics}`;

export function costRecordWrites(db: D1Database, job: { connectionId:string; generation:number; leaseToken:string; historyDate?:string }, records: readonly CostRecord[]) {
  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < records.length; offset += 64) {
    const batch = records.slice(offset,offset + 64).filter(record => record.connectionId === job.connectionId);
    const rows = batch.map(record => fieldEntries.map(([,key]) => record[key] ?? null));
    if (rows.length === 0) continue;
    const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
      WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
    // A dated report and a current-cycle snapshot can describe the same product and day.
    // Keep the receipt's revision, even when the next snapshot introduces a different currency or product.
    const cloudflare = batch.some(record => record.metricId.startsWith('cloudflare.daily_') &&
      record.metricId.endsWith('billed_usage_cost') && record.grain === 'daily' && record.scope === 'account');
    const input = (column:keyof typeof fields) => `r.value ->> '$[${columns.indexOf(column)}]'`;
    const inputCharge = `${input('metric_id')} GLOB 'cloudflare.daily_*billed_usage_cost'
      AND ${input('scope')}='account' AND ${input('grain')}='daily'`;
    const allowCharge = cloudflare ? `AND (NOT (${inputCharge}) OR NOT EXISTS (
      SELECT 1 FROM cloudflare_daily_billing_receipts receipt WHERE receipt.connection_id=c.id
        AND receipt.charge_date=substr(${input('charge_period_start')},1,10)
        AND (${input('completeness')}='unknown' OR ${input('mapping_version')}='${ambiguousCloudflareDay}'
          OR receipt.observed_at>=${input('observed_at')})))` : '';
    const allowInvoice = batch.some(record => record.metricId === 'posthog.invoice_total')
      ? `AND (${input('metric_id')} <> 'posthog.invoice_total'
        OR ${posthogInvoiceNotVoided(input('billing_account_key'),input('resource_id'))})` : '';
    statements.push(db.prepare(`INSERT INTO cost_records (connection_id, ${columns.join(', ')})
      SELECT c.id, ${columns.map((_,index) => `r.value ->> '$[${index}]'`).join(', ')}
      FROM connections c CROSS JOIN json_each(?) r
      WHERE c.id = ? AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard} ${allowCharge} ${allowInvoice}
      ON CONFLICT (connection_id, source_record_key) DO UPDATE SET
        ${columns.slice(1).map(column => `${column} = excluded.${column}`).join(', ')}
      WHERE ${cloudflare ? `(excluded.metric_id GLOB 'cloudflare.daily_*billed_usage_cost' AND excluded.scope='account'
          AND excluded.grain='daily' AND excluded.completeness IN ('complete','partial') AND cost_records.completeness='unknown') OR` : ''}
        COALESCE(excluded.source_revision,excluded.observed_at) > COALESCE(cost_records.source_revision,cost_records.observed_at)
        OR (COALESCE(excluded.source_revision,excluded.observed_at) = COALESCE(cost_records.source_revision,cost_records.observed_at)
          AND excluded.observed_at > cost_records.observed_at)
    `).bind(JSON.stringify(rows),job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : [])));
    const withdrawals = batch.filter(record => record.mappingVersion === 'novita/cancelled_invoice')
      .map(record => [record.sourceRecordKey,record.observedAt]);
    if (!withdrawals.length) continue;
    // Preserve a confirmed void on existing copies if the connection that observed it is removed later.
    statements.push(db.prepare(`WITH withdrawn AS (
      SELECT value ->> '$[0]' AS record_key,value ->> '$[1]' AS received_at FROM json_each(?)
    )
    UPDATE cost_records AS prior SET billed_cost = NULL,reported_cost = NULL,source_revision = NULL,
      billing_period_start = NULL,billing_period_end = NULL,mapping_version = 'novita/cancelled_invoice',
      observed_at = (SELECT max(received_at) FROM withdrawn WHERE record_key = prior.source_record_key)
    WHERE prior.metric_id = 'novita.invoice_gross' AND prior.connection_id <> ?
      AND EXISTS (SELECT 1 FROM withdrawn w WHERE w.record_key = prior.source_record_key AND w.received_at >= prior.observed_at)
      AND EXISTS (SELECT 1 FROM connections c WHERE c.id = ? AND c.provider_id = 'novita'
        AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard})`)
      .bind(JSON.stringify(withdrawals),job.connectionId,job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : [])));
  }
  return statements;
}

export async function retireFalInvoiceCharges(db: D1Database,
  job: {connectionId:string;generation:number;leaseToken:string;observedAt:string;historyDate?:string}, page: CollectionPage,
  period: {periodStart:string;periodEnd:string}) {
  const source = page.sources?.find(source => source.id === 'fal-focus-invoice');
  if (!source || source.status === 'unavailable') return [];
  const accounts = await falInvoiceAccountKeys(page.observations);
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills
    WHERE connection_id = c.id AND status = 'pending' AND next_date = ?)` : '';
  // A successful export replaces prior coverage over the same charge month. An empty
  // export only establishes the scope of this connection. Preserve the old evidence.
  return [db.prepare(`UPDATE cost_records SET mapping_version = 'fal/superseded'
    WHERE metric_id = '${falInvoiceCharge}' AND mapping_version = 'fal/1'
      AND charge_period_start >= ? AND charge_period_end <= ? AND observed_at < ?
      AND (connection_id = ? OR billing_account_key IN (SELECT value FROM json_each(?)))
      AND EXISTS (SELECT 1 FROM connections c WHERE c.id = ? AND c.provider_id = 'fal'
        AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused' ${historyGuard})`)
    .bind(period.periodStart,period.periodEnd,job.observedAt,job.connectionId,JSON.stringify(accounts),
      job.connectionId,job.generation,job.leaseToken,...(job.historyDate ? [job.historyDate] : []))];
}

export async function loadConnectionCostRecords(db: D1Database, connectionId: string, options: {resourceId?:string;limit?:number} = {}) {
  const scoped = options.resourceId !== undefined;
  const response = await db.prepare(`SELECT m.connection_id AS connectionId, ${select} FROM cost_records m ${cloudflareReceiptJoin}
    WHERE ${activeCloudflareLedger} AND m.connection_id = ? AND (m.metric_id <> 'vercel.daily_billed_cost' OR m.mapping_version = 'vercel/2')
      AND m.mapping_version NOT IN ('${ambiguousCloudflareCycle}','${ambiguousCloudflareDay}')
      AND (m.grain <> 'billing_cycle' OR m.metric_id NOT GLOB 'cloudflare.*_billed_usage_cost' OR NOT EXISTS (
        SELECT 1 FROM cost_records omission WHERE omission.connection_id=m.connection_id
          AND omission.mapping_version='${ambiguousCloudflareCycle}' AND omission.billing_currency=m.billing_currency
          AND omission.billing_period_start IS m.billing_period_start
          AND omission.observed_at>m.observed_at AND omission.billing_account_key=m.billing_account_key
      ))
      AND m.mapping_version NOT IN ('upstash/1','upstash/unclassified','leaseweb/cancelled_invoice',
      'apify/legacy_cycle_snapshot','dnsimple/legacy_issue_day','heroku/legacy_invoice','novita/legacy_payable',
      'aircloud/legacy_daily','atlas_cloud/legacy_daily','brightdata/legacy_daily','fal/superseded',
      '${githubPersonalAbsenceVersion}','${githubOrganizationAbsenceVersion}')
      AND ${activeNovitaInvoice('m')} AND ${activePosthogInvoice('m')} AND ${activeGitHubPersonalLedgerDay()} AND ${activeGitHubOrganizationLedgerDay()}
      AND ${activeVercelTeamLedgerDay()}
      AND ${activeOpenRouterLedgerDay()}
      AND (m.metric_id<>'${moonshotDailyCharge}' OR (m.reported_cost IS NOT NULL AND ${uncontradictedMoonshotBill('m')}))
      ${scoped ? "AND m.scope = 'resource' AND m.resource_id = ?" : ''}
    ORDER BY COALESCE(m.charge_period_start,m.billing_period_start,m.reported_date,
      CASE WHEN m.metric_id IN (SELECT value FROM json_each(?)) THEN m.source_revision END,m.observed_at) DESC,
      m.observed_at DESC,m.source_record_key LIMIT ?`)
    .bind(connectionId,...(scoped ? [options.resourceId!] : []),JSON.stringify([...invoiceDocumentMetrics]),options.limit ?? 100).all<CostRecord>();
  // Billing account hashes and stable source keys are internal reconciliation metadata.
  return response.results.map(({billingAccountKey: _account, sourceRecordKey: _key, ...record}) => record);
}

export interface MonthlyRow extends CostRecord {providerId:string;cloudflareDated?:number;possibleGitHubOrganizations?:number|null}
interface ConnectedScope {id:string;providerId:string}
type Totals = {currency:string; amount:string}[];
type CostAxis = 'billedCost' | 'reportedCost';

export interface BillingCycleSpend {
  providerId: string;
  connectionId: string;
  periodStart: string;
  periodEnd: string | null;
  latest: string;
  totals: Totals;
  unavailableCurrencies?: string[];
  products: {metricId:string;currency:string;amount:string}[];
  partial: boolean;
}

export function sumCurrency(rows: readonly MonthlyRow[], axis: CostAxis = 'billedCost'): Totals {
  const sums = new Map<string,string>();
  for (const row of rows) {
    const amount = row[axis];
    if (amount !== null) sums.set(row.billingCurrency,addDecimal(sums.get(row.billingCurrency) ?? '0',amount));
  }
  return [...sums].sort(([a],[b]) => a.localeCompare(b)).map(([currency,amount]) => ({currency,amount}));
}

export function selectMonthlyCostRows(rows: readonly MonthlyRow[], connections: readonly ConnectedScope[]) {
  const providers = Map.groupBy(connections,connection => connection.providerId);
  const personalGitHubConnections = new Set(rows.filter(row => row.providerId === 'github' &&
    row.metricId === 'github.daily_metered_cost' && row.scope === 'account' && row.sourceRef === githubPersonalSummaryUrl &&
    /^[a-f0-9]{64}$/.test(row.billingAccountKey ?? '')).map(row => row.connectionId));
  const possibleGitHubOrganizations = providers.get('github')?.filter(connection => !personalGitHubConnections.has(connection.id)).length ?? 0;
  // A complete account report replaces its earlier currency partition.
  const snapshots = Map.groupBy(rows.filter(row => row.billingAccountKey &&
      (calendarMonthSnapshotMetrics.has(row.metricId) || row.metricId === 'aircloud.daily_cost' || row.metricId === plivoAccountCharge)),
    row => JSON.stringify([row.metricId,row.billingAccountKey,row.billingPeriodStart ?? row.chargePeriodStart]));
  const superseded = new Set<MonthlyRow>();
  // A dated account receipt covers the whole day, including its original currency partition.
  const cloudflareDayKey = (row:MonthlyRow) => JSON.stringify([row.billingAccountKey,row.chargePeriodStart]);
  const cloudflareDays = new Map<string,MonthlyRow>();
  for (const row of rows) {
    if (!row.cloudflareDated) continue;
    const key = cloudflareDayKey(row);
    const previous = cloudflareDays.get(key);
    if (!previous || row.observedAt > previous.observedAt ||
        row.observedAt === previous.observedAt && row.connectionId < previous.connectionId) cloudflareDays.set(key,row);
  }
  if (cloudflareDays.size) for (const row of rows) {
    if (row.providerId !== 'cloudflare' || row.scope !== 'account' || row.grain !== 'daily' ||
        row.sourceType !== 'provider_api' || !/^cloudflare\.daily_.*billed_usage_cost$/.test(row.metricId)) continue;
    const active = cloudflareDays.get(cloudflareDayKey(row));
    if (active && (!row.cloudflareDated || row.observedAt !== active.observedAt || row.connectionId !== active.connectionId)) superseded.add(row);
  }
  for (const group of snapshots.values()) {
    const latest = group.sort(latestFirst)[0]!;
    for (const row of group) {
      if (row.connectionId !== latest.connectionId || row.observedAt !== latest.observedAt ||
          row.sourceRevision !== latest.sourceRevision) superseded.add(row);
    }
  }
  const scoped = new Map<string,MonthlyRow[]>();
  let ambiguous = false;
  for (const row of rows) {
    if (superseded.has(row) || [elevenlabsWorkspaceCharge,falInvoiceCharge,twilioAccountCharge].includes(row.metricId)) continue;
    const identity = row.metricId === nanogptKeyCharge ? row.billingAccountKey : row.scope === 'resource' && row.resourceId
      ? providerResourceKey(row.providerId,row.connectionId,row.resourceId) : row.billingAccountKey;
    // Account reports without a stable identity are ambiguous if another connection can overlap them.
    const possibleAccounts = row.providerId === 'github' && row.metricId === 'github.daily_metered_cost' &&
      row.sourceRef === 'https://docs.github.com/en/rest/billing/usage#get-billing-usage-summary-for-an-organization'
      ? row.possibleGitHubOrganizations ?? possibleGitHubOrganizations : providers.get(row.providerId)?.length ?? 0;
    if (!identity && possibleAccounts > 1) {
      ambiguous = true;
      continue;
    }
    const key = JSON.stringify([row.providerId,row.scope,identity ?? row.connectionId,row.billingCurrency]);
    const group = scoped.get(key) ?? [];
    group.push(row);
    scoped.set(key,group);
  }
  const selected: MonthlyRow[] = [];
  for (const group of scoped.values()) {
    const rollup = group.filter(row => row.grain === 'month_to_date').sort(latestFirst)[0];
    if (rollup) selected.push(rollup);
    const byDay = Map.groupBy(group.filter(row => row.grain === 'daily' && (row.chargePeriodStart || row.reportedDate) &&
      (!rollup || row.chargePeriodStart && row.chargePeriodStart >= rollup.observedAt)),
    row => row.chargePeriodStart ?? row.reportedDate);
    for (const day of byDay.values()) {
      const latest = day.sort(latestFirst)[0]!;
      const snapshot = day.filter(row => row.connectionId === latest.connectionId && row.observedAt === latest.observedAt);
      // The latest complete source revision supplies either one aggregate or disjoint products.
      const aggregate = snapshot.find(row => row.metricId === 'cloudflare.daily_billed_usage_cost');
      selected.push(...(aggregate ? [aggregate] : snapshot));
    }
  }
  // An account report and a resource report in the same currency may cover the same spend.
  const providerCurrency = (row: MonthlyRow) => JSON.stringify([row.providerId,row.billingCurrency]);
  const accounts = new Set(selected.filter(row => row.scope === 'account').map(providerCurrency));
  // OCI daily reports can include child tenancies. Qdrant monthly summaries do not identify covered child accounts.
  const accountWindows = Map.groupBy(selected.filter(row => row.scope === 'account' &&
    ((row.providerId === 'oci' && row.grain === 'daily') || row.metricId === 'qdrant.monthly_metered_cost')),
    row => row.providerId === 'oci'
      ? JSON.stringify([row.providerId,row.billingCurrency,row.chargePeriodStart])
      : JSON.stringify([row.providerId,row.billingPeriodStart]));
  const overlapping = new Set<MonthlyRow>();
  for (const rows of accountWindows.values()) {
    if (new Set(rows.map(row => row.billingAccountKey ?? row.connectionId)).size > 1) {
      for (const row of rows) overlapping.add(row);
    }
  }
  const billable = selected.filter(row => !overlapping.has(row) && (row.scope === 'account' || !accounts.has(providerCurrency(row))));
  // Account and organization exports can both contain the same pooled billing customer.
  const falMonths = Map.groupBy(rows.filter(row => row.metricId === falInvoiceCharge && row.billingAccountKey && row.chargePeriodStart),
    row => JSON.stringify([row.billingAccountKey,row.chargePeriodStart!.slice(0,7)]));
  for (const rows of falMonths.values()) {
    const latest = rows.sort(latestFirst)[0]!;
    const snapshot = rows.filter(row => row.connectionId === latest.connectionId && row.observedAt === latest.observedAt);
    selected.push(...snapshot);
    billable.push(...snapshot);
  }
  // A verified parent report includes all its children for the day. Accounts
  // underneath another owner can still contribute in the same currency.
  const twilioDays = Map.groupBy(rows.filter(row => row.metricId === twilioAccountCharge && row.billingAccountKey && row.chargePeriodStart),
    row => JSON.stringify([row.billingAccountKey,row.chargePeriodStart]));
  for (const family of twilioDays.values()) {
    const parent = family.filter(row => row.scope === 'account').sort(latestFirst)[0];
    const independent = parent ? [parent] :
      [...Map.groupBy(family,row => row.resourceId?.toLowerCase()).values()].map(rows => rows.sort(latestFirst)[0]!);
    selected.push(...independent);
    billable.push(...independent);
  }
  // Consolidated and child credentials can report the same native workspace day.
  const workspaceDays = Map.groupBy(rows.filter(row => row.metricId === elevenlabsWorkspaceCharge && row.resourceId && row.chargePeriodStart),
    row => JSON.stringify([row.resourceId,row.chargePeriodStart]));
  for (const group of workspaceDays.values()) {
    const latest = group.sort(latestFirst)[0]!;
    const snapshot = group.filter(row => row.connectionId === latest.connectionId && row.observedAt === latest.observedAt);
    selected.push(...snapshot);
    billable.push(...snapshot);
  }
  return {selected,billable,ambiguous:ambiguous || billable.length < selected.length};
}

export function summarizeCostRows(rows: readonly MonthlyRow[], connections: readonly ConnectedScope[]) {
  const {billable:selected} = selectMonthlyCostRows(rows.filter(row => row.billedCost !== null),connections);
  return summarizeBilledRows(selected);
}

function summarizeBilledRows(selected: readonly MonthlyRow[]) {
  const byConnection = Object.fromEntries([...Map.groupBy(selected,row => row.connectionId)]
    .map(([id, costs]) => [id,sumCurrency(costs)]));
  const byProvider = Object.fromEntries([...Map.groupBy(selected,row => row.providerId)]
    .map(([id,costs]) => [id,sumCurrency(costs)]));
  const latest = selected.reduce<string | null>((value, row) => value === null || row.observedAt > value ? row.observedAt : value,null);
  return {totals:sumCurrency(selected),byConnection,byProvider,coveredConnections:Object.keys(byConnection).length,latest};
}

function mayDescribeSameCost(billed: MonthlyRow, reported: MonthlyRow) {
  if (billed.billingAccountKey && reported.billingAccountKey && billed.billingAccountKey !== reported.billingAccountKey) return false;
  if (billed.scope === 'resource' && reported.scope === 'resource' && billed.connectionId === reported.connectionId &&
      billed.resourceId && reported.resourceId && billed.resourceId !== reported.resourceId) return false;
  const billedStart = billed.chargePeriodStart ?? billed.billingPeriodStart;
  const reportedStart = reported.chargePeriodStart ?? reported.billingPeriodStart;
  const billedEnd = billed.chargePeriodEnd ?? billed.observedAt;
  const reportedEnd = reported.chargePeriodEnd ?? reported.observedAt;
  return (!billedStart || reportedEnd > billedStart) && (!reportedStart || billedEnd > reportedStart);
}

function latestFirst(a: MonthlyRow, b: MonthlyRow) {
  return (b.sourceRevision ?? b.observedAt).localeCompare(a.sourceRevision ?? a.observedAt) ||
    b.observedAt.localeCompare(a.observedAt) || a.connectionId.localeCompare(b.connectionId);
}

export async function loadBillingCycleCosts(db: D1Database, asOf: string,
  scope?: {providerId:string;connectionIds:readonly string[]}): Promise<BillingCycleSpend[]> {
  const result = await db.prepare(`WITH ranked AS (
    SELECT m.connection_id AS connectionId, c.provider_id AS providerId, ${select},
      DENSE_RANK() OVER (PARTITION BY c.provider_id,m.billing_account_key,
        CASE WHEN m.billing_account_key IS NULL THEN m.connection_id END ORDER BY m.billing_period_start DESC) AS cycleRank
    FROM cost_records m JOIN connections c ON c.id = m.connection_id
    WHERE m.grain = 'billing_cycle' AND m.scope = 'account' AND m.billing_period_start <= ? AND m.observed_at <= ?
      AND (m.billed_cost IS NOT NULL OR m.reported_cost IS NOT NULL OR m.mapping_version = '${ambiguousCloudflareCycle}')
      AND (m.mapping_version <> '${ambiguousCloudflareCycle}' OR NOT EXISTS (
        SELECT 1 FROM cost_records revision WHERE revision.mapping_version='${ambiguousCloudflareCycle}'
          AND revision.connection_id=m.connection_id AND revision.billing_period_start=m.billing_period_start
          AND revision.billing_currency=m.billing_currency AND revision.observed_at>m.observed_at AND revision.observed_at<=?
      ))
      AND c.provider_id <> 'fixture'
      ${scope ? 'AND c.provider_id = ? AND m.connection_id IN (SELECT value FROM json_each(?))' : ''}
  ) SELECT * FROM ranked WHERE cycleRank = 1 LIMIT 5001`)
    .bind(asOf,asOf,asOf,...(scope ? [scope.providerId,JSON.stringify(scope.connectionIds)] : [])).all<MonthlyRow>();
  if (result.results.length > 5000) return [];

  const cycles: BillingCycleSpend[] = [];
  const accounts = Map.groupBy(result.results,row => JSON.stringify([row.providerId,row.billingAccountKey ?? row.connectionId]));
  for (const account of accounts.values()) {
    // A collection contains a complete partition of the products visible in that response.
    // Replace it as a snapshot so older products or overlapping connections never inflate the total.
    const latest = account.toSorted((a,b) => b.observedAt.localeCompare(a.observedAt) || latestFirst(a,b))[0]!;
    if (latest.billingPeriodEnd && latest.billingPeriodEnd <= asOf) continue;
    const snapshot = account.filter(row => row.connectionId === latest.connectionId && row.observedAt === latest.observedAt);
    const omittedCurrencies = new Set(account.filter(row=>row.observedAt===latest.observedAt &&
      row.mappingVersion===ambiguousCloudflareCycle).map(row=>row.billingCurrency));
    const selected = [...Map.groupBy(snapshot,row => row.billingCurrency).values()].flatMap(currency => {
      const aggregate = currency.find(row => row.metricId === 'cloudflare.current_period_billed_usage_cost' && row.billedCost !== null);
      return aggregate ? [aggregate] : currency;
    });
    const billed = sumCurrency(selected.filter(row=>!omittedCurrencies.has(row.billingCurrency)));
    const totals = billed.length || latest.providerId !== 'railway' ? billed : sumCurrency(selected,'reportedCost');
    if (!totals.length && !omittedCurrencies.size) continue;
    const products = selected.filter(row => row.billedCost !== null && row.metricId !== 'cloudflare.current_period_billed_usage_cost')
      .sort((a,b) => a.metricId.localeCompare(b.metricId) || a.billingCurrency.localeCompare(b.billingCurrency))
      .map(row => ({metricId:row.metricId,currency:row.billingCurrency,amount:row.billedCost!}));
    cycles.push({providerId:latest.providerId,connectionId:latest.connectionId,periodStart:latest.billingPeriodStart!,
      periodEnd:latest.billingPeriodEnd,latest:latest.observedAt,totals,products,
      ...(omittedCurrencies.size && {unavailableCurrencies:[...omittedCurrencies].sort()}),
      partial:selected.some(row => row.billedCost === null || row.completeness === 'partial')});
  }
  return cycles.sort((a,b) => a.providerId.localeCompare(b.providerId) || b.periodStart.localeCompare(a.periodStart) ||
    a.connectionId.localeCompare(b.connectionId));
}

export function monthlyCostQuery(db: D1Database, periodStart: string, asOf: string, axis: CostAxis = 'billedCost',
  scope?: {providerId:string; connectionIds:readonly string[]; resourceId?:string}) {
  return monthlyCostStatement(db,periodStart,asOf,axis,scope).all<MonthlyRow>();
}

function monthlyCostStatement(db: D1Database, periodStart: string, asOf: string, axis: CostAxis,
  scope?: {providerId:string; connectionIds:readonly string[]; resourceId?:string}) {
  const filters = scope ? "AND c.provider_id = ? AND m.connection_id IN (SELECT value FROM json_each(?))" : '';
  const byResource = scope?.resourceId !== undefined;
  const reported = axis === 'reportedCost';
  const amount = reported ? 'm.reported_cost' : 'm.billed_cost';
  const commonScope = `${filters} ${byResource ? "AND m.scope = 'resource' AND m.resource_id = ?" : ''}`;
  const scopeArgs = [...(scope ? [scope.providerId,JSON.stringify(scope.connectionIds)] : []),
    ...(byResource ? [scope!.resourceId!] : [])];
  // Scope outlives an individual charge. Seek personal amount and absence receipts by their
  // primary-key prefixes, even when that day has since been withdrawn or belongs to an earlier month.
  const github = reported && !byResource && (!scope || scope.providerId === 'github');
  const githubScopes = github ? `WITH github_organizations AS (
    SELECT COUNT(*) AS possible FROM connections g WHERE g.provider_id = 'github'
      ${scope ? 'AND g.id IN (SELECT value FROM json_each(?))' : ''} AND NOT EXISTS (
        SELECT 1 FROM (SELECT '["github.daily_metered_cost","user/' AS prefix
          UNION ALL SELECT '["github/personal-absence",') keys CROSS JOIN cost_records proof
        WHERE proof.connection_id = g.id AND proof.source_record_key >= keys.prefix AND proof.source_record_key < keys.prefix || char(127)
          AND proof.observed_at <= ? AND proof.metric_id = 'github.daily_metered_cost' AND proof.source_type = 'provider_api'
          AND proof.scope = 'account' AND proof.grain = 'daily' AND proof.source_ref = '${githubPersonalSummaryUrl}'
          AND length(proof.billing_account_key) = 64 AND proof.billing_account_key NOT GLOB '*[^a-f0-9]*'
          AND ((proof.mapping_version = 'github/1' AND proof.reported_cost IS NOT NULL)
            OR (proof.mapping_version = '${githubPersonalAbsenceVersion}' AND proof.reported_cost IS NULL)))
  )` : '';
  const githubPeers = github ? `, CASE WHEN c.provider_id = 'github' AND m.billing_account_key IS NULL
    THEN (SELECT possible FROM github_organizations) END AS possibleGitHubOrganizations` : '';
  const cloudflare = !byResource && (!scope || scope.providerId === 'cloudflare');
  const projection = (receipt:boolean) => `SELECT m.connection_id AS connectionId, c.provider_id AS providerId, ${select}${githubPeers},
    ${receipt ? 'cfReceipt.connection_id IS NOT NULL' : '0'} AS cloudflareDated FROM cost_records m
    JOIN connections c ON c.id = m.connection_id ${receipt ? cloudflareReceiptJoin+' AND cfReceipt.observed_at <= ?' : ''}`;
  // The date expression matches the reported-cost window index and skips past months and billing cycles.
  const reportedWindow = reported ? `AND m.metric_id <> '${moonshotDailyCharge}' AND (CASE m.grain WHEN 'daily' THEN m.charge_period_start
    WHEN 'month_to_date' THEN m.billing_period_start END) BETWEEN ? AND ? AND ${activeGitHubPersonalLedgerDay('?')}
    ${github ? 'AND ' + activeGitHubOrganizationLedgerDay('?') : ''}
    AND ${activeOpenRouterLedgerDay('?')}` : '';
  const vercel = !reported && !byResource && (!scope || scope.providerId === 'vercel');
  const dated = reported ? `UNION ALL ${projection(false)}
    WHERE m.reported_cost IS NOT NULL AND m.reported_date IS NOT NULL AND m.grain = 'daily'
      AND m.charge_period_start IS NULL AND m.reported_date >= ? AND m.reported_date < ? AND m.observed_at <= ?
      AND c.provider_id <> 'fixture' ${commonScope}
    UNION ALL ${projection(false)}
    WHERE m.reported_cost IS NOT NULL AND m.reported_date IS NOT NULL AND m.grain = 'daily'
      AND m.metric_id = '${moonshotDailyCharge}' AND c.provider_id = 'moonshot'
      AND m.reported_date BETWEEN ? AND ? AND m.charge_period_end <= ? AND m.observed_at <= ?
      AND ${uncontradictedMoonshotBill('m','?')} ${commonScope}` : '';
  return db.prepare(`${githubScopes} ${projection(cloudflare)}
    WHERE ${cloudflare ? cloudflareLedgerAt('?')+' AND' : ''} ${amount} IS NOT NULL AND c.provider_id <> 'fixture'
      AND (m.metric_id <> 'vercel.daily_billed_cost' OR m.mapping_version = 'vercel/2')
      AND m.mapping_version NOT IN ('upstash/1','upstash/unclassified','openrouter/1','openrouter/scope_pending',
        'aircloud/legacy_daily','apify/legacy_cycle_snapshot','atlas_cloud/legacy_daily','brightdata/legacy_daily','dnsimple/legacy_issue_day',
        'fal/superseded') AND m.observed_at <= ? AND
      (((m.grain = 'daily' OR m.metric_id = '${falInvoiceCharge}') AND m.charge_period_start >= ? AND m.charge_period_end <= ?)
      OR (m.grain = 'month_to_date' AND m.billing_period_start = ?))
      ${reportedWindow} ${vercel ? 'AND '+activeVercelTeamLedgerDay('?') : ''} ${commonScope} ${dated} LIMIT 5001`)
    .bind(...(github && scope ? [JSON.stringify(scope.connectionIds)] : []),...(github ? [asOf] : []),...(cloudflare ? [asOf,asOf,asOf] : []),
      asOf,periodStart,asOf,periodStart,...(reported ? [periodStart,asOf,asOf,...(github ? [asOf] : []),asOf] : []),
      ...(vercel ? [asOf] : []),...scopeArgs,
      ...(reported ? [periodStart.slice(0,10),asOf.slice(0,10),asOf,...scopeArgs,
        periodStart.slice(0,10),asOf.slice(0,10),asOf,asOf,asOf,...scopeArgs] : []));
}

export async function loadMonthlyCosts(db: D1Database, {now = new Date()} = {}) {
  const asOf = now.toISOString();
  const {periodStart,periodEnd} = utcCalendarMonth(asOf);
  // Coverage and deduplication need cost rows and connection scopes from the same snapshot.
  const [monthly, billingCycles] = await Promise.all([
    db.batch([
      monthlyCostStatement(db,periodStart,asOf,'billedCost'),
      monthlyCostStatement(db,periodStart,asOf,'reportedCost'),
      db.prepare("SELECT id, provider_id AS providerId FROM connections WHERE provider_id <> 'fixture'")
    ]),
    loadBillingCycleCosts(db,asOf)
  ]);
  const [points, reportedPoints, connections] = monthly as [D1Result<MonthlyRow>,D1Result<MonthlyRow>,D1Result<ConnectedScope>];
  const truncated = points.results.length > 5000;
  const billedSelection = selectMonthlyCostRows(truncated ? [] : points.results,connections.results);
  const billed = summarizeBilledRows(billedSelection.billable);
  const reportedTruncated = reportedPoints.results.length > 5000;
  const reportedRows = reportedTruncated ? [] : reportedPoints.results;
  const reported = selectMonthlyCostRows(reportedRows,connections.results);
  // Date-only reports use the provider calendar. The UTC-wide total needs exact charge windows.
  const utcRows = reportedRows.filter(row => !row.reportedDate);
  const utcReported = utcRows.length === reportedRows.length ? reported : selectMonthlyCostRows(utcRows,connections.results);
  const reportedByProvider = Object.fromEntries([...Map.groupBy(reported.billable,row => row.providerId)]
    .map(([id,rows]) => [id,{
      totals:sumCurrency(rows,'reportedCost'),
      partial:rows.some(row => row.completeness === 'partial' || row.grain === 'daily'),
      ...(rows.some(row => row.reportedDate) ? {providerDates:true as const} : {})
    }]));
  const totals = new Map(billed.totals.map(({currency,amount}) => [currency,amount]));
  const coveredConnections = new Set(Object.keys(billed.byConnection));
  const coveredProviders = new Set(Object.keys(billed.byProvider));
  const collectedReported: MonthlyRow[] = [];
  const providerCurrency = (row: MonthlyRow) => JSON.stringify([row.providerId,row.billingCurrency]);
  const billedWindows = Map.groupBy(billedSelection.billable,providerCurrency);
  let latest = billed.latest;
  let overlap = false;
  for (const row of utcReported.billable) {
    // A reported amount may describe charges already in the provider's billed total.
    if (billedWindows.get(providerCurrency(row))?.some(billedRow => mayDescribeSameCost(billedRow,row))) {
      overlap = true;
      continue;
    }
    totals.set(row.billingCurrency,addDecimal(totals.get(row.billingCurrency) ?? '0',row.reportedCost!));
    collectedReported.push(row);
    coveredConnections.add(row.connectionId);
    coveredProviders.add(row.providerId);
    if (latest === null || row.observedAt > latest) latest = row.observedAt;
  }
  const partial = reported.ambiguous || Object.values(reportedByProvider).some(spend => spend.partial);
  const billedPartial = billedSelection.ambiguous || billedSelection.billable.some(row =>
    row.completeness === 'partial' || row.grain === 'daily' || row.metricId === falInvoiceCharge);
  const utcPartial = utcReported.ambiguous || utcReported.billable.some(row => row.completeness === 'partial' || row.grain === 'daily');
  const collectedTotals = [...totals].sort(([a],[b]) => a.localeCompare(b)).map(([currency,amount]) => ({currency,amount}));
  const totalProviders = new Set(connections.results.map(connection => connection.providerId)).size;
  return {
    ...billed,
    reported:{
      byProvider:reportedByProvider,
      partial,
      truncated:reportedTruncated
    },
    collected:{
      totals:collectedTotals,
      components:{billed:billed.totals,reported:sumCurrency(collectedReported,'reportedCost')},
      coveredConnections:coveredConnections.size,
      coveredProviders:coveredProviders.size,
      latest,partial:billedPartial || utcPartial || overlap || truncated || reportedTruncated
    },
    coverage:{
      totalProviders,
      excludedProviders:totalProviders - coveredProviders.size,
      excludedConnections:connections.results.length - coveredConnections.size,
      originalCurrencies:collectedTotals.map(({currency}) => currency)
    },
    truncated,periodStart,periodEnd,billingCycles,connections:connections.results.length
  };
}
