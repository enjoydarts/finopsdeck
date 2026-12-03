import type { CostRecord, ProviderObservation } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { githubAccountIdPattern, githubOrganizationSummaryUrl, githubPersonalSummaryUrl,
  isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { dimensionId } from '../../../../../packages/providers/src/usage-quantities.ts';
import type { CollectionJob } from './collector.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { githubPersonalMeteredMetric as meteredMetric, validGitHubCostAmount } from './github-cost-coverage.ts';
import { activeGitHubOrganizationLedgerDay } from './github-organization-cost-coverage.ts';

export { validGitHubCostAmount } from './github-cost-coverage.ts';

type Job = Pick<CollectionJob,'connectionId'|'generation'|'leaseToken'|'historyDate'>;
type Product = {id:string;label:string;amount:string};
const dayMilliseconds = 86_400_000;
const maxProducts = 128;
const maxDayBytes = 16 * 1024;
const maxReadBytes = 512 * 1024;
const maxComparisonDays = 64;
const encoder = new TextEncoder();
const validInstant = (value: string) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const validWindow = (start: string,end: string,observedAt: string) => start.endsWith('T00:00:00.000Z') &&
  validInstant(start) && validInstant(end) && Date.parse(end)-Date.parse(start) === dayMilliseconds &&
  validInstant(observedAt) && observedAt >= end;
const productId = (label: string) => 'product/' + encodeURIComponent(label.toLowerCase());
const validLabel = (value: unknown): value is string => typeof value === 'string' && value.length > 0 &&
  value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);

function summaryPayer(resourceId: string) {
  const [kind,id] = resourceId.split('/');
  if (!id || resourceId !== `${kind}/${id}`) return null;
  if (kind === 'user' && githubAccountIdPattern.test(id)) return {billingAccountId:resourceId,sourceRef:githubPersonalSummaryUrl};
  if (kind === 'organization-id' && isGitHubOrganizationId(id)) return {billingAccountId:id,sourceRef:githubOrganizationSummaryUrl};
  return null;
}

const recordKey = (resourceId: string,start: string,end: string) => JSON.stringify([meteredMetric,resourceId,'USD',start,end]);

function productLabel(resourceId: string,payer: string) {
  if (!resourceId.startsWith(payer+'/')) return null;
  const segments = resourceId.slice(payer.length+1).split('/');
  if (segments.length !== 3) return null;
  try {
    const parts = segments.map(segment => decodeURIComponent(segment));
    return dimensionId(payer,...parts) === resourceId ? parts[0]! : null;
  } catch {
    return null;
  }
}

function productDetails(points: readonly ProviderObservation[], account: ProviderObservation) {
  const details = new Map<string,Product>();
  const dimensions = new Set<string>();
  let total = '0';
  for (const point of points) {
    if (point.metricId !== 'github.daily_net_cost') continue;
    // The SKU points share this page's report window. The collector stamps only the
    // account aggregate with the later response receipt time.
    const label = productLabel(point.resourceId,account.resourceId);
    const dimension = point.resourceId.toLowerCase();
    if (label === null || dimensions.has(dimension) || point.periodStart !== account.periodStart ||
        point.periodEnd !== account.periodEnd || !validInstant(point.observedAt) ||
        point.observedAt < account.periodEnd! || point.observedAt > account.observedAt ||
        point.currency !== 'USD' || point.kind !== 'cost' || point.unit !== 'money' || point.source !== 'api' ||
        point.quality !== 'actual' || point.coverage !== 'resource' || point.completeness !== 'complete' ||
        !validGitHubCostAmount(point.value)) return null;
    dimensions.add(dimension);
    const id = productId(label);
    const previous = details.get(id);
    details.set(id,{id,label:!previous || label < previous.label ? label : previous.label,
      amount:addDecimal(previous?.amount ?? '0',point.value)});
    if (details.size > maxProducts) return null;
    total = addDecimal(total,point.value);
  }
  if (!details.size || total !== account.value) return null;
  const entries = [...details.keys()].sort().map(id => details.get(id)!);
  if (!entries.every(({amount}) => validGitHubCostAmount(amount))) return null;
  const encoded = JSON.stringify(entries.map(({id,label,amount}) => [id,label,amount]));
  return encoder.encode(encoded).byteLength <= maxDayBytes ? encoded : null;
}

