import {createProviderHttp,currency,decimal,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionResource,type Manifest,type ProviderObservation,type Unit} from '../../plugin-sdk/src/index.ts'
import {telnyxIdentifier,telnyxListSize,telnyxPaths,telnyxUsageDimensions,telnyxUsageSize,telnyxUuid,
  type TelnyxRead} from '../../plugin-sdk/src/telnyx.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {headroom} from '../src/usage-quantities.ts'
import {telnyxSources as source} from './definition.ts'

type Credentials=Record<string,string>
type Options={date?:string;fetcher?:typeof fetch;receivedAt?:()=>string;names?:ReadonlyMap<string,string>}
type Inventory=CollectionPage&{resources:CollectionResource[];completedResourcePrefixes:string[];total?:number}
const dayMs=86_400_000
const usagePages=5
export const telnyxBatchSize=1
export const telnyxHistoryPrefixes=['product/','managed-product/'] as const
export const telnyxInventoryPrefixes=[...telnyxHistoryPrefixes,'invoice/','managed-account/'] as const
export const telnyxCollectionPrefixes=[...telnyxHistoryPrefixes,'managed-account/'] as const

function invalid():never {throw new ProviderError('invalid_response')}
function checked(input:unknown) {
  const row=object(input)
  if(row.error!=null || row.errors!=null&&(!Array.isArray(row.errors)||row.errors.length) ||
    row.partial===true||row.incomplete===true||row.truncated===true||row.has_more===true||
    row.next_cursor!=null||row.next_page!=null||row.next!=null||row.success===false) return invalid()
  return row
}
function number(value:unknown) {
  const result=Number(decimal(value,true))
  if(!Number.isSafeInteger(result)||result<0)return invalid()
  return result
}
function identifier(value:unknown,pattern=telnyxIdentifier) {
  if(typeof value!=='string'||!pattern.test(value))return invalid()
  return value
}
function dateOnly(value:unknown) {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))return invalid()
  return instant(value+'T00:00:00Z',true)
}
function pageData(input:unknown,page:number,pageSize:number,expected?:number) {
  const body=checked(input),meta=checked(body.meta)
  if(!Array.isArray(body.data))return invalid()
  const total=number(meta.total_results),pages=Math.ceil(total/pageSize)
  if(number(meta.page_number)!==page||number(meta.page_size)!==pageSize||
    (number(meta.total_pages)!==pages&&!(total===0&&number(meta.total_pages)===1))||
    (expected!==undefined&&total!==expected)||page>Math.max(1,pages)||
    body.data.length!==Math.min(pageSize,total-(page-1)*pageSize))return invalid()
  return {rows:body.data.map(checked),total,pages}
}
function options(input:unknown) {
  const payload=checked(input)
  if(!Array.isArray(payload.data)||payload.data.length>1000)return invalid()
  const collected=new Map<string,{dimensions:string[];metrics:string[]}>()
  const keys=(list:unknown)=>{
    if(list==null)return []
    if(!Array.isArray(list)||list.length>256)return invalid()
    const values=list.map(key=>identifier(key))
    if(new Set(values).size!==values.length)return invalid()
    return values
  }
  for(const raw of payload.data){
    const item=checked(raw),product=identifier(item.product)
    if(collected.has(product))return invalid()
    collected.set(product,{dimensions:telnyxUsageDimensions(keys(item.product_dimensions)),metrics:keys(item.product_metrics)})
  }
  return collected
}
function fetchRead(m:Manifest,c:Credentials,path:string,fetcher:typeof fetch,at:string,read?:TelnyxRead) {
  return createProviderHttp(m,{auth:'bearer',path,telnyxRead:read},c,fetcher,undefined,at).get()
}
function points(m:Manifest,at:string,resourceId:string,rows:RawMetric[]) {
  return rows.length?observations({manifest:m,asOf:at,resourceId},rows):[]
}
function result(label:string,observations:readonly ProviderObservation[],hasData=observations.length>0):CollectionPage {
  return {observations,sources:[{id:label,status:hasData?'available':'no_data'}]}
}
function failed(label:string,cause:unknown,optional=false):CollectionPage {
  const e=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
  return {observations:[],sources:[{id:label,status:'unavailable',error:e.code}],
    ...(!optional||e.code!=='unauthorized'?{error:e.code,retryAt:e.retryAt}:{})}
}
function merge(pages:readonly CollectionPage[]):CollectionPage {
  const error=pages.find(p=>p.error==='rate_limited')?.error??pages.find(p=>p.error)?.error
  return {observations:pages.flatMap(p=>p.observations),sources:pages.flatMap(p=>p.sources??[]),
    error,retryAt:Math.max(0,...pages.map(p=>p.retryAt??0))||undefined,
    refreshMetricIds:pages.flatMap(p=>p.refreshMetricIds??[]),
    refreshResourceMetrics:pages.flatMap(p=>p.refreshResourceMetrics??[])}
}
const balances=[['balance','account_balance','managed_account_balance'],['available_credit','available_credit','managed_available_credit'],
  ['credit_limit','credit_limit','managed_credit_limit'],['pending','pending_amount','managed_pending_amount']] as const
