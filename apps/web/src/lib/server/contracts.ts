import { decryptCredentials, digestToken } from '../../../../../packages/core/src/security.ts';
import { activePosthogInvoice } from './posthog-invoice-voids.ts';
import { accountKey, aimlapiWalletCharge, invoiceDocumentMetrics } from '../../../../../packages/providers/src/cost-mapping.ts';
import { currency as checkedCurrency } from '../../../../../packages/plugin-sdk/src/validation.ts';
import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import {
  contractAmounts, isContractDate, nextContractRenewal, type ContractSchedule, type ContractTerms
} from '../../../../../packages/pricing/src/contract-schedule.ts';
import { activeNovitaInvoice } from './cost-records.ts';

export interface ContractInput extends ContractSchedule, ContractTerms {
  name: string;
  billingMode: 'connection' | 'manual';
  connectionId: string | null;
  projectId: string | null;
  url: string | null;
}
export interface FixedContract extends ContractInput {
  id: string;
  revision: number;
  archivedAt: string | null;
}
export interface ContractCharge {
  evidence: string;
  sourceRecordKey: string;
  metricId: string;
  amount: string;
  currency: string;
  sourceType: 'provider_api' | 'native_focus';
  observedAt: string;
}
export interface ContractLink extends Omit<ContractCharge,'evidence'|'sourceType'> {
  sourceType: ContractCharge['sourceType'] | 'manual_invoice';
  invoiceNumber?: string | null;
  invoiceLine?: number | null;
  invoiceIssuedOn?: string | null;
  invoiceServiceStart?: string | null;
  invoiceServiceEnd?: string | null;
  id: string;
  contractId: string;
  contractName: string;
  projectId: string | null;
  connectionId: string;
  renewalOn: string;
  status: 'paid' | 'recorded' | 'changed' | 'missing' | 'unlinked';
}
type SaveResult = {status:'saved'; id:string} | {status:'invalid'|'changed'|'locked'|'limit'};

export const activeContractLimit = 250;
const columns = {
  name:'name', billingMode:'billing_mode', connectionId:'connection_id', projectId:'project_id', url:'url',
  cadence:'cadence', startsOn:'starts_on', endsOn:'ends_on', firstRenewalOn:'first_renewal_on',
  currency:'currency', amount:'amount', taxTreatment:'tax_treatment', taxAmount:'tax_amount'
} satisfies Record<keyof ContractInput,string>;
const fields = Object.keys(columns) as (keyof ContractInput)[];
const selectContract = 'id, revision, archived_at AS archivedAt, ' + fields.map(k => columns[k] + ' AS ' + k).join(', ');

export async function getContract(db: D1Database, id: string) {
  return db.prepare(`SELECT ${selectContract} FROM fixed_contracts WHERE id = ?`).bind(id).first<FixedContract>();
}

/** The 251st row signals another page. */
export async function listContracts(db: D1Database, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('invalid_offset');
  return (await db.prepare(`SELECT ${selectContract} FROM fixed_contracts ORDER BY archived_at IS NOT NULL, name, id LIMIT ? OFFSET ?`)
    .bind(activeContractLimit+1,offset).all<FixedContract>()).results;
}

export interface ContractBillingScope {
  connectionId?: string;
  projectId?: string;
  currency?: string;
}

function contractBillingFilter(scope: ContractBillingScope, payer: string, currency: string) {
  const conditions = [];
  const args: string[] = [];
  if (scope.connectionId !== undefined) {
    conditions.push(`${payer} = ?`);
    args.push(scope.connectionId);
  }
  if (scope.projectId !== undefined) {
    conditions.push('c.project_id = ?');
    args.push(scope.projectId);
  }
  if (scope.currency !== undefined) {
    conditions.push(`${currency} = ?`);
    args.push(scope.currency);
  }
  return {predicate:conditions.join(' AND ') || '1',args};
}

function activeContractsStatement(db: D1Database, scope: ContractBillingScope | undefined, limit: number) {
  const filter = scope && contractBillingFilter(scope,'c.connection_id','c.currency');
  return db.prepare(`SELECT ${selectContract} FROM fixed_contracts c WHERE archived_at IS NULL
    ${filter ? 'AND ' + filter.predicate : ''}
    ORDER BY name, id LIMIT ?`).bind(...(filter?.args ?? []),limit);
}

