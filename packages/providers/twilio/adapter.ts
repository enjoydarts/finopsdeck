import {currency,decimal,instant,object,previousUtcDay,ProviderError,type Unit} from '../../plugin-sdk/src/index.ts'
import {twilioAccountSid,twilioRoutes} from '../../plugin-sdk/src/twilio.ts'
import type {Adapter,RawMetric,ReadContext} from '../src/collectors.ts'

const bad=()=>new ProviderError('invalid_response')
const dayRead={auth:'twilio',history:'day',allowEmpty:true} as const
const budget=(maxRequests:number):Adapter['pagination']=>({maxRequests,read:http=>http.get()})
const account=(c:Readonly<Record<string,string>>)=>'account/'+twilioAccountSid(c.accountSid)
const group=(c:Readonly<Record<string,string>>)=>'billing-group/'+c.billingGroupId
const countKeys=['daily_sms','daily_mms','daily_calls','daily_call_minutes']
const scalar=(v:unknown)=>v!==null && v!==undefined && v!==''
function utcDate(value:unknown):string {
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || instant(value+'T00:00:00Z').slice(0,10)!==value)throw bad()
  return value
}
const unitMap:Readonly<Record<string,Unit>>={calls:'count',messages:'count',segments:'count',requests:'requests',minutes:'minutes',
  seconds:'seconds',hours:'hours',days:'days',bytes:'bytes',characters:'characters',gigabytes:'gigabytes',emails:'emails'}
const codes=new Set(Intl.supportedValuesOf('currency'))
function category(value:unknown) {
  if(typeof value!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(value))throw bad()
  return value
}
function nativeUnit(value:unknown) {
  if(typeof value!=='string' || value.trim()!==value || !/^[a-zA-Z0-9][a-zA-Z0-9 _./%-]{0,63}$/.test(value))throw bad()
  return value
}
function quantity(key:string,amount:unknown,label:unknown,resource:string,ctx:ReadContext):RawMetric {
  const tag=nativeUnit(label)
  const code=codes.has(tag.toUpperCase())?tag.toUpperCase():undefined
  const unit=code?'money':Object.hasOwn(unitMap,tag)?unitMap[tag]!:'units'
  const value=decimal(amount)
  if(!code && value.startsWith('-'))throw bad()
  return [key,value,{...previousUtcDay(ctx.asOf),resourceId:resource+'/'+encodeURIComponent(tag),coverage:'resource',unit,...(code?{currency:code}:{})}]
}
function legacyRow(item:unknown,ctx:ReadContext) {
  const row=object(item)
  const period=previousUtcDay(ctx.asOf)
  const date=period.periodStart.slice(0,10)
  if('account/'+twilioAccountSid(row.account_sid)!==ctx.resourceId || row.start_date!==date || row.end_date!==date)throw bad()
  const providerUpdatedAt=row.as_of==null?undefined:instant(row.as_of)
  if(providerUpdatedAt && Date.parse(providerUpdatedAt)>Date.parse(ctx.collectedAt??ctx.asOf))throw bad()
  return {row,category:category(row.category),period,providerUpdatedAt}
}
function reportedPrice(row:Record<string,unknown>) {
  const value=decimal(row.price),code=currency(row.price_unit)
  if(row.category==='totalprice' && ((scalar(row.usage) && decimal(row.usage)!==value) ||
    (scalar(row.usage_unit) && currency(row.usage_unit)!==code)))throw bad()
  return {value,currency:code}
}

