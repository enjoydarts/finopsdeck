import {combineDecimals,createProviderHttp,decimal,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionResource,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {JsonNumber} from '../../plugin-sdk/src/validation.ts'
import {dataForSeoFamilies,dataForSeoPageSize,dataForSeoRange,dataForSeoRequest,dataForSeoTaskPages,dataForSeoTaskPath,
  dataForSeoUserPath,type DataForSeoFamily} from '../../plugin-sdk/src/dataforseo.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {dataForSeoNames as names} from './definition.ts'

type Credentials=Record<string,string>
type Options={date?:string;fetcher?:typeof fetch;receivedAt?:()=>string;names?:ReadonlyMap<string,string>}
const rawUsd={currency:'USD'}
const snapshotGroups={
  funds:['balance','total_deposits'],spend:['daily_spend','minute_spend','daily_spend_limit','minute_spend_limit'],
  requests:['daily_requests','minute_requests','daily_request_limit','minute_request_limit'],
  prices:['base_price_per_request','base_price_per_result']
} as const
const fieldName=/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export const dataForSeoPrefix='task-api/'
export const dataForSeoResources:readonly CollectionResource[]=dataForSeoFamilies.map(family=>({id:dataForSeoPrefix+family,name:family}))
const dayMs=86_400_000
function invalid():never{throw new ProviderError('invalid_response')}
function checked(value:unknown) {
  const r=object(value)
  if(r.error!=null||r.errors!=null&&(!Array.isArray(r.errors)||r.errors.length)||r.ok===false||r.success===false||
    r.partial===true||r.incomplete===true||r.truncated===true||r.has_more===true||r.next!=null||r.next_page!=null) return invalid()
  return r
}
function number(value:unknown,integral=false){
  if(!(value instanceof JsonNumber)&&typeof value!=='number')return invalid()
  return decimal(typeof value==='number'?String(value):value,integral)
}
function positive(value:unknown,integral=false){
  const result=number(value,integral)
  if(result.startsWith('-'))return invalid()
  return result
}
function status(value:unknown,source:string) {
  const code=number(value,true)
  if(code==='20000')return
  if(['40100','40104','40201','40207','40208'].includes(code)) throw new ProviderError('unauthorized')
  if(code==='40204') throw new ProviderError('unauthorized',undefined,undefined,[{id:source,status:'unavailable',restriction:'plan_required'}])
  if(['40202','40209'].includes(code)) throw new ProviderError('rate_limited',Date.now()+60_000)
  if(/^5\d{4}$/.test(code)) throw new ProviderError('upstream_error')
  return invalid()
}
function exactTask(payload:unknown,path:readonly string[],size:number|null,source:string) {
  const body=checked(payload)
  status(body.status_code,source)
  if(!Array.isArray(body.tasks)||body.tasks.length!==1)return invalid()
  const task=checked(body.tasks[0]),taskPath=task.path
  status(task.status_code,source)
  if(number(body.tasks_count,true)!=='1'||number(body.tasks_error,true)!=='0'||number(body.cost)!=='0'||number(task.cost)!=='0'||
    !Array.isArray(taskPath)||taskPath.length!==path.length||path.some((segment,index)=>segment!==taskPath[index])||
    !Array.isArray(task.result)||number(task.result_count,true)!==String(task.result.length)||
    (size!==null&&task.result.length!==size)) return invalid()
  return {rows:task.result,echo:checked(task.data)}
}
function account(payload:unknown) {
  const {rows,echo}=exactTask(payload,['v3','appendix','user_data'],1,names.funds)
  if(echo.api!=='appendix'||echo.function!=='user_data')return invalid()
  return checked(rows[0])
}
function funds(row:Record<string,unknown>):RawMetric[] {
  const money=checked(row.money)
  return [['balance',number(money.balance),rawUsd],['total_deposits',positive(money.total),rawUsd]]
}
function reportedDate(raw:unknown,cadence:'day'|'minute') {
  if(typeof raw!=='string'||!(cadence==='day'?/^\d{4}-\d\d-\d\d$/:/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d$/).test(raw))return invalid()
  const date=raw.slice(0,10)
  return instant(date+'T00:00:00Z').slice(0,10)
}
function entries(data:Record<string,unknown>){
  const keys=Object.keys(data)
  if(keys.some(key=>!fieldName.test(key))||keys.length>2048)return invalid()
  return Object.entries(data)
}
function meterRows(section:unknown,axis:'spend'|'requests'):RawMetric[] {
  const data=section==null?{}:checked(section),result:RawMetric[]=[]
  for(const cadence of ['day','minute'] as const) for(const mode of ['statistics','limits'] as const){
    const groups=data[mode]==null?{}:object(data[mode])
    if(groups[cadence]==null)continue
    const group=object(groups[cadence]),limit=mode==='limits'
    const date=!limit&&Object.keys(group).some(key=>key!=='value')?reportedDate(group.value,cadence):undefined
    const unitDetails={...(axis==='spend'?rawUsd:{}),...(date?{reportedDate:date}:{})}
    const suffix=limit?(axis==='spend'?'spend_limit':'request_limit'):axis
    const key=(cadence==='day'?'daily':'minute')+'_'+suffix
    const add=(value:unknown,id:string)=>{
      const normalized=limit||axis==='requests'?positive(value,axis==='requests'):number(value)
      if(limit&&normalized==='0')return
      result.push([key,normalized,{...unitDetails,...(id==='account'?{}:{resourceId:id})}])
      if(result.length>14000)return invalid()
    }
    const traverse=(node:Record<string,unknown>,path:readonly string[])=>{
      if(path.length>12)return invalid()
      for(const [key,value] of entries(node)){
        if(value==null)continue
        if(typeof value==='number'||value instanceof JsonNumber) add(value,'api/'+[...path,key].join('/'))
        else traverse(object(value),[...path,key])
      }
    }
    for(const [name,value] of entries(group)){
      if(value==null||name==='value')continue
      if(name==='total')add(value,'account')
      else if(name.startsWith('total_'))add(value,'api/'+name.slice(6))
      else if(typeof value==='number'||value instanceof JsonNumber)add(value,'api/'+name+'/operation')
      else traverse(object(value),[name])
    }
  }
  return result
}
function prices(row:Record<string,unknown>):RawMetric[] {
  if(row.price==null)return []
  const metrics:RawMetric[]=[],seen=new Set<string>()
  const read=(node:unknown,path:readonly string[])=>{
    if(path.length>12)return invalid()
    if(Array.isArray(node)){
      for(const value of node){
        const offer=checked(value),rate=offer.cost_type
        if(rate!=='per_request'&&rate!=='per_result'&&rate!=='perrequest'&&rate!=='perresult')return invalid()
        const key=rate==='per_request'||rate==='perrequest'?'base_price_per_request':'base_price_per_result'
        const resourceId='api/'+path.join('/')
        const identity=resourceId+'/'+key
        if(seen.has(identity))return invalid()
        seen.add(identity)
        metrics.push([key,positive(offer.cost),{...rawUsd,resourceId}])
        if(metrics.length>10000)return invalid()
      }
    } else for(const [key,value] of entries(object(node))) {
      if(value!=null)read(value,[...path,key])
    }
  }
  read(row.price,[])
  return metrics
}
export const dataForSeoPrimary:Adapter={path:dataForSeoUserPath,auth:'basic',source:names.funds,decode:payload=>funds(account(payload))}
function evidence(id:string,code?:ProviderErrorCode,hasData=false){
  return code?{id,status:'unavailable' as const,error:code}:{id,status:hasData?'available' as const:'no_data' as const}
}
function failedSource(id:string,cause:unknown):CollectionPage {
  const e=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
  return {observations:[],sources:e.sources??[evidence(id,e.code)],error:e.code,retryAt:e.retryAt}
}
const emptyPage:CollectionPage={observations:[]}
export async function collectDataForSeoAccount(m:Manifest,c:Credentials,at:string,o:Options={}):Promise<CollectionPage> {
  if(o.date)return emptyPage
  try {
    const row=account(await createProviderHttp(m,dataForSeoPrimary,c,o.fetcher??fetch,undefined,at).get())
    const receipt=instant(o.receivedAt?.()??at,true)
    const sources:NonNullable<CollectionPage['sources']>[number][]=[], result:CollectionPage['observations'][number][]=[],refreshed:string[]=[]
    let error:ProviderErrorCode|undefined
    const parts={funds:()=>funds(row),spend:()=>meterRows(row.money,'spend'),requests:()=>meterRows(row.rates,'requests'),prices:()=>prices(row)} as const
    for(const name of ['funds','spend','requests','prices'] as const){
      try{
        const values=parts[name]()
        if(values.length)result.push(...observations({manifest:m,asOf:receipt,resourceId:'account'},values))
        sources.push(evidence(names[name],undefined,values.length>0))
        refreshed.push(...snapshotGroups[name].map(key=>'dataforseo.'+key))
      }catch(cause){
        const code=cause instanceof ProviderError?cause.code:'invalid_response'
        sources.push(evidence(names[name],code))
        error??=code
      }
    }
    return {observations:result,sources,error,refreshMetricIds:refreshed}
  }catch(cause){return failedSource(names.funds,cause)}
}
export function listDataForSeoResources(m:Manifest,c:Credentials,cursor?:string) {
  validateCredentials(m,c)
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  return Promise.resolve({resources:[...dataForSeoResources],completedResourcePrefixes:[dataForSeoPrefix]})
}
export function dataForSeoHistoryFloor(at:number){
  const now=new Date(at),floor=new Date(at)
  floor.setUTCMonth(now.getUTCMonth()-6,1)
  const last=new Date(Date.UTC(floor.getUTCFullYear(),floor.getUTCMonth()+1,0)).getUTCDate()
  floor.setUTCDate(Math.min(now.getUTCDate(),last))
  return new Date(Math.ceil(floor.getTime()/dayMs)*dayMs).toISOString().slice(0,10)
}
function pageTime(value:unknown) {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \+00:00$/.test(value))return invalid()
  return instant(value.slice(0,19).replace(' ','T')+'Z')
}
export async function collectDataForSeoResource(m:Manifest,c:Credentials,ids:readonly string[],at:string,o:Options={}):Promise<CollectionPage> {
  if(ids.length!==1)throw new ProviderError('unsupported_cursor')
  const id=ids[0]!,family=id.slice(dataForSeoPrefix.length) as DataForSeoFamily
  if(!id.startsWith(dataForSeoPrefix)||!dataForSeoFamilies.includes(family))throw new ProviderError('unsupported_cursor')
  const receipt=instant(o.receivedAt?.()??at,true)
  const date=o.date??previousUtcDay(at).periodStart.slice(0,10)
  if(date<dataForSeoHistoryFloor(Date.parse(receipt)))return emptyPage
  const label=id+'/'+names.tasks, period=dataForSeoRange(date)
  if(period.periodEnd>receipt)throw new ProviderError('invalid_timestamp')
  try {
    const path=dataForSeoTaskPath(family),routePrefix='v3/'+family+'/',seen=new Set<string>()
    let amount='0',hasAllCosts=true
    for(let i=0;i<dataForSeoTaskPages;i++){
      const read={family,date,offset:i*dataForSeoPageSize}
      const payload=await createProviderHttp(m,{auth:'basic',path,dataForSeoRead:read},c,o.fetcher??fetch,undefined,receipt).get()
      const {rows,echo}=exactTask(payload,['v3',family,'id_list'],null,label)
      const params=dataForSeoRequest(path,read,receipt).body!
      if(echo.api!==family||echo.function!=='id_list'||echo.datetime_from!==params.datetime_from||echo.datetime_to!==params.datetime_to||
        number(echo.limit,true)!==String(params.limit)||((echo.offset==null&&i!==0)||echo.offset!=null&&number(echo.offset,true)!==String(read.offset))||
        echo.sort!=='asc'||(echo.include_metadata!==undefined&&echo.include_metadata!==false)||rows.length>dataForSeoPageSize)return invalid()
      for(const item of rows){
        const value=checked(item), posted=pageTime(value.datetime_posted)
        if(value.url!=null&&(typeof value.url!=='string'||!value.url.replace(/^\//,'').startsWith(routePrefix)))return invalid()
        if(typeof value.id!=='string'||!uuid.test(value.id)||seen.has(value.id.toLowerCase())||
          posted<period.periodStart||posted>=period.periodEnd)return invalid()
        seen.add(value.id.toLowerCase())
        if(value.cost==null)hasAllCosts=false
        else amount=combineDecimals(amount,number(value.cost),'add')
      }
      if(rows.length<dataForSeoPageSize){
        const values:RawMetric[]=[['daily_task_count',String(seen.size),period]]
        if(hasAllCosts&&seen.size)values.push(['daily_task_reported_cost',amount,{...period,...rawUsd}])
        return {observations:observations({manifest:m,asOf:receipt,resourceId:id},values),sources:[evidence(label,undefined,true)],
          ...(o.date?{}:{refreshResourceMetrics:[{resourceId:id,metricIds:['dataforseo.daily_task_count','dataforseo.daily_task_reported_cost']}]})}
      }
    }
    throw new ProviderError('upstream_error')
  }catch(cause){return failedSource(label,cause)}
}
export async function collectDataForSeoPage(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,
  receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(m,c)
  if(!date&&cursor===undefined){
    const [page,{resources,completedResourcePrefixes}]=await Promise.all([
      collectDataForSeoAccount(m,c,at,{fetcher,receivedAt}),listDataForSeoResources(m,c)
    ])
    return {...page,resources,completedResourcePrefixes,nextCursor:dataForSeoResources[0]!.id}
  }
  const index=cursor===undefined?0:dataForSeoResources.findIndex(resource=>resource.id===cursor)
  if(index<0)throw new ProviderError('unsupported_cursor')
  const page=await collectDataForSeoResource(m,c,[dataForSeoResources[index]!.id],at,{date,fetcher,receivedAt})
  return {...page,nextCursor:dataForSeoResources[index+1]?.id}
}