export async function listActiveContracts(db: D1Database, scope?: ContractBillingScope) {
  return (await activeContractsStatement(db,scope,activeContractLimit).all<FixedContract>()).results;
}

function validFee(value: unknown, maxLength=128): value is string {
  return typeof value === 'string' && value.length <= maxLength && /^\d+(?:\.\d+)?$/.test(value) && value.trim() === value;
}

function normalizedInput(input: ContractInput): ContractInput | null {
  try {
    const name = input.name.trim();
    if (!name || name.length > 120 || /[\x00-\x1F\x7F]/.test(name) ||
      (input.billingMode !== 'connection' && input.billingMode !== 'manual') ||
      (input.billingMode === 'manual' && input.connectionId !== null) ||
      ![input.projectId,input.connectionId].every(id => id === null || typeof id === 'string' && id.length > 0 && id.length <= 128) ||
      !validFee(input.amount) || (input.taxAmount !== null && !validFee(input.taxAmount))) return null;
    const currency = checkedCurrency(input.currency);
    nextContractRenewal(input,input.startsOn);
    contractAmounts(input,input.cadence);
    if (input.taxAmount !== null) {
      if (input.taxTreatment === 'unknown' ||
        (input.taxTreatment === 'exempt' && addDecimal(input.taxAmount,'0') !== '0') ||
        (input.taxTreatment === 'included' && subtractDecimal(input.amount,input.taxAmount).startsWith('-'))) return null;
    }
    if (input.url !== null) {
      if (typeof input.url !== 'string' || input.url.length > 2048 || !/^https:\/\//i.test(input.url) ||
        /[\s\\]/.test(input.url)) return null;
      const url = new URL(input.url);
      const secret = /^(?:access_token|refresh_token|id_token|token|api[_-]?key|secret|client_secret|password|authorization|signature|x-amz-signature)$/i;
      if (url.protocol !== 'https:' || url.username || url.password ||
        [...url.searchParams.keys(),...new URLSearchParams(url.hash.slice(1)).keys()].some(key => secret.test(key))) return null;
    }
    return {...input,name,currency};
  } catch {
    return null;
  }
}

const referenceGuard = `(? IS NULL OR EXISTS (SELECT 1 FROM projects WHERE id = ?))
  AND (? IS NULL OR EXISTS (SELECT 1 FROM connections WHERE id = ? AND provider_id <> 'fixture'))`;

export async function saveContract(db: D1Database, input: ContractInput, id?: string, revision?: number): Promise<SaveResult> {
  const value = normalizedInput(input);
  if (!value) return {status:'invalid'};
  const values = fields.map(key => value[key]);
  const refs = [value.projectId,value.projectId,value.connectionId,value.connectionId];
  if (id === undefined) {
    if (revision !== undefined || value.billingMode === 'connection' && !value.connectionId) return {status:'invalid'};
    const newId = crypto.randomUUID();
    const created = await db.prepare(`INSERT INTO fixed_contracts(id, ${Object.values(columns).join(',')})
      SELECT ?, ${fields.map(() => '?').join(',')} WHERE ${referenceGuard}
      AND (SELECT count(*) FROM fixed_contracts WHERE archived_at IS NULL) < ? RETURNING id`)
      .bind(newId,...values,...refs,activeContractLimit).first<{id:string}>();
    if (created) return {status:'saved',id:newId};
    const valid = await db.prepare(`SELECT 1 AS ok WHERE ${referenceGuard}`).bind(...refs).first();
    return {status:valid ? 'limit' : 'invalid'};
  }
  const current = await getContract(db,id);
  if (!current || current.archivedAt !== null || current.revision !== revision) return {status:'changed'};
  if (value.billingMode === 'connection' && !value.connectionId &&
    (current.billingMode !== 'connection' || current.connectionId !== null)) return {status:'invalid'};

  const history = await db.prepare(`SELECT renewal_on AS lastRenewal FROM contract_charge_links
    WHERE contract_id = ? ORDER BY renewal_on DESC LIMIT 1`).bind(id).first<{lastRenewal:string}>();
  if (history) {
    const fixed = ['billingMode','connectionId','projectId','cadence','startsOn','firstRenewalOn','currency','taxTreatment'] as const;
    if (fixed.some(key => value[key] !== current[key]) || subtractDecimal(value.amount,current.amount) !== '0' ||
      (value.taxAmount === null || current.taxAmount === null ? value.taxAmount !== current.taxAmount :
        subtractDecimal(value.taxAmount,current.taxAmount) !== '0') ||
      (value.endsOn !== null && value.endsOn <= history.lastRenewal)) return {status:'locked'};
  }
  if (!await db.prepare(`SELECT 1 AS ok WHERE ${referenceGuard}`).bind(...refs).first()) return {status:'invalid'};
  const updated = await db.prepare(`UPDATE fixed_contracts SET ${Object.values(columns).map(col => col+' = ?').join(',')}, revision = revision + 1
    WHERE id = ? AND revision = ? AND archived_at IS NULL AND ${referenceGuard} RETURNING id`)
    .bind(...values,id,revision,...refs).first<{id:string}>();
  return updated ? {status:'saved',id} : {status:'changed'};
}

