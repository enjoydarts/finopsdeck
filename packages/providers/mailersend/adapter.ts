import {createProviderHttp,instant,object,previousUtcDay,ProviderError,validateCredentials,
  type CollectionPage,type CollectionResource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {mailersendDomainId} from '../../plugin-sdk/src/mailersend.ts'
import {observations} from '../src/observations.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {accountAdapter,analyticsAdapter,checked,integer,invalid,quotaAdapter} from './data.ts'

type Credentials=Record<string,string>
type Options={date?:string;receivedAt?:()=>string;fetcher?:typeof fetch;names?:ReadonlyMap<string,string>}
export const mailersendBatchSize=2
const pageSize=10,day=86400000
function failed(source:string,cause:unknown):CollectionPage{
  const e=cause instanceof ProviderError?cause:new ProviderError('upstream_error')
  return {observations:[],sources:[{id:source,status:'unavailable',error:e.code}],error:e.code,retryAt:e.retryAt}
}
function merge(pages:readonly CollectionPage[]):CollectionPage{
  const err=pages.find(p=>p.error==='rate_limited')??pages.find(p=>p.error==='timeout'||p.error==='upstream_error')??pages.find(p=>p.error)
  return {observations:pages.flatMap(p=>p.observations),sources:pages.flatMap(p=>p.sources??[]),error:err?.error,
    retryAt:Math.max(0,...pages.map(p=>p.retryAt??0))||undefined,refreshMetricIds:pages.flatMap(p=>p.refreshMetricIds??[]),
    refreshResourceMetrics:pages.flatMap(p=>p.refreshResourceMetrics??[])}
}
function endOfReport(at:string,date?:string){
  const current=instant(at,true)
  if(date===undefined)return current
  const start=instant(date+'T00:00:00Z',true),end=new Date(Date.parse(start)+day).toISOString()
  if(end>current)throw new ProviderError('invalid_timestamp')
  return Date.parse(start)>=Date.parse(current)-183*day?end:undefined
}
async function getReport(m:Manifest,c:Credentials,at:string,o:Options,a:Adapter,resourceId='account'):Promise<CollectionPage>{
  const source=a.source!
  try{
    const dated=a.history==='day'
    const requested=dated?endOfReport(at,o.date):at
    if(requested===undefined)return {observations:[],sources:[{id:source,status:'no_data'}]}
    const payload=await createProviderHttp(m,a,c,o.fetcher??fetch,undefined,requested).get()
    const receipt=instant(o.receivedAt?.()??at,true)
    const points=a.decode(object(payload),{manifest:m,asOf:dated?requested:receipt,resourceId,collectedAt:receipt})
    return {observations:observations({manifest:m,asOf:receipt,resourceId},points),sources:[{id:source,status:'available'}],
      ...(o.date===undefined&&a.refreshMetrics?{refreshMetricIds:a.refreshMetrics.map(k=>'mailersend.'+k)}:{})}
  }catch(cause){return failed(source,cause)}
}
export async function collectMailersendAccountReports(m:Manifest,c:Credentials,at:string,o:Options={}):Promise<CollectionPage>{
  validateCredentials(m,c)
  return merge(await Promise.all((o.date?[analyticsAdapter]:[quotaAdapter,accountAdapter,analyticsAdapter]).map(a=>getReport(m,c,at,o,a))))
}
function cursorParts(cursor?:string){
  if(cursor===undefined)return {page:1,total:undefined,offset:0,signature:undefined}
  const parts=/^([1-9]\d{0,4}):(0|[1-9]\d{0,5}):([02468])(?::([a-f0-9]{64}))?$/.exec(cursor)
  if(!parts)throw new ProviderError('unsupported_cursor')
  const page=Number(parts[1]),total=Number(parts[2]),offset=Number(parts[3])
  if((page-1)*pageSize+offset>=total||page===1&&offset===0||Boolean(offset)!==Boolean(parts[4]))throw new ProviderError('unsupported_cursor')
  return {page,total,offset,signature:parts[4]}
}
function linkPage(v:unknown,expected:number|null){
  if(expected===null)return v===null
  if(typeof v!=='string'||!URL.canParse(v))return false
  const link=new URL(v)
  const route=link.origin==='https://api.mailersend.com'&&link.pathname==='/v1/domains'||
    ['http://www.mailersend.io','https://www.mailersend.io'].includes(link.origin)&&link.pathname==='/api/v1/domains'
  return route&&!link.username&&!link.password&&!link.hash&&link.searchParams.getAll('page').length===1&&
    link.searchParams.get('page')===String(expected)&&[...link.searchParams].every(([k,v])=>k==='page'||k==='limit'&&v==='10'&&link.searchParams.getAll('limit').length===1)
}
function decodeInventory(payload:unknown,page:number,priorTotal?:number){
  const data=checked(payload,true),meta=checked(data.meta),links=object(data.links),rows=data.data
  if(!Array.isArray(rows))return invalid()
  const total=Number(integer(meta.total)),endPage=Math.max(1,Math.ceil(total/pageSize))
  if(!Number.isSafeInteger(total)||endPage>99999||priorTotal!==undefined&&priorTotal!==total||
    integer(meta.current_page)!==String(page)||integer(meta.per_page)!==String(pageSize)||integer(meta.last_page)!==String(endPage)||
    rows.length!==Math.min(pageSize,total-(page-1)*pageSize)||page>endPage)return invalid()
  const start=(page-1)*pageSize
  if(rows.length?integer(meta.from)!==String(start+1)||integer(meta.to)!==String(start+rows.length):meta.from!==null||meta.to!==null)return invalid()
  if(Object.keys(links).some(k=>!['first','last','prev','next'].includes(k))||!linkPage(links.first,1)||!linkPage(links.last,endPage)||
    !linkPage(links.prev,page===1?null:page-1)||!linkPage(links.next,page===endPage?null:page+1))return invalid()
  const seen=new Set<string>(),resources:CollectionResource[]=[],metrics:RawMetric[]=[]
  for(const raw of rows){
    const row=checked(raw),key=row.id
    if(typeof key!=='string'||!mailersendDomainId.test(key)||seen.has(key))return invalid()
    seen.add(key)
    const resourceId='domain/'+key,scope={resourceId}
    resources.push({id:resourceId,name:key})
    for(const [field,id] of [['is_verified','domain_verified'],['is_sending_paused','domain_sending_paused']] as const){
      if(row[field]==null)continue
      if(typeof row[field]!=='boolean')return invalid()
      metrics.push([id,row[field]?'1':'0',scope])
    }
    if(row.domain_stats!=null){const stats=checked(row.domain_stats)
      for(const key of ['total','queued','sent','rejected','delivered'])if(stats[key]!=null)
        metrics.push(['domain_stat_count',integer(stats[key]),{resourceId:resourceId+'/stat/'+key}])
    }
    if(row.not_queued_messages_count!=null)metrics.push(['domain_not_queued_messages',integer(row.not_queued_messages_count),scope])
  }
  return {total,endPage,resources,metrics}
}
type Inventory=CollectionPage&{resources:CollectionResource[];completedResourcePrefixes:string[];total?:number}
async function inventory(m:Manifest,c:Credentials,at:string,o:Options,partition:ReturnType<typeof cursorParts>):Promise<Inventory>{
  const {page,total:prior}=partition,source='mailersend-domains'
  try{
    const payload=await createProviderHttp(m,{path:'/v1/domains',auth:'bearer',mailersendRead:{page}},c,o.fetcher??fetch).get()
    const {total,endPage,resources,metrics}=decodeInventory(payload,page,prior),receipt=instant(o.receivedAt?.()??at,true)
    return {resources,total,observations:metrics.length?observations({manifest:m,resourceId:'account',asOf:receipt},metrics):[],
      nextCursor:page<endPage?[page+1,total,0].join(':'):undefined,completedResourcePrefixes:page===endPage?['domain/']:[],
      sources:[{id:source,status:resources.length?'available':'no_data'}]}
  }catch(cause){return {...failed(source,cause),resources:[],completedResourcePrefixes:[]}}
}
export function listMailersendResources(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,receivedAt?:()=>string){
  validateCredentials(m,c)
  const partition=cursorParts(cursor)
  if(partition.offset!==0)throw new ProviderError('unsupported_cursor')
  return inventory(m,c,at,{fetcher,receivedAt},partition)
}
export async function collectMailersendResourcePage(m:Manifest,c:Credentials,ids:readonly string[],at:string,o:Options={}):Promise<CollectionPage>{
  validateCredentials(m,c)
  if(ids.length>mailersendBatchSize||new Set(ids).size!==ids.length||ids.some(k=>!k.startsWith('domain/')||!mailersendDomainId.test(k.slice(7))))throw new ProviderError('unsupported_cursor')
  return merge(await Promise.all(ids.map(k=>getReport(m,c,at,o,{...analyticsAdapter,mailersendRead:{domainId:k.slice(7)},source:k+'/mailersend-domain-analytics'},k))))
}
export async function collectMailersendPage(m:Manifest,c:Credentials,at:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(m,c)
  if(endOfReport(at,date)===undefined)return {observations:[]}
  const part=cursorParts(cursor),o={date,receivedAt,fetcher}
  const [inv,account]=await Promise.all([inventory(m,c,at,o,part),cursor?Promise.resolve({observations:[]} as CollectionPage):collectMailersendAccountReports(m,c,at,o)])
  const split=part.offset+mailersendBatchSize<inv.resources.length
  let signature:string|undefined
  if(split||part.signature){
    const bytes=new TextEncoder().encode(JSON.stringify(inv.resources.map(r=>r.id)))
    signature=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')
    if(!inv.error&&part.signature&&part.signature!==signature)throw new ProviderError('invalid_response')
  }
  const chunk=inv.resources.slice(part.offset,part.offset+mailersendBatchSize)
  const details=await collectMailersendResourcePage(m,c,chunk.map(r=>r.id),at,o)
  const invPage=date||part.offset?{...inv,observations:[]}:inv
  const page=merge([account,invPage,details])
  const nextCursor=split?[part.page,inv.total!,part.offset+chunk.length,signature].join(':'):inv.nextCursor
  if(page.error&&!page.observations.length&&page.sources?.every(s=>s.status==='unavailable'))throw new ProviderError(page.error,page.retryAt,undefined,page.sources)
  return {...page,...(date?{}:{resources:chunk,completedResourcePrefixes:nextCursor?[]:inv.completedResourcePrefixes}),nextCursor}
}
