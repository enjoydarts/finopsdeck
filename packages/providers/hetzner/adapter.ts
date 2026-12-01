import {createProviderHttp,instant,object,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type CollectionResource,
  type Manifest,type CollectionSource} from '../../plugin-sdk/src/index.ts'
import {hetznerFamilies,hetznerId,hetznerInventoryPrefixes,hetznerListPath,hetznerPageSize,pricingPath,type HetznerKind} from '../../plugin-sdk/src/hetzner.ts'
import {hetznerHistory,hetznerLoadBalancerHistory} from '../src/hetzner-history.ts'
import {observations} from '../src/observations.ts'
import type {RawMetric} from '../src/collectors.ts'
import {amount,bad,checked,confirmedCurrentKeys,current,id,pricing,report} from './data.ts'
export {hetznerInventoryPrefixes,hetznerPageSize}
export {hetznerServer} from './data.ts'
type Cred=Record<string,string>
type Options={date?:string;fetcher?:typeof fetch;receivedAt?:()=>string}
type ListPage=CollectionPage&{resources:CollectionResource[];completedResourcePrefixes:string[]}
const err=(e:unknown)=>e instanceof ProviderError?e:new ProviderError('upstream_error')
function failure(source:string,e:unknown):CollectionPage{
  const fault=err(e)
  return {observations:[],sources:[{id:source,status:'unavailable',error:fault.code}],error:fault.code,retryAt:fault.retryAt}
}
function merge(parts:CollectionPage[]):CollectionPage{
  const e=parts.find(p=>p.error==='rate_limited')??parts.find(p=>p.error==='timeout'||p.error==='upstream_error')??parts.find(p=>p.error)
  return {observations:parts.flatMap(p=>p.observations),sources:parts.flatMap(p=>p.sources??[]),...(e?{error:e.error}:{}),
    refreshResourceMetrics:parts.flatMap(p=>p.refreshResourceMetrics??[]),retryAt:Math.max(0,...parts.map(p=>p.retryAt??0))||undefined}
}
function creds(m:Manifest,credentials:Cred){
  if(m.id!=='hetzner')throw new ProviderError('invalid_manifest')
  validateCredentials(m,credentials)
  const {serverId:_,...account}=credentials
  return account
}
type State={kind:HetznerKind;page:number;last:string;total:string;live:number}
function first(kind:HetznerKind):State{return {kind,page:1,last:'0',total:'x',live:0}}
function encode(s:State){return [s.kind,s.page,s.last,s.total,s.live].join(':')}
function state(cursor?:string):State{
  if(cursor===undefined)return first('server')
  const m=/^([a-z-]+):([1-9]\d{0,5}):(0|[1-9]\d{0,15}):(x|0|[1-9]\d{0,8}):(0|[1-9]\d{0,8})$/.exec(cursor)
  const kind=hetznerFamilies.find(([k])=>k===m?.[1])?.[0]
  if(!m||!kind||Number(m[5])>(Number(m[2])-1)*hetznerPageSize||m[2]==='1'&&(m[3]!=='0'||m[4]!=='x'||m[5]!=='0')||
    m[2]!=='1'&&!hetznerId(m[3]!))throw new ProviderError('unsupported_cursor')
  return {kind,page:Number(m[2]),last:m[3]!,total:m[4]!,live:Number(m[5])}
}
function nextFamily(kind:HetznerKind){const next=hetznerFamilies[hetznerFamilies.findIndex(([k])=>k===kind)+1];return next?encode(first(next[0])):undefined}
function checkedList(raw:unknown,s:State,field:string){
  const r=checked(raw),meta=checked(r.meta),pg=checked(meta.pagination)
  if(Object.keys(r).some(k=>k!==field&&k!=='meta')||Object.keys(meta).some(k=>k!=='pagination')||
    Object.keys(pg).some(k=>!['page','per_page','previous_page','next_page','last_page','total_entries'].includes(k))||!Array.isArray(r[field]))return bad()
  const rows=r[field].map(report)
  const n=(k:string)=>pg[k]===null?null:Number(amount(pg[k],true))
  const at=n('page'),size=n('per_page'),prior=n('previous_page'),next=n('next_page'),end=n('last_page'),total=n('total_entries')
  if(at!==s.page||size!==hetznerPageSize||prior!==(s.page===1?null:s.page-1)||rows.length>size||
    next!==null&&(next!==s.page+1||rows.length!==size)||s.page>1&&!rows.length||
    end!==null&&(end<s.page&&!(s.page===1&&end===0&&!rows.length)||Boolean(next)!==(end>s.page))||
    total!==null&&(!Number.isSafeInteger(total)||rows.length!==Math.min(size,Math.max(0,total-(s.page-1)*size))||
      Boolean(next)!==(total>s.page*size)||end!==null&&end!==Math.ceil(total/size)&&!(total===0&&end===1))||
    s.page>1&&s.total!==(total===null?'x':String(total)))return bad()
  let last=s.last
  const resources:CollectionResource[]=[],active:Record<string,unknown>[]=[]
  for(const row of rows){
    const native=id(row.id)
    if(BigInt(native)<=BigInt(last))return bad()
    last=native
    if(s.kind==='backup'||s.kind==='snapshot'){
      if(row.type!==s.kind||!Object.hasOwn(row,'deleted'))return bad()
      if(row.deleted!==null){instant(row.deleted);continue}
    }
    const name=s.kind==='snapshot'||s.kind==='backup'||s.kind==='dns-zone'||s.kind==='certificate'||s.kind==='ssh-key'?native:row.name
    if(typeof name!=='string'||!name.trim()||name.length>256)return bad()
    resources.push({id:s.kind+'/'+native,name});active.push(row)
  }
  const live=s.live+resources.length
  return {resources,rows:active,live,terminal:next===null,nextCursor:next===null?nextFamily(s.kind):
    encode({kind:s.kind,page:next,last,total:total===null?'x':String(total),live})}
}
const priced:ReadonlySet<HetznerKind>=new Set(['server','load-balancer','volume','snapshot','primary-ip','floating-ip'])
async function list(m:Manifest,credentials:Cred,now:string,fetcher:typeof fetch,cursor:string|undefined,receivedAt:(()=>string)|undefined,snapshot:boolean):Promise<ListPage>{
  const account=creds(m,credentials),s=state(cursor),path=hetznerListPath(s.kind,s.page),source='hetzner-inventory/'+s.kind
  const clock=()=>instant(receivedAt?.()??now,true)
  const get=(path:string)=>createProviderHttp(m,{path,auth:'bearer'},account,fetcher,undefined,now).get()
  let inventory
  try{inventory=checkedList(await get(path),s,hetznerFamilies.find(([k])=>k===s.kind)![1])}
  catch(e){return {...failure(source,e),resources:[],completedResourcePrefixes:[],nextCursor:nextFamily(s.kind)}}
  const results:CollectionPage[]=[{observations:[],sources:[{id:source,status:inventory.resources.length?'available':'no_data'}]}]
  const emit=(resourceId:string,metric:RawMetric[])=>metric.length?observations({manifest:m,resourceId,asOf:clock()},metric):[]
  if(snapshot){
    if(inventory.terminal)results.push({observations:emit('inventory/'+s.kind,[['project_resource_count',String(inventory.live),{coverage:'resource'}]])})
    let prices:Record<string,unknown>|undefined
    const priceSource='hetzner-pricing/'+s.kind
    if(priced.has(s.kind)&&inventory.rows.length){
      try{prices=report(await get(pricingPath));report(prices.pricing)}
      catch(e){results.push(failure(priceSource,e))}
    }
    for(const [i,row] of inventory.rows.entries()){
      const key=inventory.resources[i]!.id
      for(const [suffix,decode] of [['configuration',()=>current(s.kind,row)],...(prices?[['pricing',()=>pricing(prices!,s.kind,row)] as const]:[])] as const){
        try{
          const raw=decode(),points=emit(key,raw)
          const confirmed=suffix==='configuration'?confirmedCurrentKeys(s.kind,row,raw):points.map(p=>p.metricId)
          results.push({observations:points,sources:[{id:key+'/hetzner-'+suffix,status:points.length?'available':'no_data'}],
            refreshResourceMetrics:confirmed.length?[{resourceId:key,metricIds:confirmed}]:undefined})
        }catch(e){results.push(failure(key+'/hetzner-'+suffix,e))}
      }
    }
  }
  return {...merge(results),resources:inventory.resources,nextCursor:inventory.nextCursor,completedResourcePrefixes:inventory.terminal?[s.kind+'/']:[]}
}
export function listHetznerResources(m:Manifest,credentials:Cred,now:string,fetcher:typeof fetch=fetch,cursor?:string,receivedAt?:()=>string){
  return list(m,credentials,now,fetcher,cursor,receivedAt,true)
}
export async function collectHetznerResourcePage(m:Manifest,credentials:Cred,ids:readonly string[],now:string,options:Options={}):Promise<CollectionPage>{
  const account=creds(m,credentials),observed=instant(now,true)
  if(ids.length>hetznerPageSize||new Set(ids).size!==ids.length||ids.some(key=>{
    const [kind,native,...more]=key.split('/');return more.length||!hetznerFamilies.some(([k])=>k===kind)||!native||!hetznerId(native)
  }))return bad()
  const end=options.date?new Date(Date.parse(instant(options.date+'T00:00:00Z',true))+86400000).toISOString():observed
  if(end>observed)throw new ProviderError('invalid_timestamp')
  const start=previousUtcDay(end).periodStart
  if(Date.parse(start)<Date.parse(observed)-30*86400000)return {observations:[]}
  const targets=ids.filter(r=>r.startsWith('server/')||r.startsWith('load-balancer/'))
  const read=async (key:string):Promise<CollectionPage>=>{
    const a=key.startsWith('server/')?hetznerHistory:hetznerLoadBalancerHistory,source=key+'/hetzner-sampled-metrics'
    try{
      const data=await createProviderHttp(m,a,{...account,serverId:key.split('/')[1]!},options.fetcher??fetch,undefined,end).get()
      const raw=a.decode(object(data),{manifest:m,resourceId:key,asOf:end})
      const pts=raw.length?observations({manifest:m,resourceId:key,asOf:instant(options.receivedAt?.()??observed,true)},raw):[]
      return {observations:pts,sources:[{id:source,status:pts.length?'available':'no_data'}]}
    }catch(e){return failure(source,e)}
  }
  const parts:CollectionPage[]=[]
  for(let i=0;i<targets.length;i+=3)parts.push(...await Promise.all(targets.slice(i,i+3).map(read)))
  return merge(parts)
}
export async function collectHetznerPage(m:Manifest,credentials:Cred,now:string,fetcher:typeof fetch=fetch,cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  const inventory=await list(m,credentials,now,fetcher,cursor,receivedAt,date===undefined)
  const measurements=await collectHetznerResourcePage(m,credentials,inventory.resources.map(r=>r.id),now,{date,fetcher,receivedAt})
  return {...inventory,...merge([inventory,measurements])}
}