export async function archiveContract(db: D1Database, id: string, revision: number) {
  return !!await db.prepare(`UPDATE fixed_contracts SET archived_at = ?, revision = revision + 1
    WHERE id = ? AND revision = ? AND archived_at IS NULL RETURNING id`).bind(new Date().toISOString(),id,revision).first();
}

// SQLite NUMERIC affinity rounds large fees. Normalize nonnegative decimal text without casting it to a number.
const integerPart = "COALESCE(NULLIF(ltrim(substr(m.billed_cost || '.', 1, instr(m.billed_cost || '.', '.') - 1), '0'), ''), '0')";
const fractionPart = "CASE WHEN instr(m.billed_cost, '.') > 0 THEN rtrim(substr(m.billed_cost, instr(m.billed_cost, '.') + 1), '0') ELSE '' END";
const exactAmount = `(${integerPart} || rtrim('.' || (${fractionPart}), '.'))`;
const validBilledRecord = `m.billed_cost IS NOT NULL AND m.source_type IN ('provider_api','native_focus') AND m.completeness = 'complete'
  AND m.grain <> 'month_to_date' AND length(m.billed_cost) BETWEEN 1 AND 512
  AND m.billed_cost NOT GLOB '*[^0-9.]*' AND m.billed_cost NOT GLOB '.*' AND m.billed_cost NOT GLOB '*.'
  AND m.billed_cost NOT LIKE '%.%.%' AND ${activeNovitaInvoice('m')} AND ${activePosthogInvoice('m')}
  AND m.metric_id IS NOT '${aimlapiWalletCharge}'
  AND (m.metric_id <> 'vercel.daily_billed_cost' OR m.mapping_version = 'vercel/2')
  AND (p.provider_id <> 'cloudflare' OR m.metric_id NOT GLOB 'cloudflare.*_billed_usage_cost')
  AND m.mapping_version NOT IN ('upstash/1','upstash/unclassified','leaseweb/cancelled_invoice',
    'apify/legacy_cycle_snapshot','dnsimple/legacy_issue_day','heroku/legacy_invoice','novita/legacy_payable',
    'aircloud/legacy_daily','atlas_cloud/legacy_daily','brightdata/legacy_daily','fal/superseded')`;

function coversRenewal(date: string) {
  const overlapsDay = (start: string, end: string) => `julianday(${start}) < julianday(${date}, '+1 day')
    AND julianday(${end}) > julianday(${date})`;
  // A broader invoice window must never override a specific, conflicting charge day.
  return `(m.reported_date IS NULL OR m.reported_date = ${date}) AND CASE WHEN m.charge_period_start IS NOT NULL OR m.charge_period_end IS NOT NULL
    THEN ${overlapsDay('m.charge_period_start','m.charge_period_end')}
    WHEN m.reported_date IS NOT NULL THEN m.reported_date = ${date}
    ELSE ${overlapsDay('m.billing_period_start','m.billing_period_end')} END`;
}

