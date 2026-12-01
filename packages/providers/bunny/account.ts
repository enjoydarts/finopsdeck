import {createProviderHttp,instant,ProviderError,type CollectionPage,type CollectionResource,
  type Endpoint,type Manifest,type ProviderErrorCode,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import {bunnyDailyPath,bunnyInventoryPath,bunnyZoneId} from '../../plugin-sdk/src/bunny.ts'
import {observations} from '../src/observations.ts'
import type {RawMetric,ReadContext} from '../src/collectors.ts'
import {balanceRefresh,billingComponents,billingRecords,bunnyBilling,bunnyStatistics,checked,componentRefresh,idValue,invalid,numberValue,paymentRequests,zoneSummary} from './adapter.ts'

type Credentials=Record<string,string>
type Options={fetcher?:typeof fetch;date?:string;receivedAt?:()=>string}
const zonePrefix='pull-zone/'
export const bunnyPageSize=5
const full=(keys:readonly string[])=>keys.map(s=>'bunny.'+s)
const dailyKeys=full(['daily_bandwidth_bytes','daily_requests_served','daily_origin_traffic_bytes','daily_median_origin_response_ms','daily_cache_hit_rate',
  'daily_cached_bandwidth_bytes','daily_origin_requests','daily_origin_shield_bandwidth_bytes','daily_origin_shield_internal_bandwidth_bytes',
  'daily_3xx_responses','daily_4xx_responses','daily_5xx_responses'])
const summaryKeys=full(['monthly_pull_zone_credit_usage','monthly_pull_zone_summary_bandwidth_bytes'])
const recordKeys=full(['monthly_usage_record_amount','payment_record_amount','refund_record_amount','coupon_record_amount','affiliate_record_amount','usage_invoice_available'])
const branch=(resourceId:string,metricIds:readonly string[]):ResourceMetricRefresh=>({resourceId,metricIds,descendants:true})
const sourceError=(error:unknown)=>error instanceof ProviderError ? error:new ProviderError('upstream_error')
const priority=(code?:ProviderErrorCode)=>code==='rate_limited'?3:code==='timeout'||code==='upstream_error'?2:code?1:0
function join(parts:readonly CollectionPage[]):CollectionPage {
  const error=parts.map(p=>p.error).sort((a,b)=>priority(b)-priority(a))[0]
  return {observations:parts.flatMap(p=>p.observations),sources:parts.flatMap(p=>p.sources ?? []),
    refreshResourceMetrics:parts.flatMap(p=>p.refreshResourceMetrics ?? []),...(error?{error}:{}),
    retryAt:Math.max(0,...parts.map(p=>p.retryAt ?? 0)) || undefined}
}
function failed(id:string,cause:unknown):CollectionPage {
  const error=sourceError(cause)
  return {observations:[],sources:[{id,status:'unavailable',error:error.code}],error:error.code,retryAt:error.retryAt}
}
function http(manifest:Manifest,credentials:Credentials,asOf:string,fetcher:typeof fetch,endpoint:Endpoint) {
  if(manifest.id!=='bunny') throw new ProviderError('invalid_manifest')
  return createProviderHttp(manifest,endpoint,credentials,fetcher,undefined,asOf)
}
function reportTime(observedAt:string,date?:string) {
  const now=instant(observedAt,true)
  if (date===undefined) return now
  const from=instant(date+'T00:00:00Z',true)
  const end=new Date(Date.parse(from)+86400000).toISOString()
  const first=new Date(now.slice(0,10)+'T00:00:00Z')
  first.setUTCFullYear(first.getUTCFullYear()-1)
  if (end>now || from<first.toISOString()) throw new ProviderError('invalid_timestamp')
  return end
}
type Decoder=(payload:unknown,ctx:ReadContext)=>RawMetric[]
async function measured(id:string,read:Promise<unknown>,decode:Decoder,ctx:ReadContext,observedAt:()=>string,
  scopes:readonly ResourceMetricRefresh[] | ((payload:unknown)=>ResourceMetricRefresh[]),historical=false):Promise<CollectionPage> {
  try {
    const payload=await read
    const receipt=instant(observedAt(),true)
    const context={...ctx,asOf:historical?ctx.asOf:receipt}
    const raw=decode(payload,context)
    const points=raw.length?observations(context,raw).map(p=>({...p,observedAt:receipt})):[]
    return {observations:points,sources:[{id,status:points.length?'available':'no_data'}],
      refreshResourceMetrics:typeof scopes==='function'?scopes(payload):scopes}
  } catch(cause) {return failed(id,cause)}
}
function daily(manifest:Manifest,credentials:Credentials,asOf:string,resourceId:string,now:()=>string,fetcher:typeof fetch,history:boolean) {
  const zone=resourceId==='account'?undefined:resourceId.slice(zonePrefix.length)
  const source=zone?resourceId+'/bunny-daily-statistics':'bunny-daily-statistics'
  const endpoint={...bunnyStatistics,path:zone?bunnyDailyPath+'&pullZone='+zone:bunnyDailyPath}
  return measured(source,http(manifest,credentials,asOf,fetcher,endpoint).get(),(data,ctx)=>bunnyStatistics.decode(checked(data),ctx),
    {manifest,asOf,resourceId},now,history?[]:[{resourceId,metricIds:dailyKeys}],true)
}

export async function collectBunnyAccountReports(manifest:Manifest,credentials:Credentials,observedAt:string,options:Options={}):Promise<CollectionPage> {
  const asOf=reportTime(observedAt,options.date),now=options.receivedAt ?? (()=>observedAt),fetcher=options.fetcher ?? fetch
  const ctx={manifest,asOf,resourceId:'account'}
  const usage=daily(manifest,credentials,asOf,'account',now,fetcher,options.date!==undefined)
  if (options.date!==undefined) return usage
  const get=(path:string)=>http(manifest,credentials,asOf,fetcher,{path,auth:'accesskey'}).get()
  const billing=get('/billing')
  // Decode independent parts of a single response. A bad transaction must not suppress a valid balance.
  return join(await Promise.all([usage,
    measured('bunny-billing',billing,(p,c)=>{
      const raw=bunnyBilling.decode(checked(p),c)
      if (!raw.length) return invalid()
      return raw
    },ctx,now,balanceRefresh),
    measured('bunny-billing-components',billing,billingComponents,ctx,now,componentRefresh),
    measured('bunny-billing-records',billing,billingRecords,ctx,now,[branch('billing-record',recordKeys)]),
    measured('bunny-zone-summary',get('/billing/summary'),zoneSummary,ctx,now,[branch('pull-zone',summaryKeys)]),
    measured('bunny-payment-requests',get('/billing/payment-requests'),paymentRequests,ctx,now,
      [branch('payment-request',full(['pending_payment_request_amount','pending_payment_request_taxed_amount']))])
  ]))
}

type Inventory=Pick<CollectionPage,'nextCursor'|'sources'|'observations'|'refreshResourceMetrics'> & {resources:CollectionResource[]}
export async function listBunnyResources(manifest:Manifest,credentials:Credentials,observedAt:string,fetcher:typeof fetch=fetch,cursor?:string,
  receivedAt?:()=>string):Promise<Inventory> {
  try {
    return await inventoryPage(manifest,credentials,observedAt,fetcher,cursor,receivedAt)
  } catch(cause) {
    const error=sourceError(cause)
    throw new ProviderError(error.code,error.retryAt,error.httpStatus,[{id:'bunny-pull-zones',status:'unavailable',error:error.code}])
  }
}
async function inventoryPage(manifest:Manifest,credentials:Credentials,observedAt:string,fetcher:typeof fetch,cursor?:string,
  receivedAt?:()=>string):Promise<Inventory> {
  const asOf=instant(observedAt,true)
  const parsed=cursor?.match(/^([1-9]\d{0,9}):([1-9]\d{0,9})$/)
  if(cursor!==undefined && !parsed) throw new ProviderError('unsupported_cursor')
  const page=Number(parsed?.[1] ?? 1),expected=parsed?Number(parsed[2]):undefined
  if(parsed && (page<2 || page>2147483647 || expected===undefined || expected>2147483647 || (page-1)*bunnyPageSize>=expected))
    throw new ProviderError('unsupported_cursor')
  const result=await http(manifest,credentials,asOf,fetcher,{path:bunnyInventoryPath,auth:'accesskey',pageParameter:'page'}).get(page)
  const {Items,CurrentPage,TotalItems,HasMoreItems}=checked(result,true)
  const count=Number(numberValue(TotalItems,true)),offset=(page-1)*bunnyPageSize
  if (!Array.isArray(Items) || numberValue(CurrentPage,true)!==String(page) || count>2147483647 || count<offset ||
     expected!==undefined && count!==expected || Items.length!==Math.min(bunnyPageSize,count-offset) ||
     HasMoreItems!==(offset+Items.length<count)) invalid()
  const seen=new Set<string>(),resources:CollectionResource[]=[],points:RawMetric[]=[],refresh:ResourceMetricRefresh[]=[]
  const receipt=receivedAt?instant(receivedAt(),true):asOf
  for(const raw of Items) {
    const row=checked(raw),id=idValue(row.Id)
    if(seen.has(id) || row.Name!=null && typeof row.Name!=='string') invalid()
    seen.add(id)
    const resourceId=zonePrefix+id
    resources.push({id:resourceId,name:typeof row.Name==='string' && row.Name.trim()?row.Name:id})
    const keys:string[]=[]
    for(const [field,metric,unit] of [['MonthlyBandwidthUsed','monthly_pull_zone_bandwidth_bytes','bytes'],
      ['MonthlyBandwidthLimit','monthly_pull_zone_bandwidth_limit_bytes','bytes'],['MonthlyCharges','monthly_pull_zone_charges','money'],
      ['PriceOverride','pull_zone_price_per_byte','money_per_unit'],['OptimizerPricing','pull_zone_optimizer_monthly_price','money_per_unit']] as const) {
      if (!Object.hasOwn(row,field)) continue
      keys.push(metric)
      if(field==='MonthlyBandwidthLimit') keys.push('monthly_pull_zone_bandwidth_unlimited')
      if (row[field]==null) continue
      const value=numberValue(row[field],unit==='bytes',unit==='money')
      if(field==='MonthlyBandwidthLimit') {
        points.push(['monthly_pull_zone_bandwidth_unlimited',value==='0'?'1':'0',{resourceId}])
        if(value==='0') continue
      }
      const details=unit==='bytes'?{resourceId}:{resourceId,currency:'USD'}
      points.push([metric,value,details])
    }
    if (keys.length) refresh.push({resourceId,metricIds:full(keys)})
  }
  return {resources,observations:points.length?observations({manifest,asOf:receipt,resourceId:'account'},points):[],
    sources:[{id:'bunny-pull-zones',status:resources.length?'available':'no_data'}],refreshResourceMetrics:refresh,
    nextCursor:HasMoreItems?(page+1)+':'+count:undefined}
}

export async function collectBunnyResourcePage(manifest:Manifest,credentials:Credentials,ids:readonly string[],observedAt:string,options:Options={}):Promise<CollectionPage> {
  if(ids.length>bunnyPageSize || new Set(ids).size!==ids.length || ids.some(id=>!id.startsWith(zonePrefix) || !bunnyZoneId(id.slice(zonePrefix.length)))) invalid()
  const asOf=reportTime(observedAt,options.date),now=options.receivedAt ?? (()=>observedAt)
  return join(await Promise.all(ids.map(id=>daily(manifest,credentials,asOf,id,now,options.fetcher ?? fetch,options.date!==undefined))))
}
export async function collectBunnyPage(manifest:Manifest,credentials:Credentials,observedAt:string,fetcher:typeof fetch=fetch,
  cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage> {
  const options={fetcher,date,receivedAt}
  const [inventory,account]=await Promise.allSettled([listBunnyResources(manifest,credentials,observedAt,fetcher,cursor,receivedAt),
    cursor?undefined:collectBunnyAccountReports(manifest,credentials,observedAt,options)])
  const parts:CollectionPage[]=[]
  if(account.status==='fulfilled' && account.value) parts.push(account.value)
  if(account.status==='rejected') parts.push(failed('bunny-billing',account.reason))
  if(inventory.status==='rejected') {
    if(sourceError(inventory.reason).code==='unsupported_cursor') throw inventory.reason
    parts.push(failed('bunny-pull-zones',inventory.reason))
    return join(parts)
  }
  const page=inventory.value
  parts.push(date===undefined?page:{observations:[],sources:page.sources},
    await collectBunnyResourcePage(manifest,credentials,page.resources.map(r=>r.id),observedAt,options))
  return {...join(parts),resources:page.resources,nextCursor:page.nextCursor}
}
