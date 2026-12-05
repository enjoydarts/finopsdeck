import { addDecimal, subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import type { Money } from '../../../../../packages/pricing/src/index.ts';
import { conflictingPartition, loadCloudflareCostEvidence, samePayerPeer } from './cloudflare-cost-evidence.ts';

export type CycleGrant={generation:number;encrypted:string};

type IssuedRow={currency:string;forecast:Money;opening:string};
export interface CloudflareNativeCycleBacktest {
  periodStart:string;
  periodEnd:string;
  issuedAt:string;
  requiresClosingReview:boolean;
  rows:Array<{currency:string;forecast:Money;actual:Money|null;absoluteError:Money|null;actualAsOf:string|null}>;
}

type ClosedIssue={periodStart:string;periodEnd:string;issuedAt:string;payerKey:string;subscriptionScope:string;
  openingAt:string|null;openingAmounts:string|null;closingAt:string|null;closingAmounts:string|null;forecasts:string};
type IssueProof=Pick<ClosedIssue,'periodStart'|'periodEnd'|'issuedAt'|'payerKey'|'subscriptionScope'> & {
  checkedAt:string;evidence:string;rows:IssuedRow[];receipts:readonly [string,string,string][];absentDate:string|null;
};
const day=86_400_000;
const midnight='T00:00:00.000Z';
const date=(time:number)=>new Date(time).toISOString().slice(0,10);
const nextMidnight=(instant:string)=>date(Date.parse(instant.slice(0,10))+day)+midnight;
const closingIsReadable=(end:string,asOf:string)=>!end.endsWith(midnight) && nextMidnight(end)<=asOf;
const amountPattern=/^-?\d+(?:\.\d+)?(?![\s\S])/;
const validAmount=(value:string)=>value.length<=228 && amountPattern.test(value);
const money=(currency:string,amount:string):Money=>({currency,amount});

export async function writeCloudflareNativeCycleIssue(db:D1Database,job:{connectionId:string;generation:number},
  proof:IssueProof,grant?:CycleGrant) {
  if (!proof.rows.length || proof.rows.length>16 || proof.receipts.length<3 || proof.receipts.length>35) return;
  const receiptProof=JSON.stringify(proof.receipts);
  // D1 binding and per-request work remain bounded even when a receipt contains many product partitions.
  if (new TextEncoder().encode(receiptProof).byteLength>512_000) return;
  const forecasts=JSON.stringify(proof.rows);
  const [firstDay]=proof.receipts[0]!;
  const [lastDay]=proof.receipts.at(-1)!;
  const insert=db.prepare(`INSERT INTO cloudflare_native_cycle_issues
    (connection_id,generation,period_end,period_start,issued_at,payer_key,subscription_scope,forecasts,opening_at,opening_amounts)
    SELECT c.id,c.generation,?3,?4,?5,n.payer_key,?7,?8,
      CASE WHEN json_type(n.evidence,'$.opening.amounts')='array' THEN n.checked_at END,(n.evidence -> '$.opening.amounts')
    FROM connections c JOIN credentials k ON k.connection_id=c.id
    JOIN cloudflare_native_cycle n ON n.connection_id=c.id AND n.generation=c.generation
    WHERE c.id=?1 AND c.generation=?2 AND c.provider_id='cloudflare' AND c.status<>'paused'
      AND n.payer_key=?6 AND n.checked_at=?9 AND n.evidence=?10
      ${grant ? 'AND k.encrypted=?15' : ''}
      AND NOT EXISTS (SELECT 1 FROM json_each(?11) stamp
        LEFT JOIN cloudflare_daily_billing_receipts r ON r.connection_id=c.id AND r.charge_date=(stamp.value ->> 0)
          AND r.observed_at=(stamp.value ->> 1) AND r.billing_account_key=?6 AND r.subscription_scope=?7
        WHERE r.charges IS NOT (stamp.value ->> 2) OR EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts peer
          WHERE ${samePayerPeer} AND (peer.subscription_scope IS NOT ?7 OR EXISTS (SELECT 1 FROM json_each(?8) issued
            WHERE ${conflictingPartition('charges',"(issued.value ->> 'currency')")}))))
      AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts other
        WHERE other.connection_id=c.id AND other.charge_date BETWEEN ?12 AND ?13
          AND other.billing_account_key IS NOT NULL AND other.billing_account_key<>?6)
      AND NOT EXISTS (SELECT 1 FROM cloudflare_daily_billing_receipts early
        WHERE early.connection_id=c.id AND early.charge_date=?14 AND early.observed_at<=?5)
    ON CONFLICT(connection_id,generation,period_end) DO NOTHING`)
    .bind(job.connectionId,job.generation,proof.periodEnd,proof.periodStart,proof.issuedAt,proof.payerKey,
      proof.subscriptionScope,forecasts,proof.checkedAt,proof.evidence,receiptProof,firstDay,lastDay,proof.absentDate,
      ...(grant ? [grant.encrypted] : []));
  const prune=db.prepare(`DELETE FROM cloudflare_native_cycle_issues AS issue
    WHERE issue.connection_id=?1 AND EXISTS (SELECT 1 FROM connections c WHERE c.id=?1 AND c.generation=?2
      AND c.provider_id='cloudflare' AND c.status<>'paused')
      AND (issue.generation<>?2 OR issue.period_end < (SELECT oldest.period_end FROM cloudflare_native_cycle_issues oldest
        WHERE oldest.connection_id=?1 AND oldest.generation=?2 ORDER BY oldest.period_end DESC LIMIT 1 OFFSET 1))`)
    .bind(job.connectionId,job.generation);
  await db.batch([insert,prune]);
}

async function latestClosedIssue(db:D1Database,id:string,asOf:string,generation:number,grant?:CycleGrant) {
  return db.prepare(`SELECT issue.period_start AS periodStart,issue.period_end AS periodEnd,issue.issued_at AS issuedAt,
    issue.payer_key AS payerKey,issue.subscription_scope AS subscriptionScope,issue.forecasts,
    issue.opening_at AS openingAt,issue.opening_amounts AS openingAmounts,issue.closing_at AS closingAt,
    issue.closing_amounts AS closingAmounts
    FROM connections c JOIN credentials k ON k.connection_id=c.id
    JOIN cloudflare_native_cycle_issues issue ON issue.connection_id=c.id AND issue.generation=c.generation
    WHERE c.id=? AND c.generation=? AND c.provider_id='cloudflare' AND c.status<>'paused' AND issue.period_end<=?
      ${grant ? 'AND k.encrypted=?' : ''}
    ORDER BY issue.period_end DESC LIMIT 1`)
    .bind(id,generation,asOf,...(grant ? [grant.encrypted] : [])).first<ClosedIssue>();
}

type ClosingReview=Pick<ClosedIssue,'periodStart'|'periodEnd'|'issuedAt'|'payerKey'|'subscriptionScope'>;

export async function saveCloudflareOpeningRevision(db:D1Database,id:string,grant:CycleGrant,
  term:Omit<ClosingReview,'issuedAt'>,checkedAt:string,evidence:string) {
  // Reuse a winning authorized term check. A same-instant conflict can withdraw a previously accepted opening.
  await db.prepare(`UPDATE cloudflare_native_cycle_issues AS issue SET opening_at=?7,
    opening_amounts=CASE WHEN n.evidence=?8 THEN (n.evidence -> '$.opening.amounts') ELSE '[]' END
    FROM cloudflare_native_cycle n JOIN connections c ON c.id=n.connection_id AND c.generation=n.generation
    JOIN credentials k ON k.connection_id=c.id
    WHERE issue.connection_id=?1 AND issue.generation=?2 AND issue.period_end=?3 AND issue.period_start=?4
      AND issue.payer_key=?5 AND issue.subscription_scope=?6 AND coalesce(issue.opening_at,issue.issued_at)<=?7
      AND c.id=?1 AND c.generation=?2 AND c.provider_id='cloudflare' AND c.status<>'paused' AND k.encrypted=?9
      AND n.payer_key=?5 AND n.checked_at=?7
      AND ((n.evidence=?8 AND json_type(n.evidence,'$.opening.amounts')='array') OR
        (json_extract(n.evidence,'$.state')='unconfirmed_period' AND coalesce(issue.opening_at,issue.issued_at)=?7))`)
    .bind(id,grant.generation,term.periodEnd,term.periodStart,term.payerKey,term.subscriptionScope,checkedAt,evidence,grant.encrypted).run();
}

export async function loadCloudflareClosingReview(db:D1Database,id:string,now:Date,grant:CycleGrant):Promise<ClosingReview|null> {
  const asOf=now.toISOString();
  const issue=await latestClosedIssue(db,id,asOf,grant.generation,grant);
  if (!issue || !closingIsReadable(issue.periodEnd,asOf)) return null;
  const {periodStart,periodEnd,issuedAt,payerKey,subscriptionScope}=issue;
  return {periodStart,periodEnd,issuedAt,payerKey,subscriptionScope};
}

export async function saveCloudflareClosingReview(db:D1Database,id:string,grant:CycleGrant,term:ClosingReview,
  amounts:readonly Money[],checkedAt:string) {
  if (!closingIsReadable(term.periodEnd,checkedAt)) return false;
  const unique=[...Map.groupBy(amounts,amount=>amount.currency)].sort(([a],[b])=>a.localeCompare(b))
    .flatMap(([currency,entries])=>entries.length===1 && validAmount(entries[0]!.amount) && /^[A-Z]{3}$/.test(currency)
      ? [money(currency,entries[0]!.amount)] : []);
  const serialized=JSON.stringify(unique.length<=32 ? unique : []);
  const result=await db.prepare(`UPDATE cloudflare_native_cycle_issues AS issue SET closing_at=?8,
    closing_amounts=CASE WHEN issue.closing_at=?8 AND issue.closing_amounts IS NOT ?9 THEN '[]' ELSE ?9 END
    WHERE issue.connection_id=?1 AND issue.generation=?2 AND issue.period_end=?3 AND issue.period_start=?4
      AND issue.issued_at=?5 AND issue.payer_key=?6 AND issue.subscription_scope=?7
      AND (issue.closing_at IS NULL OR issue.closing_at<?8 OR (issue.closing_at=?8 AND issue.closing_amounts IS NOT ?9))
      AND EXISTS (SELECT 1 FROM connections c JOIN credentials k ON k.connection_id=c.id WHERE c.id=?1
        AND c.generation=?2 AND c.provider_id='cloudflare' AND c.status<>'paused' AND k.encrypted=?10)`)
    .bind(id,grant.generation,term.periodEnd,term.periodStart,term.issuedAt,term.payerKey,term.subscriptionScope,
      checkedAt,serialized,grant.encrypted).run();
  return result.meta.changes>0;
}

export async function loadCloudflareNativeCycleBacktest(db:D1Database,id:string,now:Date,generation:number,
  grant?:CycleGrant):Promise<CloudflareNativeCycleBacktest|null> {
  const asOf=now.toISOString();
  const issue=await latestClosedIssue(db,id,asOf,generation,grant);
  if (!issue) return null;
  const {periodStart,periodEnd,issuedAt}=issue;
  const start=periodStart.endsWith(midnight) ? periodStart.slice(0,10) : nextMidnight(periodStart).slice(0,10);
  const end=periodEnd.slice(0,10);
  const expectedDays=(Date.parse(end)-Date.parse(start))/day;
  const midnightEnd=periodEnd.endsWith(midnight);
  const closing=new Map((issue.closingAt && issue.closingAt<=asOf && issue.closingAmounts ? JSON.parse(issue.closingAmounts) as Money[] : [])
    .map(item=>[item.currency,item.amount]));
  const evidence=midnightEnd || closing.size ? await loadCloudflareCostEvidence(db,{start,end,observedThrough:asOf,connectionId:id,
    rejectConflictingPeers:true,requireAdjustmentProvenance:true,expectedBillingAnchor:periodStart,requireSubscriptionScope:true}) : null;
  const readings=Map.groupBy(evidence?.state==='ready' && evidence.billingAccountKey===issue.payerKey ? evidence.rows : [],row=>row.currency);
  const openingRevision=issue.openingAt && issue.openingAt<=asOf && issue.openingAmounts
    ? new Map((JSON.parse(issue.openingAmounts) as Money[]).map(item=>[item.currency,item.amount])) : null;
  const rows=(JSON.parse(issue.forecasts) as IssuedRow[]).map(({currency,forecast,opening})=>{
    const full=readings.get(currency) ?? [];
    const closingAmount=midnightEnd ? '0' : closing.get(currency);
    const openingAmount=openingRevision ? openingRevision.get(currency) : opening;
    if (openingAmount===undefined || !validAmount(openingAmount) || closingAmount===undefined ||
        full.length!==expectedDays || new Set(full.map(row=>row.date)).size!==expectedDays ||
        evidence?.state!=='ready' || evidence.misalignedCurrencies.includes(currency) ||
        evidence.subscriptionScopeUnavailableCurrencies.includes(currency) ||
        full.some(row=>row.billingPeriodStart!==periodStart || row.subscriptionScope!==issue.subscriptionScope ||
          row.receiptState==='unverified' || !validAmount(row.amount))) {
      return {currency,forecast,actual:null,absoluteError:null,actualAsOf:null};
    }
    const actual=full.reduce((amount,row)=>addDecimal(amount,row.amount),addDecimal(openingAmount,closingAmount));
    const error=subtractDecimal(actual,forecast.amount);
    const fragments=[openingRevision ? issue.openingAt : null,midnightEnd ? null : issue.closingAt];
    const actualAsOf=[...fragments,...full.map(row=>row.observedAt)].filter(value=>value !== null).sort().at(-1) ?? null;
    return {currency,forecast,actual:money(currency,actual),absoluteError:money(currency,error.replace(/^-/ ,'')),actualAsOf};
  });
  return {periodStart,periodEnd,issuedAt,requiresClosingReview:closingIsReadable(periodEnd,asOf),rows};
}
