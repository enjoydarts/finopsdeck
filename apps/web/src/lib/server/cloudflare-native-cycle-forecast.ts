import type { Money } from '../../../../../packages/pricing/src/index.ts';
import { addDecimal,forecastRatio,subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { accountKey } from '../../../../../packages/providers/src/cost-mapping.ts';
import type {readCloudflareCurrentBillingCycle} from '../../../../../packages/providers/cloudflare/current-billing-cycle.ts';
import { billingSubscriptionScope,loadCloudflareCostEvidence,type CloudflareCostReading } from './cloudflare-cost-evidence.ts';
import { cloudflareDailyBillingDate } from './cloudflare-daily-billing.ts';

type CycleGrant={generation:number;encrypted:string};
type ProviderCycle=Awaited<ReturnType<typeof readCloudflareCurrentBillingCycle>>;
type UnconfirmedState=Exclude<ProviderCycle['state'],'ready'>;
type CheckedCycle={
  connection:{id:string;label:string};
  checkedAt:string;
  payerKey:string;
};
type CycleTerm=CheckedCycle & {
  state:'ready';periodStart:string;periodEnd:string;subscriptionScope:string;subscriptionCount:number;
  opening:{through:string;amounts:Array<Money & {adjustment?:true}>}|null;
};
type SavedCycle=({state:UnconfirmedState}|Omit<CycleTerm,keyof CheckedCycle>);
type Reason='projected'|'insufficient_days'|'incomplete_history'|'adjustments_present'|'subscription_unconfirmed';
type CycleRow={
  currency:string;observedDays:number;observed:Money|null;forecast:Money|null;
  scenarioRange:{low:Money;high:Money}|null;reason:Reason;
};
export interface CloudflareNativeCycleForecast {
  state:UnconfirmedState|'ready'|'waiting_for_history';
  connection:CheckedCycle['connection'];
  checkedAt:string;
  periodStart?:string;
  periodEnd?:string;
  expectedThrough?:string;
  subscriptionCount?:number;
  rows:CycleRow[];
}

type CycleHistory={
  billingAccountKey:string|null;
  currencies:readonly string[];
  rows:readonly Pick<CloudflareCostReading,'date'|'currency'|'amount'|'billingPeriodStart'|'receiptState'|'subscriptionScope'>[];
  subscriptionScopeUnavailableCurrencies:readonly string[];
  misalignedCurrencies:readonly string[];
};
const emptyHistory:CycleHistory={billingAccountKey:null,currencies:[],rows:[],subscriptionScopeUnavailableCurrencies:[],misalignedCurrencies:[]};
const day=86_400_000;
const dayStart=(iso:string)=>iso.slice(0,10)+'T00:00:00.000Z';
const fromTime=(value:number)=>new Date(value).toISOString();
const firstFullDay=(periodStart:string)=>periodStart===dayStart(periodStart)
  ? periodStart : fromTime(Date.parse(dayStart(periodStart))+day);
const supportedAmount=/^-?\d+(?:\.\d+)?(?![\s\S])/;
const add=(amounts:readonly string[])=>amounts.reduce(addDecimal,'0');
const money=(currency:string,amount:string):Money=>({currency,amount});

export function projectCloudflareNativeCycle(term:CycleTerm,observedThrough:string,history:CycleHistory):CloudflareNativeCycleForecast {
  const {connection,checkedAt,periodStart,periodEnd,subscriptionCount,subscriptionScope,opening}=term;
  const fullStart=firstFullDay(periodStart);
  const elapsed=Math.max(0,(Date.parse(observedThrough)-Date.parse(fullStart))/day);
  const expectedDates=new Set(Array.from({length:elapsed},(_,index)=>fromTime(Date.parse(fullStart)+index*day).slice(0,10)));
  const openingAmounts=new Map((opening?.through===fullStart && observedThrough>=fullStart ? opening.amounts : [])
    .map(charge=>[charge.currency,charge]));
  const byCurrency=Map.groupBy(history.rows.filter(row=>expectedDates.has(row.date)),row=>row.currency);
  const currencies=new Set([...byCurrency.keys(),...history.currencies,...openingAmounts.keys()]);
  const unconfirmed=new Set(history.subscriptionScopeUnavailableCurrencies);
  const differentAnchor=new Set(history.misalignedCurrencies);
  const remainingMs=Date.parse(periodEnd)-Date.parse(observedThrough);
  const rows=[...currencies].sort().map((currency):CycleRow=>{
    const readings=byCurrency.get(currency) ?? [];
    const matching=readings.filter(row=>row.subscriptionScope===subscriptionScope && row.billingPeriodStart===periodStart &&
      row.receiptState!=='unverified' && row.amount.length<=228 && supportedAmount.test(row.amount));
    const variable=matching.map(row=>row.amount);
    const observedDays=new Set(matching.map(row=>row.date)).size;
    const openingCharge=openingAmounts.get(currency);
    const partial=fullStart===periodStart ? '0' : openingCharge?.amount;
    const unavailable=(reason:Reason,observed:Money|null=null):CycleRow=>
      ({currency,observedDays,observed,forecast:null,scenarioRange:null,reason});

    if (history.billingAccountKey && history.billingAccountKey!==term.payerKey || unconfirmed.has(currency) ||
        readings.some(row=>row.subscriptionScope!==subscriptionScope)) return unavailable('subscription_unconfirmed');
    if (differentAnchor.has(currency) || partial===undefined || partial.length>228 ||
        !supportedAmount.test(partial) || matching.length!==elapsed || observedDays!==elapsed) {
      return unavailable('incomplete_history');
    }
    if (observedDays===0 && !openingAmounts.has(currency)) return unavailable('insufficient_days');
    const observedTotal=addDecimal(partial,add(variable));
    const observed=money(currency,observedTotal);
    if (openingCharge?.adjustment || partial.startsWith('-') ||
        matching.some(row=>row.receiptState==='adjustment' || row.amount.startsWith('-'))) {
      return unavailable('adjustments_present',observed);
    }
    if (elapsed<3 || remainingMs<=0) return unavailable('insufficient_days',observed);
    let low=variable[0]!,high=low;
    for (const amount of variable) {
      if (subtractDecimal(amount,low).startsWith('-')) low=amount;
      if (subtractDecimal(high,amount).startsWith('-')) high=amount;
    }
    const project=(amount:string,denominator:number)=>money(currency,addDecimal(observedTotal,
      forecastRatio(amount,remainingMs,denominator)));
    return {currency,observedDays,observed,forecast:project(add(variable),elapsed*day),
      scenarioRange:{low:project(low,day),high:project(high,day)},reason:'projected'};
  });
  return {state:rows.some(row=>row.forecast) ? 'ready' : 'waiting_for_history',
    connection,checkedAt,periodStart,periodEnd,expectedThrough:observedThrough,subscriptionCount,rows};
}

export async function saveCloudflareNativeCycle(db:D1Database,connectionId:string,
  grant:CycleGrant,accountId:string,cycle:ProviderCycle,checkedAt:string) {
  let saved:SavedCycle={state:'unconfirmed_period'};
  if (cycle.state!=='ready') {
    saved={state:cycle.state};
  } else if (cycle.periodStart<=checkedAt && checkedAt<cycle.periodEnd) {
    const scope=await billingSubscriptionScope(cycle.subscriptionIds);
    if (scope) saved={state:'ready',periodStart:cycle.periodStart,periodEnd:cycle.periodEnd,
      subscriptionScope:scope,subscriptionCount:cycle.subscriptionIds.length,opening:cycle.opening};
  }
  const payerKey=await accountKey('cloudflare',accountId.toLowerCase());
  let evidence=JSON.stringify(saved);
  if (saved.state==='ready' && new TextEncoder().encode(evidence).byteLength>16384) {
    evidence=JSON.stringify({...saved,opening:null});
  }
  const write=await db.prepare(`INSERT INTO cloudflare_native_cycle(connection_id,generation,checked_at,payer_key,evidence)
    SELECT c.id,c.generation,?,?,? FROM connections c JOIN credentials k ON k.connection_id=c.id
    WHERE c.id=? AND c.provider_id='cloudflare' AND c.status<>'paused' AND c.generation=? AND k.encrypted=?
    ON CONFLICT(connection_id) DO UPDATE SET generation=excluded.generation,checked_at=excluded.checked_at,payer_key=excluded.payer_key,
    evidence=CASE WHEN excluded.generation=cloudflare_native_cycle.generation AND excluded.checked_at=cloudflare_native_cycle.checked_at
      THEN '{"state":"unconfirmed_period"}' ELSE excluded.evidence END
    WHERE excluded.generation<>cloudflare_native_cycle.generation OR excluded.checked_at>cloudflare_native_cycle.checked_at
      OR (excluded.checked_at=cloudflare_native_cycle.checked_at AND
        (excluded.evidence IS NOT cloudflare_native_cycle.evidence OR excluded.payer_key IS NOT cloudflare_native_cycle.payer_key))`)
    .bind(checkedAt,payerKey,evidence,connectionId,grant.generation,grant.encrypted).run();
  return write.meta.changes>0;
}

export async function loadCloudflareNativeCycleForecast(db:D1Database,now:Date,connectionId:string,
  grant?:CycleGrant):Promise<CloudflareNativeCycleForecast|null> {
  const row=await db.prepare(`SELECT c.id,c.label,n.checked_at AS checkedAt,n.payer_key AS payerKey,n.evidence
    FROM connections c JOIN credentials k ON k.connection_id=c.id
    JOIN cloudflare_native_cycle n ON n.connection_id=c.id AND n.generation=c.generation
    WHERE c.id=? AND c.provider_id='cloudflare' AND c.status<>'paused' AND n.checked_at<=?
      ${grant ? 'AND c.generation=? AND k.encrypted=?' : ''}`)
    .bind(connectionId,now.toISOString(),...(grant ? [grant.generation,grant.encrypted] : [])).first<{id:string;label:string;checkedAt:string;payerKey:string;evidence:string}>();
  if (!row) return null;
  const connection={id:row.id,label:row.label};
  const {checkedAt,payerKey}=row;
  const cache=JSON.parse(row.evidence) as SavedCycle;
  if (cache.state!=='ready') return {state:cache.state,connection,checkedAt,rows:[]};
  if (now.toISOString()>=cache.periodEnd) return {state:'unconfirmed_period',connection,checkedAt,rows:[]};

  const today=dayStart(now.toISOString());
  const due=cloudflareDailyBillingDate(now.getTime())===null ? fromTime(Date.parse(today)-day) : today;
  const fullStart=firstFullDay(cache.periodStart);
  const projectionTerm={...cache,connection,checkedAt,payerKey};
  if (fullStart>=today) return projectCloudflareNativeCycle(projectionTerm,
    today>=cache.periodStart ? today : cache.periodStart,emptyHistory);
  const evidence=await loadCloudflareCostEvidence(db,{
    start:fullStart.slice(0,10),end:today.slice(0,10),observedThrough:now.toISOString(),connectionId,
    rejectConflictingPeers:true,requireAdjustmentProvenance:true,expectedBillingAnchor:cache.periodStart,requireSubscriptionScope:true
  });
  const through=evidence.latestDate && evidence.latestDate>=due.slice(0,10) ? today : due;
  return projectCloudflareNativeCycle(projectionTerm,through,evidence.state==='ready' ? evidence : emptyHistory);
}
