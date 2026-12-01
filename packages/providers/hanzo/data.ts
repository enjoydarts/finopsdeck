import {combineDecimals,currency,decimal,instant,JsonNumber,object,utcCalendarMonth,ProviderError} from '../../plugin-sdk/src/index.ts'
import {hanzoInvoiceSize} from '../../plugin-sdk/src/hanzo.ts'
import type {RawMetric} from '../src/collectors.ts'

type Row=Record<string,unknown>
type Period={periodStart:string;periodEnd:string}
export const bad=()=>new ProviderError('invalid_response')
function report(value:unknown,allowed?:readonly string[]):Row{
  const row=object(value)
  for(const [key,v] of Object.entries(row)){
    const normalized=key.replace(/[_-]/g,'').toLowerCase()
    if(allowed?!allowed.includes(key):/error|partial|truncat|incomplete|hasmore|next|cursor|continuation|pagination/.test(normalized)||
      (/^(?:is)?(?:success|ok|complete)$/.test(normalized)&&v!==true))throw bad()
  }
  return row
}
function list(v:unknown):unknown[]{if(!Array.isArray(v))throw bad();return v}
function integer(v:unknown,nonnegative=true):string{
  if(!(v instanceof JsonNumber)||!(/^-?(?:0|[1-9]\d*)$/.test(v.source)))throw bad()
  const n=BigInt(v.source)
  if(n< (nonnegative?0n:-(1n<<63n))||n>(1n<<63n)-1n)throw bad()
  return n.toString()
}
function id(v:unknown):string{
  if(typeof v!=='string'||!v.trim()||v!==v.trim()||v.length>512||/[\x00-\x1f\x7f]/.test(v))throw bad()
  return v
}
function org(v:unknown):string{
  const value=id(v)
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/.test(value))throw bad()
  return value
}
async function opaque(prefix:string,value:unknown):Promise<string>{
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id(value)))
  return prefix+'/'+Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('')
}
const noDecimals=new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '))
const threeDecimals=new Set('BHD IQD JOD KWD LYD OMR TND'.split(' '))
function minor(v:unknown,cur:string):string{
  const value=integer(v,false)
  return decimal(value+'e-'+(noDecimals.has(cur)?0:threeDecimals.has(cur)?3:2))
}
const usd={currency:'USD'}
export const walletFields=[
 ['available','available_balance'],['balance','ledger_balance'],['cash','cash_balance'],['credit','promotional_credit'],
 ['line','credit_line_remaining'],['due','amount_due'],['holds','wallet_holds'],['prepaid','prepaid_funds'],['creditLimit','credit_line_limit']
] as const
export function wallet(payload:unknown):RawMetric[]{
  const row=report(payload,['account',...walletFields.map(([field])=>field)])
  if(row.account!==undefined)id(row.account)
  if(row.available===undefined)throw bad()
  return walletFields.flatMap(([field,key]):RawMetric[]=>row[field]===undefined?[]:[[key,minor(row[field],'USD'),usd]])
}
const meteredProducts=new Set('inference agents sql kv vector docdb provisioning security functions s3 automations todo compute'.split(' '))
export const chargeKeys=['daily_reported_spend','daily_product_spend','daily_product_debits']
export function charged(payload:unknown,period:Period,receivedAt:string):RawMetric[]{
  const row=report(payload,['user','count','usage']),owner=org(row.user),rows=list(row.usage)
  if(integer(row.count)!==String(rows.length)||rows.length>2000)throw bad()
  // The upstream book-presence check also returns false on a storage lookup error.
  // A nonempty charged ledger proves the book answered, an empty envelope cannot.
  if(!rows.length)throw new ProviderError('upstream_error')
  const ids=new Set<string>(),products=new Map<string,{amount:string;rows:number}>()
  let last=receivedAt, total='0'
  for(const value of rows){
    const r=report(value,['transactionId','amount','decimal','metadata','createdAt','name'])
    const key=id(r.transactionId)
    if(ids.has(key)||typeof r.createdAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.createdAt))throw bad()
    ids.add(key)
    const at=instant(r.createdAt)
    if(at>last)throw bad()
    last=at
    const rounded=integer(r.amount)
    if(at<period.periodStart||at>=period.periodEnd)continue
    if(typeof r.decimal!=='string'||!/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(r.decimal)||decimal(r.decimal)==='0')throw bad()
    const exact=decimal(r.decimal),[floor,fraction]=decimal(exact+'e2').split('.')
    if(rounded!==floor&&!(fraction&&fraction[0]!>='5'&&BigInt(rounded)===BigInt(floor!)+1n))throw bad()
    total=combineDecimals(total,exact,'add')
    const product=r.metadata!==undefined?object(r.metadata).product:undefined
    if(typeof product==='string'&&meteredProducts.has(product)){
      const sums=products.get(product)??{amount:'0',rows:0}
      sums.amount=combineDecimals(sums.amount,exact,'add')
      sums.rows++
      products.set(product,sums)
    }
  }
  if(rows.length===2000&&last>=period.periodStart)throw bad()
  const resourceId='organization/'+owner
  const out:RawMetric[]=[['daily_reported_spend',decimal(total),{...period,...usd,resourceId,coverage:'account',costEvidence:{billingAccountId:owner}}]]
  for(const [product,sums] of products){
    const part={...period,resourceId:resourceId+'/product/'+product,coverage:'resource' as const}
    out.push(['daily_product_spend',decimal(sums.amount),{...part,...usd}],['daily_product_debits',String(sums.rows),part])
  }
  return out
}
export const llmFields=[
 ['requests','daily_llm_requests'],['tokens','daily_llm_tokens'],['promptTokens','daily_llm_prompt_tokens'],
 ['completionTokens','daily_llm_completion_tokens'],['cacheReadTokens','daily_llm_cache_read_tokens'],['cacheWriteTokens','daily_llm_cache_write_tokens'],
 ['models','daily_llm_models'],['costCents','daily_llm_reported_cost'],['cacheSavedCents','daily_llm_cache_savings']
] as const
export function llm(payload:unknown,period:Period):RawMetric[]{
  const row=report(payload,['range','start','end','interval','scope','sources','llm','spend','accounts','kai'])
  const scope=report(row.scope,['org','user']), sources=report(row.sources,['commerce','warehouse'])
  if(row.range!=='custom'||typeof row.start!=='string'||typeof row.end!=='string'||[row.start,row.end].some(v=>/\.\d*[1-9]/.test(v))||
    instant(row.start)!==period.periodStart||instant(row.end)!==period.periodEnd||typeof sources.warehouse!=='boolean')throw bad()
  const owner=org(scope.org)
  const r=report(row.llm,['available','source','cachedShare',...llmFields.map(([f])=>f)])
  if(sources.warehouse===false&&r.available===false)throw new ProviderError('upstream_error')
  if(sources.warehouse!==true||r.available!==true||r.source!=='hanzo.cloud_usage')throw bad()
  return llmFields.map(([f,k])=>[k,f.endsWith('Cents')?minor(r[f],'USD'):integer(r[f]),{...period,
    resourceId:'organization/'+owner,...(f.endsWith('Cents')?usd:{})}])
}
export const routingFields=[
 ['accounts','routed_accounts'],['requests','routed_requests'],['promptTokens','routed_prompt_tokens'],
 ['completionTokens','routed_completion_tokens'],['totalTokens','routed_tokens'],['costCents','routed_recorded_cost']
] as const
export function routed(payload:unknown):RawMetric[]{
  const r=report(payload,['scope','source','accounts','total']),rows=list(r.accounts)
  if(r.scope!=='user'||r.source!=='routed')throw bad()
  const totals=report(r.total,routingFields.map(([f])=>f)), sums=new Map<string,bigint>(), seen=new Set<string>()
  for(const row of rows){
    const entry=report(row)
    const key=JSON.stringify([id(entry.provider),entry.account===undefined?'':id(entry.account)])
    if(seen.has(key)||!['subscription','apikey'].includes(String(entry.kind))||!['plan','commerce'].includes(String(entry.billing)))throw bad()
    seen.add(key)
    for(const [f] of routingFields.slice(1))sums.set(f,(sums.get(f)??0n)+BigInt(integer(entry[f])))
  }
  return routingFields.map(([f,k])=>{
    const n=integer(totals[f])
    if(BigInt(n)!==(f==='accounts'?BigInt(rows.length):sums.get(f)??0n))throw bad()
    return [k,f==='costCents'?minor(totals[f],'USD'):n,{resourceId:'caller/routed',coverage:'resource',...(f==='costCents'?usd:{})}]
  })
}
export function credit(payload:unknown):RawMetric[]{
  const row=report(payload,['userId','balances']),seen=new Set<string>()
  id(row.userId)
  return list(row.balances).map(v=>{
    const r=report(v,['currency','available']),cur=currency(r.currency)
    if(seen.has(cur))throw bad()
    seen.add(cur)
    return ['spendable_credit_balance',minor(r.available,cur),{currency:cur}]
  })
}
export const grantKeys=['grant_amount','grant_remaining','grant_active','grant_voided']
export async function grants(payload:unknown):Promise<RawMetric[]>{
  const row=report(payload,['count','grants']),rows=list(row.grants),seen=new Set<string>()
  if(integer(row.count)!==String(rows.length))throw bad()
  let owner:string|undefined
  const out:RawMetric[]=[]
  for(const value of rows){
    const r=report(value),key=id(r.id),cur=currency(r.currency),subject=id(r.userId)
    if(seen.has(key)||owner!==undefined&&owner!==subject||typeof r.active!=='boolean'||typeof r.voided!=='boolean'||r.active&&r.voided)throw bad()
    seen.add(key);owner=subject
    const details={resourceId:await opaque('grant',key)}
    const effective=instant(r.effectiveAt),expiry=r.expiresAt===undefined?undefined:instant(r.expiresAt)
    if(expiry!==undefined&&expiry<effective)throw bad()
    out.push(['grant_amount',minor(r.amountCents,cur),{...details,currency:cur}],
      ['grant_remaining',minor(r.remainingCents,cur),{...details,currency:cur}],
      ['grant_active',r.active?'1':'0',details],['grant_voided',r.voided?'1':'0',details])
  }
  return out
}
export const invoiceFields=[['subtotal','invoice_subtotal'],['tax','invoice_tax'],['discount','invoice_discount'],
  ['creditApplied','invoice_credit_applied'],['amountDue','invoice_amount_due'],['amountPaid','invoice_amount_paid']] as const