const summaryLedgerRecord = `m.metric_id = '${meteredMetric}' AND m.resource_id IS NULL
  AND m.scope = 'account' AND m.grain = 'daily' AND m.mapping_version = 'github/1'
  AND m.source_type = 'provider_api'
  AND m.source_revision IS NULL AND m.billing_currency = 'USD' AND m.completeness = 'complete' AND m.billed_cost IS NULL`;

export async function githubCostProductReceiptWrites(db:D1Database,job:Job,records:readonly CostRecord[],
  points:readonly ProviderObservation[]): Promise<D1PreparedStatement[]> {
  const accounts = points.filter(point => point.metricId === meteredMetric);
  if (accounts.length !== 1) return [];
  const account = accounts[0]!;
  const {resourceId,periodStart,periodEnd,observedAt} = account;
  const payer = summaryPayer(resourceId);
  if (!payer || account.costEvidence?.billingAccountId !== payer.billingAccountId || !periodStart || !periodEnd ||
      !validWindow(periodStart,periodEnd,observedAt) || job.historyDate !== undefined && job.historyDate !== periodStart.slice(0,10) ||
      account.currency !== 'USD' || account.source !== 'api' || account.quality !== 'actual' ||
      account.kind !== 'cost' || account.unit !== 'money' || account.coverage !== 'account' ||
      account.completeness !== 'complete' || !validGitHubCostAmount(account.value)) return [];

  const sourceKey = recordKey(resourceId,periodStart,periodEnd);
  const money = records.filter(record => record.connectionId === job.connectionId && record.sourceRecordKey === sourceKey);
  if (money.length !== 1) return [];
  const record = money[0]!;
  if (record.reportedCost !== account.value || record.billedCost !== null || record.billingCurrency !== 'USD' ||
      record.metricId !== meteredMetric || record.resourceId !== null || record.scope !== 'account' ||
      record.grain !== 'daily' || record.completeness !== 'complete' || record.mappingVersion !== 'github/1' ||
      record.sourceType !== 'provider_api' || record.sourceRef !== payer.sourceRef || record.sourceRevision !== null ||
      record.chargePeriodStart !== periodStart || record.chargePeriodEnd !== periodEnd || record.observedAt !== observedAt ||
      record.billingAccountKey !== await accountKey('github',payer.billingAccountId)) return [];

  const details = productDetails(points,account);
  const historyGuard = job.historyDate ? `AND EXISTS (SELECT 1 FROM connection_backfills h
    WHERE h.connection_id = c.id AND h.status = 'pending' AND h.next_date = ?)` : '';
  // Anchor to the retained aggregate after the ledger upsert. At one receipt time,
  // conflicting or incomplete splits leave the breakdown unavailable until a later receipt.
  return [db.prepare(`INSERT INTO github_cost_product_receipts (connection_id,source_record_key,observed_at,details)
    SELECT c.id,m.source_record_key,m.observed_at,? FROM connections c JOIN cost_records m ON m.connection_id = c.id
    WHERE c.id = ? AND c.provider_id = 'github' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
      AND m.source_record_key = ? AND m.observed_at = ? AND m.charge_period_start = ? AND m.charge_period_end = ?
      AND m.billing_account_key = ? AND m.reported_cost = ? AND m.source_ref = ? AND ${summaryLedgerRecord} ${historyGuard}
      AND (? OR EXISTS (SELECT 1 FROM github_cost_product_receipts previous
        WHERE previous.connection_id = c.id AND previous.source_record_key = m.source_record_key AND previous.observed_at = m.observed_at))
    ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at = excluded.observed_at,
      details = CASE WHEN excluded.observed_at = github_cost_product_receipts.observed_at THEN '[]' ELSE excluded.details END
    WHERE excluded.observed_at > github_cost_product_receipts.observed_at OR
      (excluded.observed_at = github_cost_product_receipts.observed_at AND excluded.details <> github_cost_product_receipts.details)`)
    .bind(details ?? '[]',job.connectionId,job.generation,job.leaseToken,sourceKey,observedAt,periodStart,periodEnd,record.billingAccountKey,
      record.reportedCost,payer.sourceRef,...(job.historyDate ? [job.historyDate] : []),Number(details !== null))];
}

