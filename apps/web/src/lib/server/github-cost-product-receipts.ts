import type { CostRecord, ProviderObservation } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { githubAccountIdPattern, githubOrganizationSummaryUrl, githubPersonalSummaryUrl,
  isGitHubOrganizationId } from '../../../../../packages/providers/github/billing.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { dimensionId } from '../../../../../packages/providers/src/usage-quantities.ts';
import type { CollectionJob } from './collector.ts';
import type { DailyCostReading } from './daily-cost-evidence.ts';
import { canonicalGitHubLedgerAmount, githubPersonalAbsence, githubPersonalMarkerKey,
  githubPersonalMeteredMetric as meteredMetric, validGitHubCostAmount } from './github-cost-coverage.ts';
import { activeGitHubOrganizationLedgerDay, organizationEvidence } from './github-organization-cost-coverage.ts';

export { validGitHubCostAmount } from './github-cost-coverage.ts';

type Job = Pick<CollectionJob,'connectionId'|'generation'|'leaseToken'|'historyDate'>;
type Product = {id:string;label:string;amount:string};
export interface GitHubSkuEvidenceRow {
  product: string;
  sku: string;
  unit: string;
  net: string;
  gross: string | null;
  discount: string | null;
  quantity: string | null;
  rate: string | null;
}
type SkuValues = [product:string,sku:string,unit:string,net:string,gross:string|null,discount:string|null,quantity:string|null,rate:string|null];
const dayMilliseconds = 86_400_000;
const maxProducts = 128;
const maxSkus = 128;
const maxDayBytes = 16 * 1024;
const maxReadBytes = 512 * 1024;
const maxSkuReadBytes = 128 * 1024;
const maxSkuReadEntries = 1024;
const maxProductPeersPerDay = 4;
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

function skuIdentity(resourceId: string,payer: string): [string,string,string] | null {
  if (!resourceId.startsWith(payer+'/')) return null;
  const segments = resourceId.slice(payer.length+1).split('/');
  if (segments.length !== 3) return null;
  try {
    const parts = segments.map(segment => decodeURIComponent(segment)) as [string,string,string];
    return dimensionId(payer,...parts) === resourceId ? parts : null;
  } catch {
    return null;
  }
}