export const invoiceStates=['draft','open','paid','void','uncollectible'] as const
export function invoicePage(value:unknown,page:number){
  const row=report(value,['count','invoices','cursor']),rows=list(row.invoices)
  const cursor=rows.length===hanzoInvoiceSize?btoa(String(page*hanzoInvoiceSize)).replace(/=+$/,''):undefined
  if(rows.length>hanzoInvoiceSize||integer(row.count)!==String(rows.length)||row.cursor!==cursor)throw bad()
  return {rows,cursor}
}
export async function invoices(values:unknown[],asOf:string):Promise<RawMetric[]>{
  const seen=new Set<string>(),out:RawMetric[]=[]
  let owner:string|undefined,last=asOf
  for(const value of values){
    const r=report(value),key=id(r.id),cur=currency(r.currency),subject=id(r.userId)
    const created=instant(r.createdAt),updated=instant(r.updatedAt)
    if(seen.has(key)||owner!==undefined&&owner!==subject||created>last||created>updated||updated>asOf||
      !invoiceStates.some(s=>s===r.status))throw bad()
    last=created;seen.add(key);owner=subject
    const details={resourceId:await opaque('invoice',key),providerUpdatedAt:updated}
    // Standalone invoices can omit a service period (Go's zero time). Never invent one.
    const start=instant(r.periodStart),end=instant(r.periodEnd),empty='0001-01-01T00:00:00.000Z'
    if((start===empty)!==(end===empty)||start!==empty&&start>=end)throw bad()
    const period=start===empty?{}:{periodStart:start,periodEnd:end}
    for(const [f,k] of invoiceFields)out.push([k,minor(r[f],cur),{...details,...period,currency:cur}])
    for(const status of invoiceStates)out.push(['invoice_status_'+status,status===r.status?'1':'0',details])
  }
  return out
}