function readProducts(details:string,expectedAmount:string): Product[] | null {
  try {
    const stored:unknown = JSON.parse(details);
    if (!Array.isArray(stored) || !stored.length || stored.length > maxProducts) return null;
    const products = new Map<string,Product>();
    let total = '0';
    for (const row of stored) {
      if (!Array.isArray(row) || row.length !== 3) return null;
      const [id,label,amount] = row;
      if (!validLabel(label) || id !== productId(label) || products.has(id) || !validGitHubCostAmount(amount)) return null;
      products.set(id,{id,label,amount});
      total = addDecimal(total,amount);
    }
    return total === expectedAmount ? [...products.values()] : null;
  } catch {
    return null;
  }
}

export async function loadGitHubCostProducts(db:D1Database,connectionId:string,
  receipts:readonly DailyCostReading[], observedThrough?:string): Promise<Product[][]|null> {
  if (!receipts.length) return [];
  if (receipts.length > maxComparisonDays || new Set(receipts.map(row => row.sourceRecordKey)).size !== receipts.length ||
      receipts.some(row => row.sourceRecordKey.length > 512 || row.currency !== 'USD' || !validGitHubCostAmount(row.amount) ||
        !validWindow(row.chargeStart,row.chargeEnd,row.observedAt))) return null;

  try {
    const sourceKey: unknown = JSON.parse(receipts[0]!.sourceRecordKey);
    if (!Array.isArray(sourceKey) || typeof sourceKey[1] !== 'string') return null;
    const resourceId = sourceKey[1];
    const payer = summaryPayer(resourceId);
    if (!payer || receipts.some(row => row.sourceRecordKey !== recordKey(resourceId,row.chargeStart,row.chargeEnd))) return null;
    const organization = payer.sourceRef === githubOrganizationSummaryUrl;
    const bounded = organization && observedThrough !== undefined;
    const activeDay = organization ? 'AND '+activeGitHubOrganizationLedgerDay(bounded ? '?7' : undefined,'m') : '';
    const query = `WITH requested AS (
        SELECT CAST(key AS INTEGER) AS position,value ->> 0 AS source_key,value ->> 1 AS observed_at,
          value ->> 2 AS starts,value ->> 3 AS ends,value ->> 4 AS amount FROM json_each(?1)
      ), matched AS MATERIALIZED (
        SELECT q.position,p.details FROM requested q
        JOIN cost_records m ON m.connection_id = ?2 AND m.source_record_key = q.source_key AND m.observed_at = q.observed_at
          AND m.charge_period_start = q.starts AND m.charge_period_end = q.ends AND m.reported_cost = q.amount
          AND m.source_ref = ?5 AND m.billing_account_key = ?6 AND ${summaryLedgerRecord} ${activeDay}
        JOIN github_cost_product_receipts p ON p.connection_id = m.connection_id
          AND p.source_record_key = m.source_record_key AND p.observed_at = m.observed_at
      ), size AS (
        SELECT COUNT(*) AS rows,SUM(length(CAST(details AS BLOB))) AS bytes FROM matched
      ) SELECT position,details FROM matched CROSS JOIN size
        WHERE size.rows = ?3 AND size.bytes <= ?4 ORDER BY position`;
    const {results} = await db.prepare(query)
      .bind(JSON.stringify(receipts.map(row => [row.sourceRecordKey,row.observedAt,row.chargeStart,row.chargeEnd,row.amount])),
        connectionId,receipts.length,maxReadBytes,payer.sourceRef,await accountKey('github',payer.billingAccountId),
        ...(bounded ? [observedThrough] : []))
      .all<{position:number;details:string}>();
    if (results.length !== receipts.length) return null;

    const products: Product[][] = [];
    for (const [index,{position,details}] of results.entries()) {
      if (position !== index) return null;
      const entries = readProducts(details,receipts[index]!.amount);
      if (entries === null) return null;
      products.push(entries);
    }
    return products;
  } catch {
    return null;
  }
}
