import type { CollectionPage, CostRecord } from '../../../../../packages/plugin-sdk/src/index.ts';
import { moonshotDailyCharge } from '../../../../../packages/providers/src/cost-mapping.ts';
import { dimensionId } from '../../../../../packages/providers/src/usage-quantities.ts';

interface Product {
  id:string;
  label:string;
  amount:string;
  cash:string;
  voucher:string;
}

export interface MoonshotProductProof {
  cash:string;
  voucher:string;
  products:Product[];
}

const maxProducts = 128;
const maxBytes = 16 * 1024;
const encoder = new TextEncoder();
type Amounts = Pick<Product,'amount'|'cash'|'voucher'>;
const accountMetrics = new Map<string,keyof Amounts>([
  [moonshotDailyCharge,'amount'],['moonshot.daily_recharge_deduction','cash'],['moonshot.daily_voucher_deduction','voucher']
]);
const productMetrics = new Map<string,keyof Amounts>([
  ['moonshot.daily_product_fee','amount'],['moonshot.daily_product_recharge_deduction','cash'],
  ['moonshot.daily_product_voucher_deduction','voucher']
]);

function nativeAmount(value:unknown):bigint|null {
  if (typeof value!=='string' || value.length>20 || !/^(?:0|[1-9]\d{0,13})(?:\.\d{0,4}[1-9])?$/.test(value)) return null;
  const [whole,fraction=''] = value.split('.');
  const units = BigInt(whole + fraction.padEnd(5,'0'));
  return units < 1n<<63n ? units : null;
}

function productLabel(id:string) {
  // Three independently escaped components. A literal slash inside a product is part of its name.
  if (id.length>3*192*3+10) return null;
  const [prefix,...encoded] = id.split('/');
  if (prefix!=='product' || encoded.length!==3) return null;
  try {
    const parts = encoded.map(decodeURIComponent);
    for (const part of parts) {
      if (part!==part.trim() || encoder.encode(part).length>192 || /(?:^|[^\p{L}\p{N}])sk-/iu.test(part) ||
          !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._:/+()-]*$/u.test(part)) return null;
    }
    return dimensionId('product',...parts)===id ? parts.join(' · ') : null;
  } catch {
    return null;
  }
}

function object(value:unknown):value is Record<string,unknown> {
  return typeof value==='object' && value!==null && !Array.isArray(value);
}

function withinBudget(raw:string) {
  return raw.length<=maxBytes && encoder.encode(raw).length<=maxBytes;
}

// This is the only path to both newly stored and subsequently displayed proof.
// Rebuild every field, including the human-readable label, from its native identity.
function reconcile(billedAmount:unknown, value:unknown):MoonshotProductProof|null {
  if (!object(value) || typeof value.cash!=='string' || typeof value.voucher!=='string' ||
      !Array.isArray(value.products) || value.products.length>maxProducts) return null;
  const total = nativeAmount(billedAmount), cash = nativeAmount(value.cash), voucher = nativeAmount(value.voucher);
  if (total===null || cash===null || voucher===null || cash+voucher!==total) return null;

  const products:Product[] = [];
  const ids = new Set<string>();
  let sumAmount = 0n, sumCash = 0n, sumVoucher = 0n;
  for (const row of value.products as unknown[]) {
    if (!object(row) || typeof row.id!=='string' || ids.has(row.id) ||
        typeof row.amount!=='string' || typeof row.cash!=='string' || typeof row.voucher!=='string') return null;
    const label = productLabel(row.id);
    const a = nativeAmount(row.amount), c = nativeAmount(row.cash), v = nativeAmount(row.voucher);
    if (label===null || a===null || c===null || v===null || c+v!==a) return null;
    sumAmount+=a;
    sumCash+=c;
    sumVoucher+=v;
    ids.add(row.id);
    products.push({id:row.id,label,amount:row.amount,cash:row.cash,voucher:row.voucher});
  }
  if (sumAmount!==total || sumCash!==cash || sumVoucher!==voucher) return null;
  products.sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
  return {cash:value.cash,voucher:value.voucher,products};
}

/** The caller has accepted the scoped, settled organization bill for this receipt. */
export function prepareMoonshotProductProof(page:CollectionPage, record:CostRecord):MoonshotProductProof|null {
  const sources = page.sources?.filter(source=>source.id==='moonshot-admin-product-bills');
  const source = sources?.length===1 ? sources[0] : undefined;
  if (page.nextCursor!==undefined || !source || source.error!==undefined || source.restriction!==undefined ||
      (source.status!=='available' && source.status!=='no_data')) return null;
  const account:Partial<Amounts> = {};
  const products = new Map<string,Partial<Amounts>>();
  for (const point of page.observations) {
    const accountAxis = accountMetrics.get(point.metricId);
    const axis = accountAxis ?? productMetrics.get(point.metricId);
    if (!axis) continue;
    const isCharge = point.metricId===moonshotDailyCharge;
    if (point.source!=='api' || point.quality!=='actual' || point.completeness!=='complete' || point.unit!=='money' ||
        point.kind!==(isCharge ? 'cost' : 'gauge') || point.coverage!==(accountAxis ? 'account' : 'resource') ||
        point.reportedDate!==record.reportedDate || point.periodStart!==record.chargePeriodStart ||
        point.periodEnd!==record.chargePeriodEnd || point.currency!==record.billingCurrency || point.observedAt!==record.observedAt ||
        point.providerUpdatedAt!==undefined || point.resetAt!==undefined || point.quotaAccountId!==undefined ||
        point.quotaLimitKind!==undefined) return null;
    if (isCharge) {
      const evidence = point.costEvidence;
      if (!evidence || evidence.billingAccountId!==page.moonshotBillingEvidence?.billingAccountId ||
          Object.keys(evidence).length!==1) return null;
    } else if (point.costEvidence!==undefined) return null;
    let amounts = account;
    if (accountAxis) {
      if (point.resourceId!=='account') return null;
    } else {
      amounts = products.get(point.resourceId) ?? {};
      products.set(point.resourceId,amounts);
      if (products.size>maxProducts) return null;
    }
    if (Object.hasOwn(amounts,axis)) return null;
    amounts[axis] = point.value;
  }
  if (account.amount!==record.reportedCost || (source.status==='no_data')!==(products.size===0)) return null;
  const proof = reconcile(account.amount,{cash:account.cash,voucher:account.voucher,
    products:Array.from(products,([id,amounts])=>({id,...amounts}))});
  return proof && withinBudget(JSON.stringify(proof)) ? proof : null;
}

export function readMoonshotProductProof(raw:string, billedAmount:string):MoonshotProductProof|null {
  if (typeof raw!=='string' || !withinBudget(raw)) return null;
  try {
    const proof = reconcile(billedAmount,JSON.parse(raw));
    // Only accept the normalized representation written for this receipt. This
    // also rejects duplicate JSON keys, extraneous fields, and substituted labels.
    return proof && JSON.stringify(proof)===raw ? proof : null;
  } catch {
    return null;
  }
}