export const capKeys=['cap_threshold','cap_rate_limit','cap_enforcing','cap_warning_percent']
export async function caps(payload:unknown,asOf:string):Promise<RawMetric[]>{
  const period=utcCalendarMonth(asOf),seen=new Set<string>(),out:RawMetric[]=[]
  for(const value of list(payload)){
    const r=report(value),key=id(r.id),cur=currency(r.currency),threshold=integer(r.threshold),rate=integer(r.rateLimitRpm)
    if(seen.has(key)||r.period!==asOf.slice(0,7)||typeof r.resetsAt!=='string'||/\.\d*[1-9]/.test(r.resetsAt)||
      instant(r.resetsAt)!==period.periodEnd||typeof r.enforce!=='boolean'||threshold==='0'&&rate==='0')throw bad()
    seen.add(key)
    const details={resourceId:await opaque('cap',key),resetAt:period.periodEnd}
    if(threshold!=='0'){
      const pct=integer(r.softPct)
      if(BigInt(pct)>100n)throw bad()
      out.push(['cap_threshold',minor(r.threshold,cur),{...details,currency:cur}],['cap_warning_percent',pct,details])
    }
    if(rate!=='0')out.push(['cap_rate_limit',rate,details])
    out.push(['cap_enforcing',r.enforce?'1':'0',details])
  }
  return out
}
export const subKeys=['subscription_quantity','subscription_paid_seats','subscription_plan_active','subscription_cancel_at_end',
  'subscription_monthly_recurring_amount','subscription_seat_month_price','subscription_seat_year_price','subscription_period_paid']
