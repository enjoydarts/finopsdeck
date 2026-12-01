import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Endpoint,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {balances,domainMetrics,domainPage,orderMetrics,tier,type DomainRow} from './data.ts'
import {dynadotSources as source,families} from './definition.ts'

const url=(command:string)=>'/api3.json?command='+command
export const dynadotAdapter:Adapter={auth:'dynadot-report-read',path:url('get_account_balance'),allowEmpty:true,source:source.balance,decode:balances}
// Dynadot provides a calendar date without its UTC offset; UTC−12 is the last zone to close.
export function dynadotReportingDate(asOf:string){return new Date(Date.parse(instant(asOf,true))-36*3_600_000).toISOString().slice(0,10)}
type Report={id:string;points:RawMetric[];at:string;error?:ProviderError}
const failed=(e:unknown)=>e instanceof ProviderError?e:new ProviderError('invalid_response')
function sameIds(a:DomainRow[],b:DomainRow[]){return a.length===b.length&&a.every((r,i)=>r.name===b[i]?.name)}
async function inventory(read:(index?:number)=>Promise<unknown>){
 const initial=domainPage(await read());if(!initial.length)return []
 const one=domainPage(await read(1)),seen=new Set<string>(),rows:DomainRow[]=[]
 function add(page:DomainRow[]){
  for(const r of page){if(seen.has(r.name))throw new ProviderError('invalid_response');seen.add(r.name);rows.push(r)}
 }
 add(initial)
 // The index origin is unspecified. Verify the unindexed first page against the indexed view before advancing.
 if(!sameIds(initial,one)){
  if(!sameIds(initial,domainPage(await read(0))))throw new ProviderError('invalid_response')
  if(!one.length)return rows
  add(one)
 }
 for(let index=2;index<=99;index++){
  const next=domainPage(await read(index));if(!next.length)return rows
  add(next)
 }
 throw new ProviderError('response_too_large')
}
export async function collectDynadotPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),latest=dynadotReportingDate(now),day=date??latest
 if(!/^\d{4}-\d\d-\d\d$/.test(day)||day>latest)throw new ProviderError('invalid_timestamp')
 instant(day+'T00:00:00Z',true)
 const clock=()=>instant(receivedAt?.()??now,true)
 let calls=0,lastStart=0,rateLimit:ProviderError|undefined
 async function read(command:string,options:Pick<Endpoint,'dynadotPage'|'dynadotDate'>={}){
  if(rateLimit)throw rateLimit
  if(calls>=12)throw new ProviderError('response_too_large')
  const gap=lastStart+1001-Date.now();if(gap>0)await new Promise(r=>setTimeout(r,gap))
  calls++;lastStart=Date.now()
  try{return await createProviderHttp(manifest,{path:url(command),auth:'dynadot-report-read',...options},credentials,fetcher,undefined,now).get()}
  catch(e){if(e instanceof ProviderError&&e.code==='rate_limited')rateLimit=e;throw e}
 }
 const reports:Report[]=[],resources:{id:string;name:string}[]=[]
 async function report(id:string,run:()=>Promise<RawMetric[]>){
  try{reports.push({id,points:await run(),at:clock()})}catch(e){reports.push({id,points:[],at:now,error:failed(e)})}
 }
 if(!date){await report(source.balance,async()=>balances(await read('get_account_balance')));await report(source.tier,async()=>tier(await read('tld_price')))}
 try{
  const data=orderMetrics(await read('order_list',{dynadotDate:day}),day),at=clock()
  reports.push({id:source.orders,points:data.points,at},{id:source.amounts,points:data.amounts,at,...(data.ambiguous?{error:new ProviderError('invalid_response')}:{})})
 }catch(e){for(const id of [source.orders,source.amounts])reports.push({id,points:[],at:now,error:failed(e)})}
 if(!date)await report(source.domains,async()=>{
  const rows=await inventory(index=>read('list_domain',index===undefined?{}:{dynadotPage:index}))
  const data=await domainMetrics(rows,clock());resources.push(...data.resources);return data.points
 })
 const failures=reports.flatMap(r=>r.error?[r.error]:[])
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
 const error=priority.map(code=>failures.find(e=>e.code===code)).find(Boolean)??failures[0]
 const sources:CollectionSource[]=reports.map(r=>r.error?{id:r.id,status:'unavailable',error:r.error.code}:{id:r.id,status:r.points.length?'available':'no_data'})
 const retryAt=Math.max(0,...failures.map(e=>e.retryAt??0))||undefined
 if(error&&reports.every(r=>r.error&&!r.points.length))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 const observed=reports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[])
 const completed=(id:string)=>reports.some(r=>r.id===id&&!r.error)
 const refreshed=!date?[...completed(source.balance)?families.balance:[],...completed(source.tier)?families.tier:[],...completed(source.domains)?families.domains:[]].map(([key])=>'dynadot.'+key):[]
 const orderRefresh=!date?observed.filter(o=>o.kind==='gauge'&&o.resourceId.startsWith('order/')).map(o=>({resourceId:o.resourceId,metricIds:[o.metricId]})):[]
 return {observations:observed,sources,...(refreshed.length?{refreshMetricIds:refreshed}:{}),...(orderRefresh.length?{refreshResourceMetrics:orderRefresh}:{}),
  ...(!date&&completed(source.domains)?{resources,completedResourcePrefixes:['domain/']}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