// Collection and source revision timestamps can change without changing the underlying charge.
const snapshot = `json_object('providerId',p.provider_id,'connectionId',m.connection_id,'sourceRecordKey',m.source_record_key,
  'serviceName',m.service_name,'amount',${exactAmount},'currency',m.billing_currency,
  'metricId',m.metric_id,'sourceType',m.source_type,'sourceRef',m.source_ref,'mappingVersion',m.mapping_version,
  'focusInputVersion',m.focus_input_version,'billingAccountKey',m.billing_account_key,'resourceId',m.resource_id,
  'grain',m.grain,'scope',m.scope,'chargeStart',m.charge_period_start,'chargeEnd',m.charge_period_end,
  'billingStart',m.billing_period_start,'billingEnd',m.billing_period_end,'reportedDate',m.reported_date)`;

// Invoice resources have stable native document or line identities. Export keys may include
// connection-specific prefixes or change when an invoice's dates or denomination are corrected.
const documentMetrics = [...invoiceDocumentMetrics].map(metric => "'" + metric + "'").join(',');
function chargeKey(alias: 'm' | 'peer') {
  const row = alias;
  return `json_array(${row}.metric_id,${row}.scope,${row}.resource_id,
    CASE WHEN ${row}.resource_id IS NOT NULL AND ${row}.metric_id IN (${documentMetrics})
      THEN NULL ELSE json_array(${row}.grain,coalesce(${row}.charge_period_start,${row}.reported_date,${row}.billing_period_start),
                                coalesce(${row}.charge_period_end,${row}.billing_period_end)) END)`;
}
const nativeLine = chargeKey('m');
const payerKey = "NULLIF(m.billing_account_key,'')";

// Use the native source key and report dimensions as alternative matches. The first lookup seeks
// the cost record primary key; the second seeks the peer's metric and resource index.
function unsafePeer(match: string) {
  return `EXISTS (SELECT 1 FROM connections other CROSS JOIN cost_records peer
    WHERE other.provider_id = p.provider_id AND other.id <> m.connection_id AND peer.connection_id = other.id
    AND peer.billed_cost IS NOT NULL AND peer.source_type IN ('provider_api','native_focus') AND ${match}
    AND (NULLIF(peer.billing_account_key,'') IS NULL OR ${payerKey} IS NULL
      OR (peer.billing_account_key = ${payerKey}
        AND (COALESCE(peer.source_revision,peer.observed_at),peer.observed_at) >=
            (COALESCE(m.source_revision,m.observed_at),m.observed_at)
        AND (peer.billing_currency <> m.billing_currency OR ${exactAmount.replaceAll('m.', 'peer.')} <> ${exactAmount}
          OR peer.charge_period_start IS NOT m.charge_period_start OR peer.charge_period_end IS NOT m.charge_period_end
          OR peer.billing_period_start IS NOT m.billing_period_start OR peer.billing_period_end IS NOT m.billing_period_end
          OR peer.reported_date IS NOT m.reported_date))))`;
}
const unambiguousCharge = `NOT ${unsafePeer('peer.source_record_key = m.source_record_key')}
  AND NOT ${unsafePeer(`peer.metric_id = m.metric_id AND peer.resource_id IS m.resource_id AND ${chargeKey('peer')} = ${nativeLine}`)}`;
const sameEvidence = `${validBilledRecord} AND ${snapshot} = l.snapshot AND ${unambiguousCharge}`;
const manualInvoiceType = "json_extract(l.snapshot,'$.sourceType') = 'manual_invoice'";
const currentManualInvoice = `${manualInvoiceType} AND l.provider_id = 'cloudflare' AND p.provider_id = 'cloudflare'
  AND p.generation = json_extract(l.snapshot,'$.generation') AND p.status <> 'paused'`;

/** Inputs are trusted column/parameter SQL expressions supplied by server queries. */
export function paidContractLinkExists(contractIdSql: string, renewalOnSql: string) {
  return `EXISTS (SELECT 1 FROM contract_charge_links l JOIN cost_records m
    ON m.connection_id = l.connection_id AND m.source_record_key = l.source_record_key
    JOIN connections p ON p.id = m.connection_id
    WHERE l.contract_id = ${contractIdSql} AND l.renewal_on = ${renewalOnSql} AND l.unlinked_at IS NULL AND ${sameEvidence})`;
}