export async function subscriptions(payload:unknown):Promise<RawMetric[]>{
  const body=report(payload,['count','subscriptions']),rows=list(body.subscriptions),seen=new Set<string>(),out:RawMetric[]=[]
  if(integer(body.count)!==String(rows.length))throw bad()
  for(const value of rows){
    const r=report(value),key=id(r.id)
    if(seen.has(key)||r.test!==undefined&&typeof r.test!=='boolean')throw bad()
    seen.add(key)
    if(r.test===true)continue
    if(!['trialing','active','past_due','canceled','unpaid','scheduled'].includes(String(r.status))||typeof r.cancelAtPeriodEnd!=='boolean')throw bad()
    const start=instant(r.currentPeriodStart),end=instant(r.currentPeriodEnd)
    if(start>end||start===end&&r.status!=='scheduled')throw bad()
    const period=start===end?{}:{periodStart:start,periodEnd:end}
    const plan=report(r.plan),cur=currency(plan.currency),details={resourceId:await opaque('subscription',key)}
    const active=r.status==='active'||r.status==='trialing'
    out.push(['subscription_quantity',integer(r.quantity),details],['subscription_plan_active',active?'1':'0',details],
      ['subscription_cancel_at_end',r.cancelAtPeriodEnd?'1':'0',details],
      ['subscription_monthly_recurring_amount',minor(r.mrrCents,cur),{...details,currency:cur}])
    if(plan.interval==='month'||plan.interval==='year')out.push([plan.interval==='month'?'subscription_seat_month_price':'subscription_seat_year_price',
      minor(plan.price,cur),{...details,currency:cur}])
    if(r.seats!==undefined)out.push(['subscription_paid_seats',integer(r.seats),{...details,...period}])
    if(r.chargedCents!==undefined)out.push(['subscription_period_paid',minor(r.chargedCents,cur),{...details,...period,currency:cur}])
  }
  return out
}