function validSkuLabel(value: unknown): value is string {
  return validLabel(value) && value.trim() !== '' && !/[<>\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

function skuValues(value: unknown): SkuValues | null {
  if (!Array.isArray(value) || value.length !== 8) return null;
  const [product,sku,unit,net,gross,discount,quantity,rate] = value;
  if (!validSkuLabel(product) || !validSkuLabel(sku) || !validSkuLabel(unit) || !validGitHubCostAmount(net) ||
      gross !== null && !validGitHubCostAmount(gross) || discount !== null && !validGitHubCostAmount(discount) ||
      quantity !== null && (!validGitHubCostAmount(quantity) || quantity.startsWith('-')) ||
      rate !== null && (!validGitHubCostAmount(rate) || rate.startsWith('-'))) return null;
  return [product,sku,unit,net,gross,discount,quantity,rate];
}

function productDetails(points: readonly ProviderObservation[], account: ProviderObservation) {
  const details = new Map<string,Product>();
  const dimensions = new Set<string>();
  const skuRows = new Map<string,SkuValues>();
  let skuAvailable = true;
  let skuObservedAt: string | undefined;
  let total = '0';
  for (const point of points) {
    if (point.metricId !== 'github.daily_net_cost') continue;
    // The SKU points share this page's report window. The collector stamps only the
    // account aggregate with the later response receipt time.
    const identity = skuIdentity(point.resourceId,account.resourceId);
    const dimension = point.resourceId.toLowerCase();
    if (identity === null || dimensions.has(dimension) || point.periodStart !== account.periodStart ||
        point.periodEnd !== account.periodEnd || !validInstant(point.observedAt) ||
        point.observedAt < account.periodEnd! || point.observedAt > account.observedAt ||
        point.currency !== 'USD' || point.kind !== 'cost' || point.unit !== 'money' || point.source !== 'api' ||
        point.quality !== 'actual' || point.coverage !== 'resource' || point.completeness !== 'complete' ||
        !validGitHubCostAmount(point.value)) return null;
    dimensions.add(dimension);
    const [label] = identity;
    const id = productId(label);
    const previous = details.get(id);
    details.set(id,{id,label:!previous || label < previous.label ? label : previous.label,
      amount:addDecimal(previous?.amount ?? '0',point.value)});
    if (details.size > maxProducts) return null;
    total = addDecimal(total,point.value);
    if (skuAvailable) {
      skuObservedAt ??= point.observedAt;
      const evidence = point.costEvidence?.githubSku;
      const row = evidence && typeof evidence === 'object' && !Array.isArray(evidence) ? skuValues([
        ...identity,point.value,evidence.gross ?? null,evidence.discount ?? null,evidence.quantity ?? null,evidence.rate ?? null
      ]) : null;
      if (row && skuRows.size < maxSkus && point.observedAt === skuObservedAt) skuRows.set(dimension,row);
      else skuAvailable = false;
    }
  }
  if (!details.size || total !== account.value) return null;
  const entries = [...details.keys()].sort().map(id => details.get(id)!);
  if (!entries.every(({amount}) => validGitHubCostAmount(amount))) return null;
  const encoded = JSON.stringify(entries.map(({id,label,amount}) => [id,label,amount]));
  if (encoder.encode(encoded).byteLength > maxDayBytes) return null;
  // Older collectors can revise the product receipt and leave this column untouched.
  const sku = skuAvailable ? JSON.stringify([account.observedAt,[...skuRows.keys()].sort().map(key => skuRows.get(key)!)]) : null;
  return {details:encoded,skuEvidence:sku !== null && encoder.encode(sku).byteLength <= maxDayBytes ? sku : null};
}

function summaryLedgerRecord(alias: string) {
  return `((${alias}.metric_id = '${meteredMetric}' AND ${alias}.resource_id IS NULL)
    AND (${alias}.scope = 'account' AND ${alias}.grain = 'daily' AND ${alias}.mapping_version = 'github/1')
    AND (${alias}.source_type = 'provider_api' AND ${alias}.source_revision IS NULL)
    AND (${alias}.billing_currency = 'USD' AND ${alias}.completeness = 'complete' AND ${alias}.billed_cost IS NULL))`;
}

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
  // An empty SKU array marks a receipt whose product split was unavailable on arrival.
  // A replay can still fill its product totals. SKU evidence requires a later receipt.
  return [db.prepare(`INSERT INTO github_cost_product_receipts (connection_id,source_record_key,observed_at,details,sku_evidence)
    SELECT c.id,m.source_record_key,m.observed_at,?,? FROM connections c JOIN cost_records m ON m.connection_id = c.id
    WHERE c.id = ? AND c.provider_id = 'github' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
      AND m.source_record_key = ? AND m.observed_at = ? AND m.charge_period_start = ? AND m.charge_period_end = ?
      AND m.billing_account_key = ? AND m.reported_cost = ? AND m.source_ref = ? AND ${summaryLedgerRecord('m')} ${historyGuard}
    ON CONFLICT (connection_id,source_record_key) DO UPDATE SET observed_at = excluded.observed_at,
      details = CASE WHEN excluded.observed_at > github_cost_product_receipts.observed_at THEN excluded.details
        WHEN github_cost_product_receipts.sku_evidence = '[]' OR excluded.details = github_cost_product_receipts.details
          THEN excluded.details ELSE '[]' END,
      sku_evidence = CASE WHEN excluded.observed_at > github_cost_product_receipts.observed_at THEN excluded.sku_evidence END
    WHERE excluded.observed_at > github_cost_product_receipts.observed_at OR
      (excluded.observed_at = github_cost_product_receipts.observed_at AND
        (excluded.details <> github_cost_product_receipts.details OR excluded.sku_evidence IS NOT github_cost_product_receipts.sku_evidence))`)
    .bind(details?.details ?? '[]',details === null ? '[]' : details.skuEvidence,job.connectionId,job.generation,job.leaseToken,sourceKey,
      observedAt,periodStart,periodEnd,record.billingAccountKey,record.reportedCost,payer.sourceRef,...(job.historyDate ? [job.historyDate] : []))];
}

export function readGitHubProductDetails(details:string,expectedAmount:string): Product[] | null {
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

function readSkuEvidence(details:string,expectedAmount:string): GitHubSkuEvidenceRow[] | null {
  try {
    const stored: unknown = JSON.parse(details);
    if (!Array.isArray(stored) || !stored.length || stored.length > maxSkus) return null;
    const entries: GitHubSkuEvidenceRow[] = [];
    const identities = new Set<string>();
    let total = '0';
    for (const raw of stored) {
      const row = skuValues(raw);
      if (row === null) return null;
      const [product,sku,unit,net,gross,discount,quantity,rate] = row;
      const identity = dimensionId('',product,sku,unit).toLowerCase();
      if (identities.has(identity)) return null;
      identities.add(identity);
      total = addDecimal(total,net);
      entries.push({product,sku,unit,net,gross,discount,quantity,rate});
    }
    return total === expectedAmount ? entries : null;
  } catch {
    return null;
  }
}

const activePersonalReceiptDay = `NOT EXISTS (
  SELECT 1 FROM cost_records absent INDEXED BY cost_records_github_personal_absence_payer
  JOIN connections owner ON owner.id = absent.connection_id AND owner.provider_id = 'github'
  WHERE ${githubPersonalAbsence('absent')}
    AND absent.billing_account_key = m.billing_account_key AND absent.resource_id = (m.source_record_key ->> 1)
    AND absent.charge_period_start = m.charge_period_start AND absent.charge_period_end = m.charge_period_end
    AND absent.observed_at BETWEEN m.observed_at AND ?7
    AND absent.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ',absent.observed_at,'+0 days')
    AND absent.completeness IN ('partial','unknown')
    AND absent.source_record_key IN (${githubPersonalMarkerKey('absent')},${githubPersonalMarkerKey('absent',true)})
)`;

function activePeerReceipt(organization:boolean,field:'details'|'sku_evidence',through:string,receiptAlias='p') {
  const index = organization ? 'cost_records_github_organization_payer_day' : 'cost_records_github_personal_charge_payer';
  const payerEvidence = organization ? organizationEvidence('peer') : `peer.source_ref = '${githubPersonalSummaryUrl}'`;
  // The organization ledger predicate already checks amount revisions across credentials.
  // A newer personal receipt can change the SKU split while keeping the same net total.
  const accountGuardsRevision = organization && field === 'sku_evidence';
  const observation = accountGuardsRevision ? 'peer.observed_at = m.observed_at AND peer.reported_cost = m.reported_cost'
    : `peer.observed_at BETWEEN m.observed_at AND ${through}
      AND peer.observed_at = strftime('%Y-%m-%dT%H:%M:%fZ',peer.observed_at,'+0 days')
      AND (${canonicalGitHubLedgerAmount('peer')})`;
  const disagreement = field === 'details' ? `other.details IS NOT ${receiptAlias}.details`
    : "other.sku_evidence IS NOT p.sku_evidence OR other.details = '[]'";
  const contraryAmount = accountGuardsRevision ? '' : 'peer.observed_at > m.observed_at OR peer.reported_cost <> m.reported_cost OR ';
  const peers = `FROM cost_records peer INDEXED BY ${index}
    JOIN connections owner ON owner.id = peer.connection_id AND owner.provider_id = 'github'`;
  const sameDay = `(${summaryLedgerRecord('peer')} AND ${payerEvidence})
    AND (peer.billing_account_key = m.billing_account_key AND peer.source_record_key = m.source_record_key)
    AND (peer.charge_period_start = m.charge_period_start AND peer.charge_period_end = m.charge_period_end)
    AND (peer.connection_id <> m.connection_id AND (${observation}))`;
  const current = `NOT EXISTS (
    SELECT 1 ${peers}
    LEFT JOIN github_cost_product_receipts other ON other.connection_id = peer.connection_id
      AND other.source_record_key = peer.source_record_key AND other.observed_at = peer.observed_at
    WHERE ${sameDay} AND (${contraryAmount}(other.source_record_key IS NOT NULL AND (${disagreement})))
  )`;
  // Bound raw product detail comparisons before reading any peer's split.
  return field === 'details' ? `(CASE WHEN EXISTS (SELECT 1 ${peers} WHERE ${sameDay}
    LIMIT 1 OFFSET ${maxProductPeersPerDay}) THEN 0 ELSE ${current} END)` : current;
}

// Account proof selects the UTC day, verified payer, canonical key and complete amount.
// This indexed lookup additionally ties the selected split to that ledger revision.
export function githubScheduledProductReceiptSql(organization:boolean,key:string,at:string,connectionId:string,
  payer:string,through:string,amount?:string) {
  return `SELECT productReceipt.details FROM cost_records m
    JOIN github_cost_product_receipts productReceipt ON productReceipt.connection_id=m.connection_id
      AND productReceipt.source_record_key=m.source_record_key AND productReceipt.observed_at=m.observed_at
    WHERE m.connection_id=${connectionId} AND m.source_record_key=${key} AND m.observed_at=${at}
      AND m.billing_account_key=${payer} AND m.source_ref='${organization ? githubOrganizationSummaryUrl : githubPersonalSummaryUrl}'
      AND ${summaryLedgerRecord('m')} ${amount ? 'AND m.reported_cost='+amount : ''}
      AND ${activePeerReceipt(organization,'details',through,'productReceipt')}`;
}

async function loadGitHubReceipts<T>(db:D1Database,connectionId:string,receipts:readonly DailyCostReading[],
  field:'details'|'sku_evidence',parse:(details:string,amount:string) => T[] | null,observedThrough?:string): Promise<T[][]|'too_many'|null> {
  if (!receipts.length) return [];
  const sku = field === 'sku_evidence';
  const bounded = observedThrough !== undefined;
  if ((sku && !bounded) || (bounded && !validInstant(observedThrough))) return null;
  if (receipts.length > maxComparisonDays || new Set(receipts.map(row => row.sourceRecordKey)).size !== receipts.length ||
      receipts.some(row => row.sourceRecordKey.length > 512 || row.currency !== 'USD' || !validGitHubCostAmount(row.amount) ||
        !validWindow(row.chargeStart,row.chargeEnd,row.observedAt) ||
        bounded && (row.date !== row.chargeStart.slice(0,10) || row.observedAt > observedThrough!))) return null;

  try {
    const sourceKey: unknown = JSON.parse(receipts[0]!.sourceRecordKey);
    if (!Array.isArray(sourceKey) || typeof sourceKey[1] !== 'string') return null;
    const resourceId = sourceKey[1];
    const payer = summaryPayer(resourceId);
    if (!payer || receipts.some(row => row.sourceRecordKey !== recordKey(resourceId,row.chargeStart,row.chargeEnd))) return null;
    const organization = payer.sourceRef === githubOrganizationSummaryUrl;
    const activeDay = organization ? 'AND '+activeGitHubOrganizationLedgerDay(bounded ? '?7' : undefined,'m')
      : bounded ? 'AND '+activePersonalReceiptDay : '';
    const query = `WITH requested AS (
        SELECT CAST(key AS INTEGER) AS position,value ->> 0 AS source_key,value ->> 1 AS observed_at,
          value ->> 2 AS starts,value ->> 3 AS ends,value ->> 4 AS amount FROM json_each(?1)
      ), matched AS MATERIALIZED (
        SELECT q.position,${sku ? 'p.sku_evidence ->> 1' : 'p.details'} AS details FROM requested q
        CROSS JOIN cost_records m ON m.connection_id = ?2 AND m.source_record_key = q.source_key AND m.observed_at = q.observed_at
          AND m.charge_period_start = q.starts AND m.charge_period_end = q.ends AND m.reported_cost = q.amount
          AND m.source_ref = ?5 AND m.billing_account_key = ?6 AND ${summaryLedgerRecord('m')} ${activeDay}
        JOIN github_cost_product_receipts p ON p.connection_id = m.connection_id
          AND p.source_record_key = m.source_record_key AND p.observed_at = m.observed_at
          ${sku ? "AND (p.sku_evidence ->> 0) = q.observed_at AND p.details <> '[]'" : ''}
        ${bounded ? `WHERE ${activePeerReceipt(organization,field,'?7')}` : ''}
      ), size AS (
        SELECT COUNT(*) AS rows,SUM(length(CAST(details AS BLOB))) AS bytes
          ${sku ? ',SUM(json_array_length(details)) AS entries' : ''} FROM matched
      ) SELECT position,details FROM matched CROSS JOIN size
        WHERE size.rows = ?3 AND size.bytes <= ?4
        ${sku ? `AND size.entries <= ${maxSkuReadEntries}
          UNION ALL SELECT -1,NULL FROM size
          WHERE size.rows = ?3 AND (size.bytes > ?4 OR size.entries > ${maxSkuReadEntries})` : ''}
        ORDER BY position`;
    const {results} = await db.prepare(query)
      .bind(JSON.stringify(receipts.map(row => [row.sourceRecordKey,row.observedAt,row.chargeStart,row.chargeEnd,row.amount])),
        connectionId,receipts.length,sku ? maxSkuReadBytes : maxReadBytes,payer.sourceRef,await accountKey('github',payer.billingAccountId),
        ...(bounded ? [observedThrough] : []))
      .all<{position:number;details:string|null}>();
    if (sku && results.length === 1 && results[0]!.position === -1 && results[0]!.details === null) return 'too_many';
    if (results.length !== receipts.length) return null;

    const rows: T[][] = [];
    for (const [index,{position,details}] of results.entries()) {
      if (position !== index || details === null) return null;
      const entries = parse(details,receipts[index]!.amount);
      if (entries === null) return null;
      rows.push(entries);
    }
    return rows;
  } catch {
    return null;
  }
}

export async function loadGitHubCostProducts(db:D1Database,connectionId:string,
  receipts:readonly DailyCostReading[],observedThrough?:string): Promise<Product[][]|null> {
  const rows = await loadGitHubReceipts(db,connectionId,receipts,'details',readGitHubProductDetails,observedThrough);
  return rows === 'too_many' ? null : rows;
}

export function loadGitHubSkuCostReceipts(db:D1Database,connectionId:string,
  receipts:readonly DailyCostReading[],observedThrough:string): Promise<GitHubSkuEvidenceRow[][]|'too_many'|null> {
  return loadGitHubReceipts(db,connectionId,receipts,'sku_evidence',readSkuEvidence,observedThrough);
}