async function linkTerms(db: D1Database, id: string, renewalOn: string) {
  if (!isContractDate(renewalOn)) return null;
  const contract = await getContract(db,id);
  if (!contract || contract.billingMode !== 'connection' || !contract.connectionId || contract.archivedAt ||
    nextContractRenewal(contract,renewalOn) !== renewalOn) return null;
  const payable = contractAmounts(contract,contract.cadence).payable;
  return payable ? {revision:contract.revision,connectionId:contract.connectionId,
    currency:payable.currency,amount:addDecimal(payable.amount,'0')} : null;
}

const eligibleFrom = `FROM fixed_contracts c JOIN connections p ON p.id = c.connection_id JOIN cost_records m ON m.connection_id = c.connection_id
  WHERE c.id = ?1 AND c.revision = ?2 AND c.archived_at IS NULL AND c.billing_mode = 'connection'
  AND ${validBilledRecord} AND m.billing_currency = c.currency AND ${exactAmount} = ?3
  AND ${coversRenewal('?4')} AND ${unambiguousCharge}
  AND NOT EXISTS (SELECT 1 FROM contract_charge_links l WHERE l.unlinked_at IS NULL AND l.provider_id = p.provider_id
    AND (l.charge_key = ${nativeLine} OR l.source_record_key = m.source_record_key)
    AND (l.payer_key = ${payerKey} OR (l.connection_id <> m.connection_id AND (l.payer_key IS NULL OR ${payerKey} IS NULL))))
  AND NOT EXISTS (SELECT 1 FROM contract_charge_links l WHERE l.contract_id = c.id AND l.renewal_on = ?4 AND l.unlinked_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM contract_charge_links l WHERE l.connection_id = m.connection_id
    AND l.source_record_key = m.source_record_key AND l.unlinked_at IS NULL)`;

export async function listEligibleCharges(db: D1Database, id: string, renewalOn: string): Promise<ContractCharge[]> {
  const terms = await linkTerms(db,id,renewalOn);
  if (!terms) return [];
  const rows = await db.prepare(`SELECT m.source_record_key AS sourceRecordKey, m.metric_id AS metricId, ${snapshot} AS material,
    ${exactAmount} AS amount, m.billing_currency AS currency, m.source_type AS sourceType, m.observed_at AS observedAt
    ${eligibleFrom} ORDER BY m.observed_at DESC, m.source_record_key LIMIT 100`)
    .bind(id,terms.revision,terms.amount,renewalOn).all<Omit<ContractCharge,'evidence'> & { material:string }>();
  return Promise.all(rows.results.map(async ({material,...charge}) => ({...charge,evidence:await digestToken(material)})));
}

export async function linkContractCharge(db: D1Database, id: string, revision: number, renewalOn: string, sourceRecordKey: string, evidence: string) {
  if (!sourceRecordKey || sourceRecordKey.length > 4096 || typeof evidence !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(evidence)) return false;
  const terms = await linkTerms(db,id,renewalOn);
  if (!terms || terms.revision !== revision) return false;
  const candidate = await db.prepare(`SELECT ${snapshot} AS material FROM fixed_contracts c
    JOIN connections p ON p.id = c.connection_id JOIN cost_records m ON m.connection_id = p.id
    WHERE c.id = ? AND m.source_record_key = ?`).bind(id,sourceRecordKey).first<{material:string}>();
  if (!candidate || await digestToken(candidate.material) !== evidence) return false;
  const linked = await db.prepare(`INSERT INTO contract_charge_links
    (id,contract_id,renewal_on,connection_id,source_record_key,provider_id,payer_key,charge_key,snapshot,observed_at,linked_at)
    SELECT ?5,c.id,?4,m.connection_id,m.source_record_key,p.provider_id,${payerKey},${nativeLine},${snapshot},m.observed_at,?6
    ${eligibleFrom} AND m.source_record_key = ?7 AND ${snapshot} = ?8 ON CONFLICT DO NOTHING RETURNING id`)
    .bind(id,revision,terms.amount,renewalOn,crypto.randomUUID(),new Date().toISOString(),sourceRecordKey,candidate.material).first();
  return !!linked;
}

export interface CloudflareFixedInvoiceInput {
  invoiceNumber: string;
  lineNumber: string;
  issuedOn: string;
  serviceStart: string;
  serviceEnd: string;
  currency: string;
  amount: string;
  attested: boolean;
}

