import {combineDecimals,currency,decimal,instant,JsonNumber,object,previousUtcDay,ProviderError,type Unit} from '../../plugin-sdk/src/index.ts'
import {elevenlabsPaths,elevenlabsUsageRequest,type ElevenlabsView} from '../../plugin-sdk/src/elevenlabs.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'
import {elevenLabsSubscriptionFields} from '../src/platform-metrics.ts'

const bad=()=>new ProviderError('invalid_response')
const currencies=['usd','eur','gbp','inr','pln']
function fiat(value:unknown) {
  const code=currency(value)
  if(!currencies.includes(code.toLowerCase()))throw bad()
  return code
}
function id(value:unknown) {
  if(typeof value!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))throw bad()
  return value
}
function checkEnvelope(payload:Record<string,unknown>) {
  for(const [key,value] of Object.entries(payload)){
    const name=key.toLowerCase().replaceAll('_','')
    if(['success','ok','complete','iscomplete','completed'].includes(name) && value!==true)throw bad()
    if(['error','errors','errormessage','detail','partial','ispartial','incomplete','truncated','istruncated','next','nextpage',
      'nextcursor','nextpagetoken','nextpageurl','continuationtoken','hasmore','hasnextpage','pagination','paging','cursor'].includes(name) &&
      value!=null && value!==false && value!=='' && !(Array.isArray(value) && value.length===0))throw bad()
  }
}
const invoiceFields=[['amount_due_cents','amount'],['subtotal_cents','subtotal'],['tax_cents','tax']] as const
const subscriptionKeys=['characters_used','character_limit','characters_remaining','maximum_credit_overage',
  'usage_based_billing_entitled','overage_unlimited','subscription_tier','subscription_status','subscription_billing_period','character_refresh_period',
  'current_overage_cost',...elevenLabsSubscriptionFields.map(([,k])=>k)]
