import {createProviderHttp,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import {moonshotAdminKey,moonshotDailyPeriod,moonshotHistoryFloor,moonshotOrgId,moonshotReportingDay,moonshotUsageMaxPages,moonshotUsagePageSize,type MoonshotRead} from '../../plugin-sdk/src/ai-account-reads.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {counters,projectCaps} from './definition.ts'
import {accountBalance,aggregate,bucket,dailyBill,inferenceBalance,invalid,orgId,productBill,projects,rates,report,type Period} from './data.ts'

const routes={
 balance:'/v1/users/me/balance',organization:'/v1/admin/organizations',account:'/v1/admin/organizations/account',
 'daily-bills':'/v1/admin/organizations/billings/daily_bills','product-bills':'/v1/admin/organizations/billings/product_bills',usage:'/v1/admin/organizations/usage/completions',
 rates:'/v1/admin/organizations/rate_limits',projects:'/v1/admin/organizations/projects'
} as const
export const moonshotBalanceAdapter:Adapter={
 path:routes.balance,auth:'bearer',moonshotRead:'balance',source:'moonshot-inference-balance',
 decode(payload,ctx){
  if(ctx.billingCurrency!=='USD'&&ctx.billingCurrency!=='CNY')invalid()
  return inferenceBalance(payload,ctx.billingCurrency==='CNY'?'china':'global')
 }
}
function terminalEnvelope(body:unknown,paged=false){
 const r=report(body)
 if(Object.keys(r).some(key=>!['data','has_more','next'].includes(key))||!Array.isArray(r.data)||typeof r.has_more!=='boolean')invalid()
 const next=r.next
 if(r.has_more){
  if(!paged||!r.data.length||typeof next!=='string'||!/^[!-~]{1,2048}$/.test(next))invalid()
 }else if(next!==null)invalid()
 return {data:r.data,next:r.has_more?next as string:undefined}
}
async function paged(http:ReturnType<typeof createProviderHttp>,consume:(row:unknown)=>void){
 const cursors=new Set<string>()
 let cursor:string|undefined
 for(let page=0;page<moonshotUsageMaxPages;page++){
  const {data,next}=terminalEnvelope(await http.get(cursor),true)
  if(data.length>moonshotUsagePageSize)invalid()
  for(const row of data)consume(row)
  if(!next)return
  if(cursors.has(next))invalid()
  cursors.add(next)
  cursor=next
 }
 throw new ProviderError('response_too_large')
}
async function usage(http:ReturnType<typeof createProviderHttp>,w:Period):Promise<RawMetric[]>{
 const rows:ReturnType<typeof bucket>[]=[],keys=new Set<string>()
 await paged(http,it=>{
  const row=bucket(it,w),key=JSON.stringify([row.project,row.model,row.key])
  if(keys.has(key))invalid()
  keys.add(key);rows.push(row)
 })
 return aggregate(rows,w)
}
async function productBills(http:ReturnType<typeof createProviderHttp>,w:Period,currency:string):Promise<RawMetric[]>{
 const resources=new Set<string>(),points:RawMetric[]=[]
 await paged(http,it=>{
  const row=productBill(it,w,currency)
  if(resources.has(row.resourceId))invalid()
  resources.add(row.resourceId);points.push(...row.points)
 })
 return points
}
export async function collectMoonshotPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
 cursor?:string,date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
 validateCredentials(manifest,credentials)
 at=instant(at,true)
 const clock=()=>instant(receivedAt?.()??at,true)
 const china=credentials.region==='china',region=china?'china':'global',currency=china?'CNY':'USD'
 const admin=moonshotAdminKey(credentials.apiKey)
 if(date!==undefined){
  if(!admin)return {observations:[]}
  if(moonshotReportingDay(date).readyAt>at)throw new ProviderError('invalid_timestamp')
  if(date<moonshotHistoryFloor(Date.parse(at)))return {observations:[]}
 }
 const asOf=date===undefined?at:moonshotReportingDay(date).readyAt,w=moonshotDailyPeriod(asOf)
 function get(type:MoonshotRead){
  return createProviderHttp(manifest,{auth:'bearer',path:routes[type],moonshotRead:type,...(type==='usage'||type==='product-bills'?{pageParameter:'cursor' as const}:{})},
   credentials,fetcher,undefined,asOf)
 }
 if(!admin){
  const points=inferenceBalance(await get('balance').get(),region)
  return {observations:observations({manifest,resourceId:'account',asOf:clock()},points),sources:[{id:'moonshot-inference-balance',status:'available'}],
   refreshMetricIds:points.map(([key])=>'moonshot.'+key)}
 }
 type Result={points:RawMetric[];source:CollectionSource;failure?:ProviderError}
 async function collect(source:string,read:()=>Promise<RawMetric[]>):Promise<Result>{
  try{
   const points=await read()
   return {points,source:{id:source,status:points.length?'available':'no_data'}}
  }catch(e){
   const failure=e instanceof ProviderError?e:new ProviderError('invalid_response')
   return {points:[],source:{id:source,status:'unavailable',error:failure.code},failure}
  }
 }
 let organization:string|undefined
 const identity=await collect('moonshot-admin-organization',async()=>{
  const id=orgId(await get('organization').get())
  if(!moonshotOrgId.test(id))invalid()
  // Keep the identity internal to this collection. It binds account cost evidence to the same verified grant.
  organization=region+'/'+id
  return []
 })
 const organizationSource=identity.failure?identity.source:{id:'moonshot-admin-organization',status:'available' as const}
 const tasks=[
  collect('moonshot-admin-daily-bills',async()=>{
   const {data}=terminalEnvelope(await get('daily-bills').get())
   if(data.length>1)invalid()
   return data.length?dailyBill(data[0],w,currency,organization):[]
  }),
  collect('moonshot-admin-product-bills',()=>productBills(get('product-bills'),w,currency)),
  collect('moonshot-admin-usage',()=>usage(get('usage'),w))
 ]
 if(date===undefined){
  tasks.push(collect('moonshot-admin-account',async()=>accountBalance(await get('account').get(),currency)),
   collect('moonshot-admin-rate-limits',async()=>rates(await get('rates').get())),
   collect('moonshot-admin-projects',async()=>projects(await get('projects').get(),currency)))
 }
 const result=await Promise.all(tasks)
 const failures=[identity,...result].flatMap(r=>r.failure?[r.failure]:[])
 const error=['rate_limited','timeout','upstream_error','response_too_large','invalid_response','unauthorized'].map(code=>failures.find(f=>f.code===code)).find(Boolean)??failures[0]
 const retryAt=Math.max(0,...failures.map(f=>f.retryAt??0))||undefined
 const sources=[organizationSource,...result.map(r=>r.source)]
 if(sources.every(s=>s.status==='unavailable'))throw new ProviderError(error?.code??'invalid_response',retryAt,error?.httpStatus,sources)
 const observationsAt=clock()
 const readings=result.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:observationsAt},r.points):[])
 const page:CollectionPage={observations:readings,sources,
  ...(organization?{moonshotBillingEvidence:{billingAccountId:organization,currency,reportedDate:w.reportedDate}}:{}),
  ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
 if(date!==undefined)return page
 const confirmed=(id:string)=>result.some(r=>r.source.id===id&&!r.failure)
 const keys:string[]=[]
 if(confirmed('moonshot-admin-daily-bills'))keys.push('daily_billed_fee','daily_recharge_deduction','daily_voucher_deduction')
 if(confirmed('moonshot-admin-account'))keys.push('admin_available_balance','cumulative_consumption','cumulative_recharges','cumulative_vouchers')
 if(confirmed('moonshot-admin-rate-limits'))keys.push('max_concurrency','max_requests_per_minute','max_token_per_minute','max_token_per_day')
 const refresh:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
 if(confirmed('moonshot-admin-product-bills'))refresh.push({resourceId:'product',descendants:true,
  metricIds:['daily_product_fee','daily_product_recharge_deduction','daily_product_voucher_deduction'].map(id=>'moonshot.'+id)})
 if(confirmed('moonshot-admin-usage')){
  keys.push(...counters.map(([,field])=>'daily_'+field))
  refresh.push({resourceId:'project',descendants:true,metricIds:counters.flatMap(([,field])=>
   ['moonshot.project_daily_'+field,'moonshot.project_model_daily_'+field])})
 }
 if(confirmed('moonshot-admin-projects'))refresh.push({resourceId:'project',descendants:true,
  metricIds:projectCaps.map(period=>'moonshot.project_'+period+'_spend_limit')})
 return {...page,...(keys.length?{refreshMetricIds:keys.map(key=>'moonshot.'+key)}:{}),
  ...(refresh.length?{refreshResourceMetrics:refresh}:{})}
}