const cloudflareInvoiceGrant = `FROM connections p JOIN credentials k ON k.connection_id=p.id
  WHERE p.id=? AND p.provider_id='cloudflare' AND p.status<>'paused'`;

export function cloudflareFixedInvoiceGeneration(db:D1Database,connectionId:string) {
  return db.prepare(`SELECT p.generation ${cloudflareInvoiceGrant}`).bind(connectionId).first<number>('generation');
}

export async function recordCloudflareFixedInvoice(db:D1Database,key:string,id:string,revision:number,renewalOn:string,
  generation:number,input:CloudflareFixedInvoiceInput,now:Date) {
  const capturedAt=now.toISOString();
  const invoiceNumber=input.invoiceNumber.trim();
  if (input.attested!==true || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}(?![\s\S])/.test(invoiceNumber) ||
      !/^[1-9]\d{0,4}(?![\s\S])/.test(input.lineNumber) || !validFee(input.amount,256) ||
      !isContractDate(input.issuedOn) || input.issuedOn>capturedAt.slice(0,10) ||
      input.serviceStart!==renewalOn || !isContractDate(input.serviceEnd) || input.serviceEnd<input.serviceStart) return false;

  const terms=await linkTerms(db,id,renewalOn);
  if (!terms || terms.revision!==revision || terms.currency!==input.currency || subtractDecimal(terms.amount,input.amount)!=='0') {
    return false;
  }

  const grant=await db.prepare(`SELECT k.encrypted ${cloudflareInvoiceGrant} AND p.generation=?`)
    .bind(terms.connectionId,generation).first<{encrypted:string}>();
  if (!grant) return false;
  let accountId:string | undefined;
  try {
    ({accountId}=await decryptCredentials(key,terms.connectionId,grant.encrypted));
  } catch {
    return false;
  }
  if (!accountId || !/^[A-Fa-f0-9]{32}(?![\s\S])/.test(accountId)) return false;
  const payer=await accountKey('cloudflare',accountId.toLowerCase());
  const identifier=invoiceNumber.toUpperCase();
  const line=Number(input.lineNumber);
  const material=JSON.stringify({
    sourceType:'manual_invoice',metricId:'cloudflare.fixed_invoice_fee',amount:terms.amount,currency:terms.currency,
    invoiceNumber:identifier,invoiceLine:line,invoiceIssuedOn:input.issuedOn,
    invoiceServiceStart:input.serviceStart,invoiceServiceEnd:input.serviceEnd,generation
  });
  const nativeLine=JSON.stringify(['cloudflare_invoice_fixed_fee',identifier,line]);

  // The existing active-link indexes enforce one renewal and one charge across credentials for the same payer.
  const linked=await db.prepare(`INSERT INTO contract_charge_links
    (id,contract_id,renewal_on,connection_id,source_record_key,provider_id,payer_key,charge_key,snapshot,observed_at,linked_at)
    SELECT ?,c.id,?,p.id,?,'cloudflare',?,?,?, ?,?
    FROM fixed_contracts c JOIN connections p ON p.id=c.connection_id JOIN credentials k ON k.connection_id=p.id
    WHERE c.id=? AND c.revision=? AND c.archived_at IS NULL AND c.billing_mode='connection'
      AND p.id=? AND p.generation=? AND p.provider_id='cloudflare' AND p.status<>'paused' AND k.encrypted=?
    ON CONFLICT DO NOTHING RETURNING id`)
    .bind(crypto.randomUUID(),renewalOn,nativeLine,payer,nativeLine,material,capturedAt,capturedAt,id,revision,
      terms.connectionId,generation,grant.encrypted).first();
  return linked!==null;
}

export async function unlinkContractCharge(db: D1Database, id: string, revision: number, linkId: string) {
  return !!await db.prepare(`UPDATE contract_charge_links SET unlinked_at = ? WHERE id = ? AND contract_id = ? AND unlinked_at IS NULL
    AND EXISTS (SELECT 1 FROM fixed_contracts WHERE id = ? AND revision = ?) RETURNING id`)
    .bind(new Date().toISOString(),linkId,id,id,revision).first();
}