export const twilioBalance:Adapter={
  auth:'twilio',path:twilioRoutes.balance,source:'twilio-balance',refreshMetrics:['account_balance'],
  decode(row){return [['account_balance',decimal(row.balance),{currency:currency(row.currency),resourceId:'account',coverage:'account'}]]}
}
export const twilioAccountUsage:Adapter={
  ...dayRead,path:twilioRoutes.account,source:'twilio-account-usage',resourceId:account,pagination:budget(2),
  refreshMetrics:['daily_account_usage_cost'],optionalPermission:true,
  decode(body,ctx){
    if(!Array.isArray(body.records) || body.records.length>1 || typeof body.owner!=='string' || !/^AC[0-9a-fA-F]{32}$/.test(body.owner))throw bad()
    if(!body.records.length)return []
    const {row,category,period,providerUpdatedAt}=legacyRow(body.records[0],ctx)
    if(category!=='totalprice' || !providerUpdatedAt || providerUpdatedAt<period.periodEnd)throw bad()
    if(!scalar(row.price))return []
    const price=reportedPrice(row)
    return [['daily_account_usage_cost',price.value,{...period,providerUpdatedAt,currency:price.currency,completeness:'complete',
      resourceId:ctx.resourceId,coverage:ctx.resourceId==='account/'+body.owner?'account':'resource',
      costEvidence:{billingAccountId:body.owner}}]]
  }
}
export const twilioInclusiveUsage:Adapter={
  ...dayRead,path:twilioRoutes.inclusive,source:'twilio-inclusive-usage',resourceId:account,pagination:budget(3),
  refreshMetrics:['daily_reported_usage_cost','daily_category_price','daily_category_count','daily_category_usage',...countKeys],optionalPermission:true,
  decode(body,ctx) {
    if(!Array.isArray(body.records))throw bad()
    const metrics:RawMetric[]=[],seen=new Set<string>()
    for(const item of body.records){
      const {row,category,period,providerUpdatedAt}=legacyRow(item,ctx)
      const completeness=providerUpdatedAt && providerUpdatedAt>=period.periodEnd?'complete':'unknown'
      if(seen.has(category))throw bad()
      seen.add(category)
      const id=ctx.resourceId+'/inclusive/'+category
      if(scalar(row.price)){
        const price=reportedPrice(row)
        metrics.push([category==='totalprice'?'daily_reported_usage_cost':'daily_category_price',price.value,
          {...period,providerUpdatedAt,completeness,currency:price.currency,resourceId:category==='totalprice'?'account':id,
            coverage:category==='totalprice'?'account':'resource'}])
      }
      if(category==='totalprice')continue
      for(const [field,key] of [['count','daily_category_count'],['usage','daily_category_usage']] as const){
        if(!scalar(row[field]) || !scalar(row[field+'_unit']))continue
        const q=quantity(key,row[field],row[field+'_unit'],id,ctx)
        metrics.push([key,q[1],{...q[2],providerUpdatedAt,completeness}])
      }
      const isCall=category==='calls', isMessage=category==='sms'||category==='mms'
      if((isCall || isMessage) && scalar(row.count) && row.count_unit===(isCall?'calls':'messages'))
        metrics.push(['daily_'+category,decimal(row.count,true),{...period,providerUpdatedAt,completeness,resourceId:'account',coverage:'account'}])
      if(isCall && scalar(row.usage) && row.usage_unit==='minutes')
        metrics.push(['daily_call_minutes',decimal(row.usage),{...period,providerUpdatedAt,completeness,resourceId:'account',coverage:'account'}])
    }
    return metrics
  }
}
export const twilioBillingGroupUsage:Adapter={
  ...dayRead,path:twilioRoutes.group,source:'twilio-billing-group-usage',resourceId:group,pagination:budget(4),
  refreshMetrics:['daily_group_product_usage','daily_group_product_price'],
  decode(body,ctx){
    const period=previousUtcDay(ctx.asOf),day=period.periodStart.slice(0,10)
    const updated=utcDate(body.updatedOn),receipt=(ctx.collectedAt??ctx.asOf).slice(0,10)
    const snapshot=body.asOf===undefined?undefined:utcDate(body.asOf)
    if(updated<day || updated>receipt || (snapshot!==undefined && (snapshot<updated || snapshot>receipt)) || !Array.isArray(body.records))throw bad()
    const metrics:RawMetric[]=[],seen=new Set<string>()
    for(const item of body.records){
      const row=object(item),key=row.productCategory
      if(typeof key!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_$&()+,./:-]{0,159}$/.test(key) || seen.has(key) ||
        row.startOn!==day || row.endOn!==day || typeof row.productName!=='string' || !row.productName.trim())throw bad()
      seen.add(key)
      const id=ctx.resourceId+'/product/'+encodeURIComponent(key)
      const usage=object(row.usage),price=object(row.price)
      const q=quantity('daily_group_product_usage',usage.amount,usage.unit,id,ctx)
      metrics.push([q[0],q[1],{...q[2],quality:'estimated'}])
      metrics.push(['daily_group_product_price',decimal(price.amount),{...period,currency:currency(price.currency),resourceId:id,coverage:'resource',quality:'estimated'}])
    }
    return metrics
  }
}