const periodNames=['monthly_period','3_month_period','6_month_period','annual_period']
function cents(value:unknown){
  if(!(value instanceof JsonNumber))throw bad()
  const n=decimal(value)
  if(n.includes('.'))throw bad()
  return BigInt(n)
}
const paymentStatuses=['canceled','processing','requires_action','requires_capture','requires_confirmation','requires_payment_method','succeeded']
function intentStatus(value:unknown) {
  if(typeof value!=='string' || !paymentStatuses.includes(value))throw bad()
  return value
}
function discount(value:unknown) {
  const row=object(value)
  checkEnvelope(row)
  return ['discount_percent_off','discount_amount_off'].map(field=>{
    if(row[field]==null)return null
    if(!(row[field] instanceof JsonNumber))throw bad()
    return decimal(row[field])
  })
}
function invoiceSignature(row:Record<string,unknown>) {
  const {discounts,payment_intent_statusses:statuses,next_payment_attempt_unix:attempt}=row
  if(discounts!=null && !Array.isArray(discounts) || statuses!=null && !Array.isArray(statuses))throw bad()
  const discountParts=(discounts??[]).flatMap((entry:unknown)=>{
    const amounts=discount(entry)
    return amounts.some(amount=>amount!==null)?[JSON.stringify(amounts)]:[]
  }).sort()
  const statusParts=(statuses??[]).map(intentStatus).sort()
  const nextAttempt=attempt==null?null:cents(attempt)
  if(nextAttempt!==null && (nextAttempt < -1n || nextAttempt>=253402300800n))throw bad()
  return JSON.stringify([
    ...invoiceFields.map(([field])=>row[field]==null?null:cents(row[field]).toString()),
    discount(row),discountParts,nextAttempt?.toString()??null,
    row.payment_intent_status==null?null:intentStatus(row.payment_intent_status),statusParts
  ])
}
function invoice(value:unknown,code:string) {
  const row=object(value)
  checkEnvelope(row)
  if(row.currency!=null && fiat(row.currency)!==code)throw bad()
  cents(row.amount_due_cents)
  return row
}
function invoices(row:Record<string,unknown>,ctx:ReadContext){
  checkEnvelope(row)
  const hasOpen=Object.hasOwn(row,'open_invoices') || Object.hasOwn(row,'has_open_invoices')
  if(hasOpen && (typeof row.has_open_invoices!=='boolean' || !Array.isArray(row.open_invoices) ||
    row.has_open_invoices!==(row.open_invoices.length>0)))throw bad()
  const metrics:RawMetric[]=[],metricIds:string[]=[]
  const open=Array.isArray(row.open_invoices)?row.open_invoices:[]
  if(hasOpen)metricIds.push(...invoiceFields.map(([,key])=>'elevenlabs.open_invoice_'+key))
  if(Object.hasOwn(row,'next_invoice'))metricIds.push(...invoiceFields.map(([,key])=>'elevenlabs.next_invoice_'+key))
  const refresh=metricIds.length?[{resourceId:ctx.resourceId,metricIds}]:[]
  if(!open.length && row.next_invoice==null)return {metrics,refresh}
  const code=fiat(row.currency)
  if(row.next_invoice!=null){
    const next=invoice(row.next_invoice,code)
    for(const [field,suffix] of invoiceFields)if(next[field]!=null)metrics.push([
      'next_invoice_'+suffix,decimal(cents(next[field]).toString()+'e-2'),{currency:code,quality:'estimated'}])
  }
  if(!open.length)return {metrics,refresh}
  const entries=open.map(v=>invoice(v,code))
  // The published invoice schema lacks IDs. Repeated indistinguishable invoices cannot support an exact total.
  if(new Set(entries.map(invoiceSignature)).size!==entries.length)throw bad()
  for(const [field,suffix] of invoiceFields)if(entries.every(r=>r[field]!=null)){
    const total=entries.reduce((sum,r)=>sum+cents(r[field]),0n)
    metrics.push(['open_invoice_'+suffix,decimal(total.toString()+'e-2'),{currency:code}])
  }
  return {metrics,refresh}
}
function priceAmount(value:unknown) {
  if(typeof value!=='string')throw bad()
  const m=/^([+-]?)(\d*)(?:\.(\d*))?$/.exec(value)
  if(!m || value.length>128 || (!m[2] && !m[3]))throw bad()
  return decimal((m[1]==='-'?'-':'')+(m[2]||'0').replace(/^0+(?=\d)/,'')+(m[3]?'.'+m[3]:''))
}
export const elevenlabsSubscriptionAdapter:Adapter={
  path:elevenlabsPaths.subscription,auth:'xi-api-key',source:'elevenlabs-subscription',refreshMetrics:subscriptionKeys,
  embeddedReport:{source:'elevenlabs-invoices',decode:invoices},
  decode(row){
    checkEnvelope(row)
    const used=decimal(row.character_count,true),limit=decimal(row.character_limit,true)
    const remaining=combineDecimals(limit,used,'subtract')
    const details:NonNullable<RawMetric[2]>={}
    if(row.next_character_count_reset_unix!=null){
      const t=Number(decimal(row.next_character_count_reset_unix,true))*1000
      if(!Number.isSafeInteger(t) || t>=253402300800000)throw bad()
      details.resetAt=new Date(t).toISOString()
    }
    const metrics:RawMetric[]=[['characters_used',used,details],['character_limit',limit,details],
      ['characters_remaining',remaining.startsWith('-')?'0':remaining,details]]
    for(const [field,key] of elevenLabsSubscriptionFields)if(row[field]!=null)metrics.push([key,decimal(row[field],true)])
    if(row.max_credit_limit_extension!=null){
      const unlimited=row.max_credit_limit_extension==='unlimited'
      metrics.push(['overage_unlimited',unlimited?'1':'0'])
      if(!unlimited)metrics.push(['maximum_credit_overage',decimal(row.max_credit_limit_extension,true)])
    }
    if(row.can_extend_character_limit!=null){
      if(typeof row.can_extend_character_limit!=='boolean')throw bad()
      metrics.push(['usage_based_billing_entitled',row.can_extend_character_limit?'1':'0'])
    }
    for(const [field,key,allowed] of [
      ['tier','subscription_tier',null],
      ['status','subscription_status',['trialing','active','incomplete','past_due','free','free_disabled']],
      ['billing_period','subscription_billing_period',periodNames],['character_refresh_period','character_refresh_period',periodNames]
    ] as const){
      if(row[field]==null)continue
      const label=id(row[field])
      if(allowed && !(allowed as readonly string[]).includes(label))throw bad()
      metrics.push([key,'1',{resourceId:'subscription/'+field+'/'+label,coverage:'resource'}])
    }
    if(row.current_overage!=null){
      const overage=object(row.current_overage)
      checkEnvelope(overage)
      metrics.push(['current_overage_cost',priceAmount(overage.amount),{currency:fiat(overage.currency)}])
    }
    return metrics
  }
}

const tableTypes=['String','Float','DateTime','Int','Bool','JSON','Map','Array']
const tableUnits=['ms','s','min','duration','credits',...currencies,'ratio','rating']
const usageCreditColumns=['credits','total_credits','credits_used','credit_usage','total_credit_usage','usage','total_usage']
const bucketColumns=['bucket','time','time_bucket','timestamp','bucket_start']
const groupColumns=['model','request_source','fiat_charge_type','fiat_currency','user_id','hashed_xi_api_key','region',
  'reporting_workspace_id','billing_group_id','product_type','surface','actor','voice_id','resource_id','subresource_id',
  'request_queue_type','voice_multiplier']