function balance(raw:unknown,managed=false):RawMetric[] {
  const row=checked(raw)
  if(row.record_type!==undefined&&row.record_type!=='balance')return invalid()
  const amounts=balances.flatMap(([field,key,child]):RawMetric[]=>{
    if(row[field]==null)return []
    if(typeof row[field]!=='string'||(field==='credit_limit'&&decimal(row[field]).startsWith('-')))return invalid()
    return [[managed?child:key,row[field],{currency:currency(row.currency)}]]
  })
  return amounts
}
export const telnyxPrimaryAdapter:Adapter={path:telnyxPaths.balance,auth:'bearer',source:source.balance,allowEmpty:true,
  decode:row=>balance(checked(row).data)}
export async function collectTelnyxAccountReports(m:Manifest,c:Credentials,at:string,o:Options={}):Promise<CollectionPage> {
  if(o.date)return {observations:[]}
  const reads=[{label:source.balance,path:telnyxPaths.balance,decode:balance,optional:false,metrics:balances.map(([,key])=>key)},
    {label:source.channels,path:telnyxPaths.channels,optional:true,
      metrics:['global_channels_limit','global_channels_allocated','global_channels_available'],
      decode(raw:unknown):RawMetric[]{
        const row=checked(raw)
        if(row.record_type!=='allocatable_global_outbound_channels')return invalid()
        const limit=String(number(row.allocatable_global_outbound_channels)),used=String(number(row.total_global_channels_allocated))
        return [['global_channels_limit',limit],['global_channels_allocated',used],['global_channels_available',headroom(limit,used)]]
      }}]
  return merge(await Promise.all(reads.map(async({label,path,decode,optional,metrics})=>{
    try{
      const payload=checked(await fetchRead(m,c,path,o.fetcher??fetch,at))
      const rows=points(m,o.receivedAt?.()??at,'account',decode(payload.data))
      return {...result(label,rows),refreshMetricIds:metrics.map(key=>'telnyx.'+key)}
    }catch(cause){return failed(label,cause,optional)}
  })))
}
function inventoryCursor(cursor:string) {
  const m=/^(invoice|managed):([1-9]\d{0,4})(?::(0|[1-9]\d{0,7}))?$/.exec(cursor)
  if(!m||Number(m[2])>1&&m[3]===undefined)throw new ProviderError('unsupported_cursor')
  return {family:m[1] as 'invoice'|'managed',page:Number(m[2]),total:m[3]===undefined?undefined:Number(m[3])}
}
function invoiceReport(row:Record<string,unknown>,at:string) {
  const start=dateOnly(row.period_start),last=dateOnly(row.period_end)
  const end=new Date(Date.parse(last)+dayMs).toISOString()
  if(start>last||end>at||typeof row.paid!=='boolean')return invalid()
  return [['invoice_paid',row.paid?'1':'0',{periodStart:start,periodEnd:end,reportedDate:last.slice(0,10)}]] as RawMetric[]
}
async function productOptions(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch,product?:string) {
  return options(await fetchRead(m,c,telnyxPaths.options,fetcher,at,{kind:'options',product}))
}
export async function listTelnyxResources(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,
  receivedAt?:()=>string):Promise<Inventory> {
  validateCredentials(m,c)
  if(!cursor||cursor==='managed-usage-options'){
    const managed=!!cursor,prefix=managed?'managed-product/':'product/'
    const label=managed?'telnyx-managed-usage-options':source.options,nextCursor=managed?undefined:'invoice:1'
    try {
      const catalog=await productOptions(m,c,at,fetcher)
      const resources=[...catalog.keys()].map(key=>({id:prefix+key,name:key}))
      return {...result(label,[],!!resources.length),resources,completedResourcePrefixes:[prefix],nextCursor}
    }catch(cause){return {...failed(label,cause),resources:[],completedResourcePrefixes:[],nextCursor}}
  }
  const {family,page,total}=inventoryCursor(cursor)
  const invoice=family==='invoice',prefix=invoice?'invoice/':'managed-account/',label=invoice?source.invoices:source.managed
  const nextFamily=invoice?'managed:1':undefined
  try {
    const data=pageData(await fetchRead(m,c,invoice?telnyxPaths.invoices:telnyxPaths.managed,fetcher,at,
      {kind:invoice?'invoices':'managed',page}),page,telnyxListSize,total)
    const receipt=instant(receivedAt?.()??at,true)
    const resources:CollectionResource[]=[], measures:ProviderObservation[]=[]
    const seen=new Set<string>()
    let manager:string|undefined
    for(const row of data.rows){
      const key=identifier(invoice?row.invoice_id:row.id,telnyxUuid).toLowerCase(), resourceId=prefix+key
      if(seen.has(key))return invalid()
      seen.add(key)
      if(!invoice){
        const owner=identifier(row.manager_account_id,telnyxUuid).toLowerCase()
        if(row.record_type!=='managed_account'||owner===key||manager!==undefined&&manager!==owner)return invalid()
        manager=owner
      }
      resources.push({id:resourceId,name:key})
      if(invoice)measures.push(...points(m,receipt,resourceId,invoiceReport(row,receipt)))
    }
    const complete=page>=data.pages
    return {...result(label,measures,!!resources.length),resources,total:data.total,
      completedResourcePrefixes:complete?[prefix,...(!invoice&&!data.total?['managed-product/']:[])]:[],
      nextCursor:complete?invoice?nextFamily:data.total?'managed-usage-options':undefined:[family,page+1,data.total].join(':')}
  }catch(cause){return {...failed(label,cause,!invoice),resources:[],completedResourcePrefixes:[],nextCursor:nextFamily}}
}
function reportUnit(key:string):Unit {
  if(/_bytes$/.test(key))return 'bytes'
  if(/_(?:sec|seconds)$/.test(key))return 'seconds'
  if(/_minutes$/.test(key))return 'minutes'
  if(key==='count'||key.endsWith('_count'))return 'count'
  return 'units'
}
function dimension(value:unknown,key:string) {
  if(value===null&&key!=='currency')return 'none'
  if(key==='currency')return currency(value)
  if(/_id$/.test(key))return identifier(value,/^[a-zA-Z0-9_-]{1,100}$/)
  if(typeof value!=='string'||!/^[A-Za-z0-9_-][ A-Za-z0-9_.-]{0,79}$/.test(value))return invalid()
  return encodeURIComponent(value)
}
function asOf(at:string,date?:string) {
  if(!date)return at
  const start=dateOnly(date),end=new Date(Date.parse(start)+dayMs).toISOString()
  if(end>at)throw new ProviderError('invalid_timestamp')
  return end
}
async function productReport(m:Manifest,c:Credentials,key:string,at:string,o:Options,
  known?:{dimensions:string[];metrics:string[]},managed=false):Promise<CollectionPage> {
  const resourceId=(managed?'managed-product/':'product/')+key,label=resourceId+'/'+source.product,fetcher=o.fetcher??fetch
  try {
    const reportAt=asOf(at,o.date),cols=known??(await productOptions(m,c,at,fetcher,key)).get(key)
    if(!cols||!cols.dimensions.length||!cols.metrics.length)return invalid()
    if(cols.metrics.length>64)return invalid()
    const {dimensions,metrics}=cols
    const period=previousUtcDay(reportAt),raw:RawMetric[]=[],seen=new Set<string>()
    let total:number|undefined
    for(let page=1;page<=usagePages;page++){
      const response=await fetchRead(m,c,telnyxPaths.usage,fetcher,reportAt,{kind:'usage',product:key,dimensions,metrics,page,
        ...(managed?{managed:true}:{})})
      const data=pageData(response,page,telnyxUsageSize,total)
      total=data.total
      if(data.pages>usagePages)throw new ProviderError('upstream_error')
      for(const row of data.rows){
        if(row.product!==undefined&&row.product!==key)return invalid()
        if(dimensions.includes('date')&&dateOnly(row.date)!==period.periodStart)return invalid()
        const native=dimensions.flatMap(d=>d==='currency'&&row.currency==null?[]:[d,dimension(row[d],d)])
        const scope=[resourceId,...native].join('/')
        if(seen.has(scope))return invalid()
        seen.add(scope)
        for(const metric of metrics) {
          const value=row[metric]
          if(value==null)continue
          const metricScope=scope+'/metric/'+metric
          if(metric==='cost'||metric==='customer_carrier_fee'||metric.endsWith('_cost')){
            if(!dimensions.includes('currency')||row.currency==null)continue
            raw.push(['daily_product_cost',decimal(value),{...period,currency:currency(row.currency),resourceId:metricScope}])
          }else{
            raw.push(['daily_product_usage',decimal(value),{...period,unit:reportUnit(metric),resourceId:metricScope}])
          }
        }
      }
      if(page>=data.pages){
        const receipt=instant(o.receivedAt?.()??at,true)
        const items=points(m,receipt,resourceId,raw)
        return {...result(label,items),...(!o.date?{refreshResourceMetrics:[{
          resourceId,descendants:true,metricIds:['telnyx.daily_product_cost','telnyx.daily_product_usage']
        }]}:{})}
      }
    }
    return invalid()
  }catch(cause){return failed(label,cause)}
}
async function childReport(m:Manifest,c:Credentials,key:string,at:string,o:Options):Promise<CollectionPage> {
  const resourceId='managed-account/'+key,label=resourceId+'/'+source.managedBalance
  try {
    const row=checked(checked(await fetchRead(m,c,telnyxPaths.managed+'/',o.fetcher??fetch,at,{kind:'child',id:key})).data)
    if(identifier(row.id,telnyxUuid).toLowerCase()!==key||row.record_type!=='managed_account'||
      identifier(row.manager_account_id,telnyxUuid).toLowerCase()===key||typeof row.rollup_billing!=='boolean')return invalid()
    const stats:RawMetric[]=[['managed_rollup_billing',row.rollup_billing?'1':'0']]
    if(row.managed_account_allow_custom_pricing!==undefined){
      if(typeof row.managed_account_allow_custom_pricing!=='boolean')return invalid()
      stats.push(['managed_custom_pricing',row.managed_account_allow_custom_pricing?'1':'0'])
    }
    if(!row.rollup_billing&&row.balance!=null)stats.push(...balance(row.balance,true))
    return {...result(label,points(m,o.receivedAt?.()??at,resourceId,stats)),refreshResourceMetrics:[{
      resourceId,metricIds:[...balances.map(([, ,key])=>'telnyx.'+key),'telnyx.managed_custom_pricing']
    }]}
  }catch(cause){return failed(label,cause)}
}
export function collectTelnyxResourcePage(m:Manifest,c:Credentials,ids:readonly string[],at:string,o:Options={}):Promise<CollectionPage> {
  validateCredentials(m,c)
  if(ids.length!==telnyxBatchSize)throw new ProviderError('unsupported_cursor')
  const id=ids[0]!, [family,key,...rest]=id.split('/')
  if(!key||rest.length)throw new ProviderError('unsupported_cursor')
  if((family==='product'||family==='managed-product')&&telnyxIdentifier.test(key))
    return productReport(m,c,key,at,o,undefined,family==='managed-product')
  if(!o.date&&family==='managed-account'&&telnyxUuid.test(key))return childReport(m,c,key,at,o)
  throw new ProviderError('unsupported_cursor')
}
async function resourceProof(resources:readonly CollectionResource[]) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(resources.map(resource=>resource.id).join(',')))
  return Array.from(new Uint8Array(hash).slice(0,16),value=>value.toString(16).padStart(2,'0')).join('')
}
export async function collectTelnyxPage(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,
  date?:string,receivedAt?:()=>string):Promise<CollectionPage> {
  validateCredentials(m,c)
  if(!cursor){
    if(date){
      const catalog=await productOptions(m,c,at,fetcher)
      return {...result(source.options,[],!!catalog.size),nextCursor:catalog.size?'usage:':undefined}
    }
    const [account,inventory]=await Promise.all([collectTelnyxAccountReports(m,c,at,{fetcher,receivedAt}),
      listTelnyxResources(m,c,at,fetcher,undefined,receivedAt)])
    return {...merge([account,inventory]),resources:inventory.resources,completedResourcePrefixes:inventory.completedResourcePrefixes,
      nextCursor:inventory.resources.length?'usage:':inventory.nextCursor}
  }
  if(cursor.startsWith('usage:')||cursor.startsWith('managed-usage:')){
    const managed=cursor.startsWith('managed-')
    const prefix=managed?'managed-usage:':'usage:'
    const end=managed?undefined:date?'history-managed':'invoice:1'
    const after=cursor.slice(prefix.length)
    if(after&&!telnyxIdentifier.test(after))throw new ProviderError('unsupported_cursor')
    const catalog=await productOptions(m,c,at,fetcher),keys=[...catalog.keys()].filter(key=>key>after).sort()
    const key=keys[0]
    if(!key)return {observations:[],nextCursor:end}
    const page=await productReport(m,c,key,at,{date,fetcher,receivedAt},catalog.get(key),managed)
    return {...page,nextCursor:keys.length>1?prefix+key:end}
  }
  if(date&&cursor==='history-managed'){
    const inventory=await listTelnyxResources(m,c,at,fetcher,'managed:1',receivedAt)
    return {...merge([inventory]),nextCursor:inventory.total?'managed-usage:':undefined}
  }
  if(date)throw new ProviderError('unsupported_cursor')
  if(cursor.startsWith('children:')){
    const parts=/^children:([1-9]\d{0,4}):([1-9]\d{0,7}):(\d{1,2}):([a-f0-9]{32})$/.exec(cursor)
    if(!parts)throw new ProviderError('unsupported_cursor')
    const [,page,total,offset,proof]=parts
    const inventory=await listTelnyxResources(m,c,at,fetcher,'managed:'+page+':'+total,receivedAt)
    if(inventory.error)return {...merge([inventory]),nextCursor:inventory.nextCursor}
    const index=Number(offset),id=inventory.resources[index]?.id
    if(!id||await resourceProof(inventory.resources)!==proof)return {...failed(source.managed,new ProviderError('invalid_response'))}
    const detail=await collectTelnyxResourcePage(m,c,[id],at,{fetcher,receivedAt})
    return {...detail,nextCursor:index+1<inventory.resources.length?'children:'+page+':'+total+':'+(index+1)+':'+proof:inventory.nextCursor}
  }
  const inventory=await listTelnyxResources(m,c,at,fetcher,cursor,receivedAt)
  if(cursor==='managed-usage-options'&&inventory.resources.length)return {...inventory,nextCursor:'managed-usage:'}
  if(cursor.startsWith('managed:')&&inventory.resources.length&&inventory.total!==undefined){
    const {page}=inventoryCursor(cursor)
    return {...inventory,nextCursor:'children:'+page+':'+inventory.total+':0:'+await resourceProof(inventory.resources)}
  }
  return inventory
}
