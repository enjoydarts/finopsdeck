import { isCloudflareSubscriptionId } from '../../../../../packages/providers/cloudflare/workers-subscription.ts';
import type { CollectionPage, CostEvidence, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { addDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import { evidenceWindowCurrencies, type DailyCostReading } from './daily-cost-evidence.ts';
import { cloudflareReceiptLease } from './cloudflare-daily-billing.ts';
import { encodeCloudflareZoneCharges, readCloudflareZoneCharges } from './cloudflare-zone-evidence.ts';

export const cloudflareBillingSourceRef = 'https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/';
const aggregateMetric = 'cloudflare.daily_billed_usage_cost';
const unclassifiedMetric = 'cloudflare.daily_other_billed_usage_cost';
const productLabels = new Map([
  ['cloudflare.daily_workers_billed_usage_cost','Workers'],
  ['cloudflare.daily_d1_billed_usage_cost','D1'],
  ['cloudflare.daily_r2_billed_usage_cost','R2'],
  ['cloudflare.daily_kv_billed_usage_cost','Workers KV'],
  ['cloudflare.daily_workers_ai_billed_usage_cost','Workers AI'],
  ['cloudflare.daily_vectorize_billed_usage_cost','Vectorize'],
  ['cloudflare.daily_stream_billed_usage_cost','Stream'],
  ['cloudflare.daily_images_billed_usage_cost','Images']
]);
// Leave room for aligning different decimal scales and summing the complete product partition
// within the pricing library’s 512-character operand limit.
const chargeAmount = /^-?(?:0|[1-9]\d{0,239})(?:\.\d{1,240})?$/;
export const receiptBytesLimit = 16_384;
const dateLimit = 62;
const midnight = (date: string) => date + 'T00:00:00.000Z';
const dayAfter = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString();

type Charge = [currency:string, metric:string, amount:string|null, anchor:string|null, adjustment?:boolean|null, productOnlyAmount?:string];
type Receipt = { date:string; observedAt:string; account:string|null; charges:string|null; conflictedCurrencies:string;
  zoneCharges:string|null; conflictedZoneCurrencies:string; subscriptionScope:string|null; subscriptionScopeConflict:number };

export interface PreparedCloudflareBillingReceipt {
  date:string; observedAt:string; account:string|null; charges:string|null; zoneCharges:string|null; subscriptionScope?:string|null;
}

type ReceiptJob = {connectionId:string; generation:number; leaseToken:string; historyDate:string};

export async function billingSubscriptionScope(ids:readonly string[] | undefined) {
  if (!ids?.length || ids.length>64 || ids.length!==new Set(ids).size || !ids.every(isCloudflareSubscriptionId)) return null;
  const encoded = new TextEncoder().encode(JSON.stringify(['cloudflare',...ids.toSorted()]));
  const digest = await crypto.subtle.digest('SHA-256',encoded);
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}

export async function prepareCloudflareBillingReceipt(job: Pick<ReceiptJob,'connectionId'|'historyDate'>,
  page: CollectionPage, records: readonly CostRecord[], receivedAt: string, accountId?:string): Promise<PreparedCloudflareBillingReceipt|null> {
  const billing = page.sources?.find(source => source.id === 'billing');
  if (!billing || billing.error || billing.status === 'unavailable') return null;
  const start = midnight(job.historyDate);
  const end = dayAfter(job.historyDate);
  if (end > receivedAt) return null;

  const evidence = records.filter(record => record.connectionId === job.connectionId &&
    record.sourceRef === cloudflareBillingSourceRef && record.sourceType === 'provider_api' && record.mappingVersion === 'cloudflare/1' &&
    record.scope === 'account' && record.resourceId === null && record.grain === 'daily' &&
    record.chargePeriodStart === start && record.chargePeriodEnd === end && record.observedAt === receivedAt);
  const reportedCharges = page.observations.filter(point => point.kind === 'cost' &&
    /^cloudflare\.daily_.*billed_usage_cost$/.test(point.metricId));
  const proofs = new Map<string,{amount?:string;adjustment:boolean;productOnly:boolean;zones?:CostEvidence['cloudflareZoneBilledCost']}|null>();
  for (const point of reportedCharges) {
    const key = JSON.stringify([point.currency,point.metricId]);
    const adjustment = point.costEvidence?.adjustment;
    const productOnly = point.completeness === 'partial' && productLabels.has(point.metricId) &&
      point.costEvidence?.productBilledCostComplete === true && typeof point.costEvidence.billedCost === 'string';
    const matches = point.periodStart === start && point.periodEnd === end && point.observedAt === receivedAt &&
      (point.completeness === 'complete' || productOnly) &&
      point.quality === 'actual' && point.source === 'api' &&
      point.resourceId === 'account' && point.coverage === 'account' && point.unit === 'money';
    proofs.set(key,matches && !proofs.has(key) && typeof adjustment === 'boolean'
      ? {adjustment,productOnly,amount:point.costEvidence?.billedCost,zones:point.costEvidence?.cloudflareZoneBilledCost} : null);
  }
  const accounts = new Set(evidence.map(record => record.billingAccountKey));
  const report = page.cloudflareBillingOmissions;
  const reportAccount = accountId?.toLowerCase() === report?.billingAccountId ? report?.billingAccountId : undefined;
  const omitted = (reportAccount ? report?.charges ?? [] : []).flatMap(({currency,metricId,billingPeriodStart,chargePeriodStart}):Charge[] =>
    chargePeriodStart === start && isCloudflareBudgetMetric(metricId) && /^[A-Z]{3}$/.test(currency)
      ? [[currency,metricId,null,billingPeriodStart,null]] : []);
  const emptyAccount = (billing.status === 'no_data' || omitted.length > 0) && !reportedCharges.length && !accounts.size &&
    accountId && /^[a-f0-9]{32}$/i.test(accountId);
  // A successful request to the account-specific path can replace that payer's prior day even when it has no charges.
  const account = emptyAccount ? await accountKey('cloudflare',accountId.toLowerCase())
    : accounts.size === 1 ? evidence[0]!.billingAccountKey : null;
  // If the ledger mapper drops a line, the remaining rows cannot establish a partition.
  const charges = evidence.length === reportedCharges.length ? evidence.map((record): Charge => {
    const complete = record.completeness === 'complete';
    const proof = proofs.get(JSON.stringify([record.billingCurrency,record.metricId]));
    const productOnly = record.completeness === 'partial' && proof?.productOnly === true && proof.amount === record.billedCost;
    const adjustment = complete && proof?.productOnly === false || productOnly ? proof?.adjustment ?? null : null;
    const line: Charge = [record.billingCurrency,record.metricId,
      complete ? record.billedCost : null,record.billingPeriodStart,adjustment];
    if (productOnly && record.billedCost !== null) line.push(record.billedCost);
    return line;
  }) : [];
  charges.push(...omitted);
  const encoder = new TextEncoder();
  let encoded = JSON.stringify(charges);
  // Drop optional product amounts first, then adjustment provenance, to keep prior financial evidence.
  if (encoder.encode(encoded).byteLength > receiptBytesLimit) encoded = JSON.stringify(charges.map(row => row.slice(0,5)));
  if (encoder.encode(encoded).byteLength > receiptBytesLimit) encoded = JSON.stringify(charges.map(row => row.slice(0,4)));
  const zoneCharges = account && charges.length === evidence.length + omitted.length && encoder.encode(encoded).byteLength <= receiptBytesLimit
    ? encodeCloudflareZoneCharges(charges.map(([currency,metric,amount]) => {
      const proof = proofs.get(JSON.stringify([currency,metric]));
      return {currency,amount,sourceAmount:proof?.amount,zones:proof?.zones};
    })) : null;
  const archivedCharges = encoder.encode(encoded).byteLength <= receiptBytesLimit ? encoded : null;
  const subscriptionScope = account && archivedCharges && reportedCharges.length
    ? await billingSubscriptionScope(page.cloudflareBillingSubscriptionIds) : null;
  return {date:job.historyDate,observedAt:receivedAt,account,charges:archivedCharges,zoneCharges,subscriptionScope};
}

export function preparedCloudflareBillingReceiptWrites(db:D1Database,job:ReceiptJob,receipt:PreparedCloudflareBillingReceipt|null,automatic=false) {
  if (!receipt || receipt.date !== job.historyDate) return [];
  // A same-time conflict leaves the original financial receipt usable and withholds its optional zone evidence.
  return [db.prepare(`INSERT INTO cloudflare_daily_billing_receipts
      (connection_id,charge_date,observed_at,billing_account_key,charges,zone_charges,subscription_scope)
    SELECT c.id,?,?,?,?,?,? FROM connections c
    WHERE c.id = ? AND c.provider_id = 'cloudflare' AND c.generation = ? AND c.lease_token = ? AND c.status <> 'paused'
      AND ${cloudflareReceiptLease('?',automatic)}
    ON CONFLICT (connection_id,charge_date) DO UPDATE SET observed_at = excluded.observed_at,
      billing_account_key = CASE WHEN excluded.observed_at > cloudflare_daily_billing_receipts.observed_at
        THEN excluded.billing_account_key ELSE cloudflare_daily_billing_receipts.billing_account_key END,
      charges = CASE WHEN excluded.observed_at > cloudflare_daily_billing_receipts.observed_at
        THEN excluded.charges ELSE cloudflare_daily_billing_receipts.charges END,
      zone_charges = CASE WHEN excluded.observed_at > cloudflare_daily_billing_receipts.observed_at THEN excluded.zone_charges END,
      subscription_scope = CASE WHEN excluded.observed_at > cloudflare_daily_billing_receipts.observed_at THEN excluded.subscription_scope
        WHEN excluded.subscription_scope IS cloudflare_daily_billing_receipts.subscription_scope
          AND excluded.charges IS cloudflare_daily_billing_receipts.charges
          AND excluded.billing_account_key IS cloudflare_daily_billing_receipts.billing_account_key
        THEN cloudflare_daily_billing_receipts.subscription_scope END
    WHERE excluded.observed_at > cloudflare_daily_billing_receipts.observed_at
      OR (excluded.observed_at = cloudflare_daily_billing_receipts.observed_at
        AND ((cloudflare_daily_billing_receipts.zone_charges IS NOT NULL
            OR cloudflare_daily_billing_receipts.subscription_scope IS NOT NULL)
          AND (excluded.charges IS NOT cloudflare_daily_billing_receipts.charges
            OR excluded.billing_account_key IS NOT cloudflare_daily_billing_receipts.billing_account_key
            OR excluded.subscription_scope IS NOT cloudflare_daily_billing_receipts.subscription_scope)
          OR cloudflare_daily_billing_receipts.zone_charges IS NOT NULL
            AND excluded.zone_charges IS NOT cloudflare_daily_billing_receipts.zone_charges))`)
    .bind(receipt.date,receipt.observedAt,receipt.account,receipt.charges,receipt.zoneCharges,receipt.subscriptionScope ?? null,
      job.connectionId,job.generation,job.leaseToken,job.historyDate)];
}

export async function cloudflareBillingReceiptWrites(db:D1Database,job:ReceiptJob,page:CollectionPage,
  records:readonly CostRecord[],receivedAt:string,automatic=false,accountId?:string) {
  const receipt = await prepareCloudflareBillingReceipt(job,page,records,receivedAt,accountId);
  return preparedCloudflareBillingReceiptWrites(db,job,receipt,automatic);
}

type ChargeState = 'comparable' | 'adjustment' | 'unverified';

export interface CloudflareCostReading extends DailyCostReading {
  billingPeriodStart: string;
  receiptState: ChargeState;
  subscriptionScope?:string;
}

export interface CloudflareProductReading {
  id: string;
  label: string;
  currency: string;
  date: string;
  observedAt: string;
  billingPeriodStart: string;
  amount: string | null;
}

export function storedInstant(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function chargeState(value:string,adjustment:boolean|null|undefined):ChargeState {
  // Older receipts lack raw adjustment provenance. A visible signed amount still proves an adjustment.
  return adjustment === true || value.startsWith('-') && /[1-9]/.test(value)
    ? 'adjustment' : adjustment === false ? 'comparable' : 'unverified';
}

function productReadings(partition:Charge[],date:string,observedAt:string):CloudflareProductReading[] {
  if (partition.some(([,metric])=>metric === aggregateMetric)) return [];
  const products:CloudflareProductReading[] = [];
  for (const [id,lines] of Map.groupBy(partition,([,metric])=>metric)) {
    const label = productLabels.get(id);
    const [currency,,accountAmount,anchor,adjustment,productOnly] = lines[0]!;
    if (lines.length !== 1 || !label || !storedInstant(anchor) || anchor > midnight(date)) continue;
    const value = accountAmount ?? productOnly;
    const ordinary = typeof value === 'string' && chargeAmount.test(value) && chargeState(value,adjustment) === 'comparable';
    products.push({id,label,currency,date,observedAt,billingPeriodStart:anchor,amount:ordinary ? value : null});
  }
  return products;
}

export function isCloudflareBudgetMetric(id:string):boolean {
  return id === aggregateMetric || id === unclassifiedMetric || productLabels.has(id);
}

function disjointPartition(partition:Charge[]) {
  const metrics = new Set(partition.map(([,metric]) => metric));
  return metrics.size === partition.length && (!metrics.has(aggregateMetric) || metrics.size === 1) &&
    partition.every(([,metric])=>isCloudflareBudgetMetric(metric));
}

function reading(partition:Charge[], date:string, observedAt:string, includeServices:boolean, requireAdjustmentProvenance:boolean): CloudflareCostReading | undefined {
  const [currency,,,anchor] = partition[0]!;
  const chargeStart = midnight(date);
  if (!storedInstant(anchor) || anchor > chargeStart || !disjointPartition(partition)) return;
  const services: NonNullable<DailyCostReading['services']>[number][] = [];
  let amount = '0';
  let receiptState: ChargeState = 'comparable';
  for (const [,metric,value,periodStart,adjustment] of partition) {
    const label = productLabels.get(metric);
    if (typeof value !== 'string' || !chargeAmount.test(value) || periodStart !== anchor) return;
    const state = chargeState(value,adjustment);
    if (requireAdjustmentProvenance && state === 'unverified') return;
    if (state === 'adjustment' || receiptState === 'comparable') receiptState = state;
    amount = addDecimal(amount,value);
    if (includeServices && label) {
      services.push({id:metric,label,amount:value});
    }
  }
  return {
    date,currency,amount,billingPeriodStart:anchor,receiptState,projects:[],chargeStart,chargeEnd:dayAfter(date),observedAt,
    sourceRecordKey:JSON.stringify([date,currency,observedAt]),
    ...(includeServices && partition[0]![1] !== aggregateMetric ? {services:services.sort((a,b) => a.id.localeCompare(b.id))} : {})
  };
}

function isCharge(line:unknown):line is Charge {
  if (!Array.isArray(line) || line.length < 4 || line.length > 6) return false;
  const [currency,metric,amount,anchor,adjustment,productOnly] = line;
  return typeof currency === 'string' && typeof metric === 'string' && (amount === null || typeof amount === 'string') &&
    (anchor === null || typeof anchor === 'string') && (adjustment == null || typeof adjustment === 'boolean') &&
    (productOnly === undefined || typeof productOnly === 'string' && amount === null && productLabels.has(metric) && typeof adjustment === 'boolean');
}

const budgetCurrencies = new Set(Intl.supportedValuesOf('currency'));

export function cloudflareBudgetDailyAmounts(receipt:Pick<Receipt,'date'|'observedAt'|'charges'> & {conflicts:string},anchor:string) {
  if (!receipt.charges) return [];
  let lines:unknown;
  try { lines = JSON.parse(receipt.charges); } catch { return []; }
  if (!Array.isArray(lines) || !lines.every(isCharge)) return [];
  const conflicts = new Set<string>(JSON.parse(receipt.conflicts));
  const days:Array<{date:string;observedAt:string;amount:string;currency:string;metricId:string}> = [];
  for (const [currency,partition] of Map.groupBy(lines,line=>line[0])) {
    if (!budgetCurrencies.has(currency) || conflicts.has(currency)) continue;
    const report = (metricId:string,amount:string) => days.push({date:receipt.date,observedAt:receipt.observedAt,currency,metricId,amount});
    if (!disjointPartition(partition)) continue;
    const account = reading(partition,receipt.date,receipt.observedAt,false,false);
    if (account?.billingPeriodStart === anchor) report(aggregateMetric,account.amount);
    for (const [,metric,amount,start,,productOnly] of partition) {
      if (metric !== aggregateMetric && start === anchor) {
        const value = amount ?? productOnly;
        if (typeof value === 'string' && chargeAmount.test(value)) report(metric,value);
      }
    }
  }
  return days;
}

// Keep duplicate lines while comparing the partition independently of provider order.
type ReceiptAlias = 'peer'|'r';

function orderedCurrencyCharges(receipt:ReceiptAlias,currency:string) {
  return `(SELECT json_group_array(line) FROM (
    SELECT point.value AS line FROM json_each(${receipt}.charges) point
    WHERE (CASE WHEN point.type='array' THEN point.value ->> '$[0]' END)=${currency} ORDER BY point.value
  ))`;
}

function comparableZoneCharges(receipt:ReceiptAlias,currency:string) {
  const normalized = (value:string) => `CASE WHEN ${value} LIKE '%.%.%' OR ${value} LIKE '%.' OR ${value} GLOB '*[^0-9.-]*' THEN NULL
    WHEN instr(${value},'.')>0 THEN rtrim(rtrim(${value},'0'),'.') ELSE ${value} END`;
  return `(SELECT CASE WHEN count(*)=1 THEN min(signature) END FROM (
    SELECT CASE WHEN json_array_length(partition.value)=3 AND json_type(partition.value,'$[1]')='text'
      AND json_type(partition.value,'$[2]')='array' THEN
      json_array(${normalized('partition.value ->> 1')},(SELECT json_group_array(line) FROM (
        SELECT CASE WHEN point.type='array' THEN CASE WHEN json_array_length(point.value)=3
          AND json_type(point.value,'$[0]')='text' AND json_type(point.value,'$[1]')='text' AND json_type(point.value,'$[2]')='text'
          THEN json_array(point.value ->> 0,${normalized('point.value ->> 2')}) END END AS line
        FROM json_each(partition.value,'$[2]') point ORDER BY CASE WHEN point.type='array' THEN point.value ->> 0 END
      ))) END AS signature FROM json_each(${receipt}.zone_charges) partition
    WHERE (CASE WHEN partition.type='array' THEN partition.value ->> 0 END)=${currency}
  ))`;
}

export function conflictingPartition(field:'charges'|'zone_charges',currency:string) {
  const partition = field === 'charges' ? orderedCurrencyCharges : comparableZoneCharges;
  return `CASE WHEN peer.${field} IS r.${field} THEN 0 WHEN peer.${field} IS NULL THEN 1
    ELSE ${partition('peer',currency)} IS NOT ${partition('r',currency)} END`;
}

export const samePayerPeer = `peer.billing_account_key=r.billing_account_key AND peer.charge_date=r.charge_date
  AND peer.connection_id<>r.connection_id AND peer.observed_at>=r.observed_at`;

function conflictingCurrencies(field:'charges'|'zone_charges') {
  return `(SELECT json_group_array(currency.code) FROM (
    SELECT DISTINCT value ->> '$[0]' AS code FROM json_each(r.charges) WHERE type='array'
  ) currency WHERE EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts peer
    WHERE ${samePayerPeer} AND peer.observed_at<=?6 AND ${conflictingPartition(field,'currency.code')}))`;
}

export function invalidCloudflareZoneReceiptDays(daysBinding:string) {
  // A same-timestamp conflicting replacement can only clear the selected receipt's zone breakdown.
  // Find changed evidence for the pending currency once, before checking which zones used it.
  return `SELECT proof.value ->> '$.date' AS date FROM pending p CROSS JOIN json_each(${daysBinding}) proof
    LEFT JOIN cloudflare_daily_billing_receipts r ON r.connection_id=p.connection_id
      AND r.charge_date=proof.value ->> '$.date'
      AND r.observed_at=proof.value ->> '$.observedAt' AND r.billing_account_key=p.pending_billing_account_key
    WHERE r.zone_charges IS NULL OR EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts peer
      WHERE ${samePayerPeer} AND (${conflictingPartition('charges','p.currency')}
        OR ${conflictingPartition('zone_charges','p.currency')}))`;
}

export async function loadCloudflareCostEvidence(db: D1Database, options: {
  start:string; end:string; observedThrough:string; exclude?:{start:string;end:string}; currentStart?:string; connectionId?:string;
  includeServices?:boolean; includeResources?:boolean; includeIndependentProducts?:boolean;
  rejectConflictingPeers?:boolean; requireAdjustmentProvenance?:boolean; allowOversizedGaps?:boolean;
  ordinaryZoneResourcesOnly?:boolean; expectedBillingAnchor?:string; requireSubscriptionScope?:boolean;
  includeReceiptProof?:boolean; witnessedProductMetricId?:string;
}) {
  const {start,end,exclude,observedThrough,connectionId,includeServices = false,includeResources = false,includeIndependentProducts = false,
    rejectConflictingPeers = false,requireAdjustmentProvenance = false,allowOversizedGaps = false,ordinaryZoneResourcesOnly = false,
    expectedBillingAnchor,requireSubscriptionScope = false,includeReceiptProof = false,witnessedProductMetricId} = options;
  // Zone diagnosis needs matching account adjustment evidence, even if peer zone amounts agree.
  const zoneAccountPeers = includeResources && ordinaryZoneResourcesOnly && !rejectConflictingPeers;
  const accountConflicts = rejectConflictingPeers || zoneAccountPeers ? conflictingCurrencies('charges') : "'[]'";
  const conflicted = zoneAccountPeers ? `CASE WHEN r.zone_charges IS NOT NULL THEN ${accountConflicts} ELSE '[]' END` : accountConflicts;
  const subscriptionScopeConflict = requireSubscriptionScope
    ? `EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts peer WHERE ${samePayerPeer} AND peer.observed_at<=?6
        AND peer.subscription_scope IS NOT r.subscription_scope)` : '0';
  const zoneFields = includeResources ? `r.zone_charges AS zoneCharges,CASE WHEN r.zone_charges IS NOT NULL
    THEN ${conflictingCurrencies('zone_charges')} ELSE '[]' END`
    : "NULL AS zoneCharges,'[]'";
  const {results} = await db.prepare(`
    WITH accounts AS (
      SELECT id,label FROM connections WHERE provider_id = 'cloudflare'
        ${connectionId === undefined ? '' : 'AND id = ?1'} LIMIT 2
    ), scope AS (
      SELECT count(*) AS connectionCount,min(id) AS id,min(label) AS label FROM accounts
    )
    SELECT s.*,r.charge_date AS date,r.observed_at AS observedAt,r.billing_account_key AS account,r.charges,
      ${requireSubscriptionScope ? 'r.subscription_scope' : 'NULL'} AS subscriptionScope,
      ${subscriptionScopeConflict} AS subscriptionScopeConflict,${conflicted} AS conflictedCurrencies,${zoneFields} AS conflictedZoneCurrencies
    FROM scope s LEFT JOIN cloudflare_daily_billing_receipts r
      ON s.connectionCount = 1 AND r.connection_id = s.id AND r.charge_date >= ?2 AND r.charge_date < ?3
      AND (r.charge_date < ?4 OR r.charge_date >= ?5) AND r.observed_at <= ?6
    LIMIT ${dateLimit + 1}
  `).bind(connectionId ?? null,start,end,exclude?.start ?? end,exclude?.end ?? end,observedThrough)
    .all<Receipt & {connectionCount:number;id:string;label:string}>();

  const scope = results[0]!;
  const empty = {connection:null,rows:[],currencies:[],products:[],misalignedCurrencies:[],subscriptionScopeUnavailableCurrencies:[],latestDate:null,latestSubscriptionScope:null};
  if (!scope.connectionCount) return {...empty,state:'no_connection' as const};
  if (scope.connectionCount > 1) return {...empty,state:'ambiguous_scope' as const};
  const connection = {id:scope.id,label:scope.label};
  if (results.length > dateLimit || (!allowOversizedGaps && results.some(row => row.date && row.charges === null))) {
    return {...empty,connection,state:'too_many' as const};
  }
  const accounts = new Set(results.flatMap(row => row.account ? [row.account] : []));
  if (accounts.size > 1) return {...empty,state:'ambiguous_scope' as const};

  const currencies = new Set<string>();
  const witnessed: {date:string;currency:string}[] = [];
  const misaligned = new Set<string>();
  const usableScopes = new Map<string,string>();
  const scopeUnavailable = new Set<string>();
  const rows:CloudflareCostReading[] = [];
  const products:CloudflareProductReading[] = [];
  let latestDate:string|null = null;
  let latestSubscriptionScope:string|null = null;
  for (const receipt of results) {
    if (!receipt.date || !receipt.charges || !storedInstant(midnight(receipt.date)) || !storedInstant(receipt.observedAt)) continue;
    if (dayAfter(receipt.date) > receipt.observedAt) continue;
    const charges = JSON.parse(receipt.charges) as Charge[];
    const hasChargeShape = charges.every(row => Array.isArray(row) && row.length >= 4 && row.length <= 6 && typeof row[0] === 'string');
    if (!latestDate || receipt.date > latestDate) {
      latestDate = receipt.date;
      // Subscription coverage belongs to the entire account, even when the latest receipt lists other currencies.
      latestSubscriptionScope = hasChargeShape && receipt.account && !receipt.subscriptionScopeConflict
        ? receipt.subscriptionScope : null;
    }
    if (!hasChargeShape) continue;
    const conflicts = new Set<string>(JSON.parse(receipt.conflictedCurrencies));
    const zoneConflicts = new Set<string>(JSON.parse(receipt.conflictedZoneCurrencies));
    for (const [currency,partition] of Map.groupBy(charges,([code]) => code)) {
      if (!/^[A-Z]{3}$/.test(currency)) continue;
      currencies.add(currency);
      if (options.currentStart !== undefined && (witnessedProductMetricId === undefined ||
        partition.some(([,metric])=>metric===witnessedProductMetricId))) witnessed.push({date:receipt.date,currency});
      const billingScope = receipt.subscriptionScope;
      if (requireSubscriptionScope) {
        const knownScope = usableScopes.get(currency);
        if (!billingScope || receipt.subscriptionScopeConflict || knownScope && knownScope !== billingScope) {
          scopeUnavailable.add(currency);
        }
        if (billingScope) usableScopes.set(currency,billingScope);
      }
      if ((rejectConflictingPeers && conflicts.has(currency)) || !receipt.account) continue;
      if (expectedBillingAnchor && partition.some(([,,,anchor]) => storedInstant(anchor) &&
        anchor <= midnight(receipt.date) && anchor !== expectedBillingAnchor)) misaligned.add(currency);
      const result = reading(partition,receipt.date,receipt.observedAt,includeServices,requireAdjustmentProvenance);
      if (result) {
        const ordinary = result.receiptState === 'comparable' && !conflicts.has(currency);
        if (receipt.zoneCharges && !zoneConflicts.has(currency) && (!ordinaryZoneResourcesOnly || ordinary)) {
          result.resources = readCloudflareZoneCharges(receipt.zoneCharges,currency,result.amount,{ordinaryOnly:ordinaryZoneResourcesOnly});
        }
        if (requireSubscriptionScope && billingScope) result.subscriptionScope = billingScope;
        rows.push(result);
      }
      if (includeIndependentProducts) products.push(...productReadings(partition,receipt.date,receipt.observedAt));
    }
  }
  rows.sort((a,b) => a.date.localeCompare(b.date) || a.currency.localeCompare(b.currency));
  const receiptProof = includeReceiptProof ? results.flatMap(({date,observedAt,charges})=>date && charges!==null
    ? [[date,observedAt,charges] as [string,string,string]] : []) : undefined;
  return {state:'ready' as const,connection,billingAccountKey:accounts.values().next().value ?? null,rows,products,
    currencies:[...currencies].sort(),...evidenceWindowCurrencies(options.currentStart,witnessed),misalignedCurrencies:[...misaligned].sort(),subscriptionScopeUnavailableCurrencies:[...scopeUnavailable].sort(),
    latestDate,latestSubscriptionScope,receiptProof};
}