const selectLinks = `SELECT l.id, l.contract_id AS contractId, c.name AS contractName, c.project_id AS projectId,
  l.renewal_on AS renewalOn, l.connection_id AS connectionId, l.source_record_key AS sourceRecordKey, l.observed_at AS observedAt,
  json_extract(l.snapshot,'$.amount') AS amount, json_extract(l.snapshot,'$.currency') AS currency,
  json_extract(l.snapshot,'$.sourceType') AS sourceType, json_extract(l.snapshot,'$.metricId') AS metricId,
  json_extract(l.snapshot,'$.invoiceNumber') AS invoiceNumber, json_extract(l.snapshot,'$.invoiceLine') AS invoiceLine,
  json_extract(l.snapshot,'$.invoiceIssuedOn') AS invoiceIssuedOn,
  json_extract(l.snapshot,'$.invoiceServiceStart') AS invoiceServiceStart,
  json_extract(l.snapshot,'$.invoiceServiceEnd') AS invoiceServiceEnd,
  CASE WHEN l.unlinked_at IS NOT NULL THEN 'unlinked'
    WHEN ${currentManualInvoice} THEN 'recorded' WHEN ${manualInvoiceType} THEN 'changed'
    WHEN m.connection_id IS NULL THEN 'missing' WHEN ${sameEvidence} THEN 'paid' ELSE 'changed' END AS status
  FROM contract_charge_links l JOIN fixed_contracts c ON c.id = l.contract_id LEFT JOIN cost_records m
    ON m.connection_id = l.connection_id AND m.source_record_key = l.source_record_key
  LEFT JOIN connections p ON p.id = l.connection_id`;

export async function loadContractLinkForRenewal(db: D1Database, id: string, renewalOn: string) {
  if (!isContractDate(renewalOn)) return null;
  return db.prepare(`${selectLinks} WHERE l.contract_id = ? AND l.renewal_on = ? AND l.unlinked_at IS NULL`)
    .bind(id,renewalOn).first<ContractLink>();
}

export async function listContractLinks(db: D1Database, id: string) {
  return (await db.prepare(`${selectLinks} WHERE l.contract_id = ?
    ORDER BY l.renewal_on DESC, l.linked_at DESC, l.id LIMIT 250`).bind(id).all<ContractLink>()).results;
}

function periodContractLinksStatement(db: D1Database, fromDate: string, toDate: string, scope?: ContractBillingScope) {
  if (!isContractDate(fromDate) || !isContractDate(toDate) || fromDate >= toDate) throw new RangeError('invalid_contract_interval');
  // Keep conflicting links for selected active contracts so reconciliation can flag them for review.
  const active = scope && contractBillingFilter(scope,'c.connection_id','c.currency');
  const archived = scope && contractBillingFilter(scope,'l.connection_id',"json_extract(l.snapshot,'$.currency')");
  const scopePredicate = active && archived ? `AND (
    (c.archived_at IS NULL AND ${active.predicate})
    OR (c.archived_at IS NOT NULL AND ${archived.predicate})
  )` : '';
  const scopeParams = [...(active?.args ?? []),...(archived?.args ?? [])];
  return db.prepare(`${selectLinks} WHERE l.renewal_on >= ? AND l.renewal_on < ? AND l.unlinked_at IS NULL
    ${scopePredicate}
    ORDER BY l.renewal_on, l.contract_id LIMIT 1001`).bind(fromDate,toDate,...scopeParams);
}

/** Half-open renewal date window. A 1001st row signals the report cannot safely total the period. */
export async function loadPeriodContractLinks(db: D1Database, fromDate: string, toDate: string, scope?: ContractBillingScope) {
  return (await periodContractLinksStatement(db,fromDate,toDate,scope).all<ContractLink>()).results;
}

/** Read current contract terms and the selected links in one snapshot. */
export async function loadScopedContractInputs(db: D1Database, fromDate: string, toDate: string, scope: ContractBillingScope) {
  const [contracts,links] = await db.batch<FixedContract | ContractLink>([
    activeContractsStatement(db,scope,activeContractLimit+1),periodContractLinksStatement(db,fromDate,toDate,scope)
  ]);
  return {contracts:contracts!.results as FixedContract[],links:links!.results as ContractLink[]};
}
