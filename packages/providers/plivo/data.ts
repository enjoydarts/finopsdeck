import {combineDecimals,currency,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import {plivoWindow,type PlivoRead} from '../../plugin-sdk/src/plivo.ts'
import type {RawMetric} from '../src/collectors.ts'

export const bad=()=>new ProviderError('invalid_response')
type Row=Record<string,unknown>
function fields(value:unknown,allowed:readonly string[]):Row{
  const row=object(value)
  if(Object.keys(row).some(k=>!allowed.includes(k)))throw bad()
  return row
}
const inexact=/\.\d*[1-9]\d*/
function boundary(value:unknown):string{
  if(typeof value!=='string'||inexact.test(value))throw bad()
  return instant(value)
}
function number(value:unknown,count=false):string{
  if(!(value instanceof JsonNumber))throw bad()
  return decimal(value,count)
}
const nonnegative=(v:unknown)=>{
  const n=number(v)
  if(n.startsWith('-'))throw bad()
  return n
}
export const profileKeys=['account_balance','automatic_recharge_enabled','trial_account','prepaid_billing']
export const trafficKeys=['daily_product_spend','daily_product_surcharge','daily_message_segments','daily_calls','daily_transcriptions','daily_duration_seconds']
export const otherKeys=['reported_other_charge_amount','reported_other_charge_units']
export function profile(value:unknown,id:string):RawMetric[]{
  const row=object(value)
  for(const [field,v] of Object.entries(row)){
    const key=field.replace(/[_-]/g,'').toLowerCase()
    if(/error|partial|truncat|next|incomplete|cursor|pagination|hasmore|continuation/.test(key)||
      /^(?:is)?(?:success|ok|complete)$/.test(key)&&v!==true)throw bad()
  }
  if(row.auth_id!==id||typeof row.cash_credits!=='string'||row.currency!==undefined&&row.currency!=='USD'||
    row.resource_uri!==undefined&&row.resource_uri!=='/v1/Account/'+id+'/')throw bad()
  const output:RawMetric[]=[['account_balance',decimal(row.cash_credits),{currency:'USD'}]]
  if(row.auto_recharge!==undefined){
    if(typeof row.auto_recharge!=='boolean')throw bad()
    output.push(['automatic_recharge_enabled',row.auto_recharge?'1':'0'])
  }
  for(const [field,yes,no,key] of [['account_type','developer','standard','trial_account'],['billing_mode','prepaid','postpaid','prepaid_billing']] as const){
    if(row[field]===undefined)continue
    if(row[field]!==yes&&row[field]!==no)throw bad()
    output.push([key,row[field]===yes?'1':'0'])
  }
  return output
}
type SummaryRead=Exclude<PlivoRead,'account'>
export function summary(value:unknown,id:string,read:SummaryRead,asOf:string,first:boolean){
  const body=fields(value,['api_id','meta','usage','other_charges'])
  const meta=fields(body.meta,['auth_id','granularity','from_date','to_date','currency','page_size','next_page_token','total_spend','subaccount_spend'])
  const period=plivoWindow(read,asOf)
  const pageSize=read==='day'?100:1
  if(meta.auth_id!==id||meta.granularity!==(read==='day'?'day':'month')||number(meta.page_size,true)!==String(pageSize)||
    boundary(meta.from_date)!==period.periodStart||boundary(meta.to_date)!==period.periodEnd||
    typeof meta.currency!=='string'||!/^([A-Z]{3})$/.test(meta.currency)||!Array.isArray(body.usage)||body.usage.length>pageSize||
    (!first&&(meta.total_spend!==undefined||meta.subaccount_spend!==undefined||body.other_charges!==undefined)))throw bad()
  return {body,meta,period,currency:currency(meta.currency),usage:body.usage,ref:meta.next_page_token}
}
export type Summary=ReturnType<typeof summary>
export const spend=(s:Summary):string=>number(s.meta.total_spend)
const child=(v:unknown)=>typeof v==='string'&&/^SA[A-Za-z0-9]{1,126}$/.test(v)
export function childRows(s:Summary):RawMetric[]{
  return Object.entries(object(s.meta.subaccount_spend)).map(([id,n])=>{
    if(!child(id))throw bad()
    return ['daily_subaccount_spend',number(n),{resourceId:'subaccount/'+id,coverage:'resource',...s.period,currency:s.currency}]
  })
}
export function otherRows(s:Summary):RawMetric[]{
  if(!Array.isArray(s.body.other_charges))throw bad()
  const totals=new Map<string,{amount:string;units?:string;periodStart:string;periodEnd:string;resourceId:string}>()
  const seen=new Set<string>()
  for(const v of s.body.other_charges){
    const row=fields(v,['from_date','to_date','description','total_units','total_amount'])
    const start=boundary(row.from_date),end=boundary(row.to_date)
    if(start>=end||start>=s.period.periodEnd||end<=s.period.periodStart||typeof row.description!=='string'||!row.description.trim())throw bad()
    const identity=JSON.stringify([row.description,start,end])
    if(seen.has(identity))throw bad()
    seen.add(identity)
    // Arbitrary provider descriptions may contain customer data. Only publish documented categories.
    const name=row.description==='Number Charges'?'number-charges':row.description==='CNAM Lookup'?'cnam-lookup':
      row.description==='Other Charges'?'other-charges':'unclassified'
    const resourceId='charge/'+name+'/'+start+'/'+end
    const group=totals.get(resourceId)??{amount:'0',units:undefined,periodStart:start,periodEnd:end,resourceId}
    group.amount=combineDecimals(group.amount,nonnegative(row.total_amount),'add')
    const n=number(row.total_units,true)
    // Unrecognized charge families can use different native units.
    if(name!=='unclassified')group.units=n
    totals.set(resourceId,group)
  }
  const out:RawMetric[]=[]
  for(const {amount,units,...window} of totals.values()){
    const details={...window,coverage:'resource' as const}
    out.push(['reported_other_charge_amount',amount,{...details,currency:s.currency}])
    if(units!==undefined)out.push(['reported_other_charge_units',units,details])
  }
  return out
}
const sku=['message','voice','zentrunk','transcription'] as const
const rowFields=['from_date','to_date','product','type','subaccount_auth','country','direction','total_units','duration_seconds','total_amount','surcharge','error_code','hangup_cause','error_reason']
function code(v:unknown){
  if(v===undefined||v==='')return ''
  if(v instanceof JsonNumber)return number(v,true)
  if(typeof v!=='string'||!/^[-_. A-Za-z0-9]{1,80}$/.test(v))throw bad()
  return v
}
export function trafficRows(pages:Summary[]):RawMetric[]{
  const seen=new Set<string>(),products=new Map<string,Map<string,string>>()
  const incompleteDuration=new Set<string>()
  const first=pages[0]!
  for(const s of pages){
    if(s.currency!==first.currency)throw bad()
    for(const value of s.usage){
      const row=fields(value,rowFields)
      const product=row.product
      if(typeof product!=='string'||!sku.some(p=>p===product)||typeof row.type!=='string'||!row.type||
        boundary(row.from_date)!==s.period.periodStart||boundary(row.to_date)!==s.period.periodEnd||
        row.subaccount_auth!==undefined&&!child(row.subaccount_auth)||
        row.country!==undefined&&(typeof row.country!=='string'||!/^[A-Z]{2}$/.test(row.country))||
        row.direction!==undefined&&!['inbound','outbound'].includes(String(row.direction))||
        product==='message'&&row.duration_seconds!==undefined)throw bad()
      const identity=JSON.stringify([product,row.type,row.subaccount_auth,row.country,row.direction,code(row.error_code),code(row.hangup_cause)])
      if(seen.has(identity))throw bad()
      seen.add(identity)
      const totals=products.get(product)??new Map<string,string>()
      products.set(product,totals)
      const add=(key:string,n:string)=>totals.set(key,combineDecimals(totals.get(key)??'0',n,'add'))
      add('daily_product_spend',number(row.total_amount))
      add(product==='message'?'daily_message_segments':product==='transcription'?'daily_transcriptions':'daily_calls',number(row.total_units,true))
      if(row.duration_seconds!==undefined)add('daily_duration_seconds',nonnegative(row.duration_seconds))
      else if(product!=='message')incompleteDuration.add(product)
      if(row.surcharge!==undefined)add('daily_product_surcharge',number(row.surcharge))
    }
  }
  const out:RawMetric[]=[]
  for(const [product,totals] of products)for(const [key,n] of totals){
    if(key==='daily_duration_seconds'&&incompleteDuration.has(product))continue
    const money=key==='daily_product_spend'||key==='daily_product_surcharge'
    out.push([key,n,{...first.period,resourceId:'product/'+product,coverage:'resource',...(money?{currency:first.currency}:{})}])
  }
  return out
}