function table(payload:Record<string,unknown>) {
  checkEnvelope(payload)
  if(Object.keys(payload).some(k=>!['columns','column_types','column_units','rows'].includes(k)))throw bad()
  const {columns,column_types:types,column_units:units,rows}=payload
  if(!Array.isArray(columns) || !columns.length || !columns.every(c=>typeof c==='string' && c.length>0) ||
    new Set(columns).size!==columns.length || !Array.isArray(types) || types.length!==columns.length || !types.every(t=>tableTypes.includes(t)) ||
    !Array.isArray(units) || units.length!==columns.length || !units.every(u=>u===null || tableUnits.includes(u)) || !Array.isArray(rows))throw bad()
  const date=types.indexOf('DateTime')
  if(date<0 || date!==types.lastIndexOf('DateTime') || units[date]!==null || !bucketColumns.includes(columns[date]))throw bad()
  const col=(name:string,expected:readonly string[])=>{
    const i=columns.indexOf(name)
    if(i<0 || !expected.includes(types[i]))throw bad()
    return i
  }
  const dimension=(name:string)=>{
    const i=col(name,['String'])
    if(units[i]!==null)throw bad()
    return i
  }
  return {rows,units,types,columns,date,col,dimension}
}
function workspaceUsage(view:ElevenlabsView,payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  const t=table(payload),period=previousUtcDay(ctx.asOf)
  if(Date.parse(period.periodEnd)>Date.parse(ctx.collectedAt??ctx.asOf))throw bad()
  const credit=view==='credits',detail=view==='product',numberTypes=['Float','Int']
  const scope=t.dimension(view==='workspace'?'reporting_workspace_id':'product_type')
  const charge=detail?t.dimension('fiat_charge_type'):-1
  const denomination=credit?-1:t.dimension('fiat_currency')
  const amount=credit?t.units.indexOf('credits'):t.col('total_cost',numberTypes)
  if(credit && (amount<0 || amount!==t.units.lastIndexOf('credits') || !numberTypes.includes(t.types[amount]) ||
    !usageCreditColumns.includes(t.columns[amount])))throw bad()
  if(t.columns.some((column,index)=>groupColumns.includes(column) && ![scope,charge,denomination].includes(index)))throw bad()
  const quantity=detail?t.col('total_charge_count',numberTypes):-1
  const seen=new Set<string>(),metrics:RawMetric[]=[]
  for(const row of t.rows){
    if(!Array.isArray(row) || row.length!==t.columns.length)throw bad()
    const at=row[t.date]
    if(typeof at!=='string' || /\.\d*[1-9]\d*(?:Z|[+-]\d\d:\d\d)$/.test(at) || instant(at)!==period.periodStart)throw bad()
    const scopeId=id(row[scope])
    const code=credit?undefined:fiat(row[denomination])
    const chargeType=detail?id(row[charge]):undefined
    const resourceId=view==='workspace'?'workspace/'+scopeId:credit?'product/'+scopeId:'product/'+scopeId+'/charge/'+chargeType+'/'+code
    const key=JSON.stringify([resourceId,code])
    if(seen.has(key))throw bad()
    seen.add(key)
    if(credit){
      if(row[amount]!=null){
        const consumed=decimal(row[amount])
        if(consumed.startsWith('-'))throw bad()
        metrics.push(['daily_workspace_product_credits',consumed,{...period,resourceId,coverage:'resource'}])
      }
      continue
    }
    if(t.units[amount]!==null && t.units[amount]!==code!.toLowerCase())throw bad()
    if(row[amount]==null)throw bad()
    const value=decimal(row[amount])
    if(!detail){
      metrics.push(['daily_workspace_base_usage_cost',value,{...period,currency:code,resourceId,coverage:'account',completeness:'unknown',
        costEvidence:{serviceName:'ElevenLabs'}}])
      continue
    }
    metrics.push(['daily_product_base_usage_cost',value,{...period,currency:code,resourceId,coverage:'resource'}])
    if(row[quantity]!=null){
      const units:Record<string,Unit>={ms:'ms',s:'seconds',min:'minutes',credits:'credits'}
      const native=t.units[quantity] as string|null
      const unit=native===null?'units':units[native]??'units'
      const quantityId=native!==null?resourceId+'/unit/'+native:resourceId
      const n=decimal(row[quantity])
      if(n.startsWith('-'))throw bad()
      metrics.push(['daily_product_billed_quantity',n,{...period,resourceId:quantityId,coverage:'resource',unit}])
    }
  }
  return metrics
}
const views=[['workspace','elevenlabs-workspace-cost',['daily_workspace_base_usage_cost']],
  ['product','elevenlabs-product-cost',['daily_product_base_usage_cost','daily_product_billed_quantity']],
  ['credits','elevenlabs-workspace-credits',['daily_workspace_product_credits']]] as const
export const elevenlabsSupplementalAdapters:readonly Adapter[]=views.map(([view,source,refreshMetrics])=>({
  path:view==='credits'?elevenlabsPaths.credits:elevenlabsPaths.cost,auth:'xi-api-key',source,history:'day',optionalPermission:true,
  allowEmpty:true,refreshMetrics,json:asOf=>elevenlabsUsageRequest(view,asOf),decode:(p,ctx)=>workspaceUsage(view,p,ctx)
}))
