import {createProviderHttp,instant,previousUtcDay,ProviderError,validateCredentials,
 type CollectionPage,type CollectionSource,type Endpoint,type Manifest,type ProviderErrorCode,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {chargeKeys,keyKeys,legacyKeys,movementKeys,settingsKeys,sources,usageKeys} from './definition.ts'
import {detail,digest,keyId,keyInventory,legacy,settings,wallet} from './data.ts'
import {ledger} from './ledger.ts'
import {keyTotal,modelUsage} from './analytics.ts'

export const aimlapiAdapter:Adapter={path:'/v2/billing',auth:'aimlapi-report-read',source:sources.wallet,decode:wallet}
const full=(keys:readonly string[])=>keys.map(k=>'aimlapi.'+k)
type Read={source:string;points:RawMetric[];at:string;keys?:readonly string[];refresh?:ResourceMetricRefresh[];error?:ProviderError}
function failure(cause:unknown){return cause instanceof ProviderError?cause:new ProviderError('invalid_response')}
const managedBatch=6
type Options=Pick<Endpoint,'aimlapiScope'|'aimlapiDate'|'aimlapiKeyPrefix'|'aimlapiLedger'>

function walletEvidence(billingAccountId:string|undefined,postingDate:string,points:CollectionPage['observations']):CollectionPage['aimlapiWalletEvidence']{
 if(!billingAccountId)return
 const accountPoint=(metric:string)=>points.find(p=>p.metricId==='aimlapi.'+metric&&p.resourceId==='account'&&
  p.coverage==='account'&&p.source==='api'&&p.quality==='actual'&&p.completeness==='complete')
 const balance=accountPoint('wallet_balance')
 if(balance?.currency!=='USD')return
 const debit=accountPoint('daily_reported_model_cost'),setting=accountPoint('auto_topup_enabled')
 return {billingAccountId,observedAt:balance.observedAt,postingDate,
  ...(debit?.costEvidence?.billingAccountId===billingAccountId&&debit.currency==='USD'&&debit.reportedDate===postingDate&&
   debit.periodEnd&&debit.periodEnd<=debit.observedAt?{debitObservedAt:debit.observedAt}:{}),
  ...(setting?{autoTopUpEnabled:setting.value==='1'}:{})}
}

export async function collectAimlapiPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const now=instant(asOf,true),history=date!==undefined,mode=history?'h':'s'
 const parts=cursor?.match(/^aiml:(\d{4}-\d\d-\d\d):([a-f0-9]{64}):(0|[1-9]\d{0,3}):(h|s)$/)
 if(cursor!==undefined&&(!parts||parts[4]!==mode||date&&parts[1]!==date))throw new ProviderError('unsupported_cursor')
 const day=date??parts?.[1]??previousUtcDay(now).periodStart.slice(0,10)
 if(!/^\d{4}-\d\d-\d\d$/.test(day)||instant(day+'T00:00:00Z',true)>=now.slice(0,10)+'T00:00:00.000Z')throw new ProviderError('invalid_timestamp')
 const http=(path:string,options:Options={})=>createProviderHttp(manifest,{path,auth:'aimlapi-report-read',...options},credentials,fetcher,undefined,now)
 const clock=()=>receivedAt?instant(receivedAt(),true):now
 const tasks:Promise<Read>[]=[],resources:NonNullable<CollectionPage['resources']>[number][]=[]
 let nextCursor:string|undefined,completedInventory=false,billingAccountId:string|undefined
 const add=(source:string,task:()=>Promise<RawMetric[]>,keys?:readonly string[],refresh?:ResourceMetricRefresh[])=>{
  tasks.push((async():Promise<Read>=>{
   try{return {source,points:await task(),at:clock(),keys,refresh}}
   catch(cause){return {source,points:[],at:source===sources.cost&&billingAccountId?clock():now,error:failure(cause)}}
  })())
 }
 const prefix=credentials.apiKey!.slice(0,8),primary=await keyId(prefix)
 const keyReport=(resourceId:string,other?:string)=>{
  const response=http('/v2/usage/detail',{aimlapiDate:day,...(other?{aimlapiScope:'management' as const,aimlapiKeyPrefix:other}:{})}).get()
  add(other?resourceId+'/'+sources.managed:sources.usage,async()=>keyTotal(await response,day,resourceId,other),undefined,
   [{resourceId,metricIds:full(usageKeys.slice(0,2))}])
  add(other?resourceId+'/'+sources.managedModels:sources.models,async()=>modelUsage(await response,day,resourceId,other),undefined,
   [{resourceId,descendants:true,metricIds:full(usageKeys.slice(2))}])
 }
 if(!cursor){
  const info=http('/v2/billing/detail').get().then(detail)
  if(!history){
   add(sources.wallet,async()=>{
    try{return (await info).balance}
    catch{return wallet(await http('/v2/billing').get())}
   },['wallet_balance'])
   add(sources.settings,async()=>settings((await info).settings),settingsKeys)
   add(sources.legacy,async()=>legacy(await http('/v1/billing/balance').get(),clock(),primary),undefined,[{resourceId:primary,metricIds:full(legacyKeys)}])
  }
  add(sources.cost,async()=>{
   const {id}=await info
   billingAccountId=id
   return ledger(http('/v2/billing/transactions',{aimlapiDate:day,aimlapiLedger:'model-charges'}),day,'model-charges',id)
  },chargeKeys)
  add(sources.movements,()=>ledger(http('/v2/billing/transactions',{aimlapiDate:day,aimlapiLedger:'movements'}),day,'movements'),movementKeys)
  keyReport(primary)
 }
 if(credentials.managementKey){
  try{
   const keys=await keyInventory(await http('/v1/keys',{aimlapiScope:'management'}).get(),prefix)
   const others=keys.filter(k=>k.prefix!==prefix)
   const stamp=await digest(JSON.stringify([mode,day,primary,keys.map(k=>k.id)]))
   const from=parts?Number(parts[3]):0
   if(parts&&(parts[2]!==stamp||from%managedBatch!==0||from>=others.length))throw new ProviderError('unsupported_cursor')
   if(!history&&!cursor){
    const points:RawMetric[]=[['visible_keys',String(keys.length)],...keys.flatMap(k=>k.points)]
    tasks.push(Promise.resolve({source:sources.keys,points,at:clock(),keys:['visible_keys',...keyKeys]}))
    resources.push(...keys.map(k=>({id:k.id,name:k.id.slice(4,16)})))
    completedInventory=true
   }
   // The first job reserves its request budget for the account ledger.
   const next=cursor?from+managedBatch:0
   if(cursor)for(const key of others.slice(from,next))keyReport(key.id,key.prefix)
   if(next<others.length)nextCursor=['aiml',day,stamp,next,mode].join(':')
  }catch(cause){
   if(cursor)throw failure(cause)
   tasks.push(Promise.resolve({source:sources.keys,points:[],at:now,error:failure(cause)}))
  }
 }else if(cursor)throw new ProviderError('unsupported_cursor')
 if(!history&&!cursor&&!completedInventory)resources.push({id:primary,name:primary.slice(4,16)})
 const results=await Promise.all(tasks)
 const charges=results.find(r=>r.source===sources.cost),movements=results.find(r=>r.source===sources.movements)
 if(charges&&!charges.error&&movements&&!movements.error){
  const modelCharges=movements.points.filter(([, ,details])=>details?.resourceId==='movement/charge/model_usage')
  const read=(points:RawMetric[],key:string)=>points.find(([id])=>id===key)?.[1]??'0'
  if(read(charges.points,'daily_reported_model_cost')!==read(modelCharges,'daily_wallet_movement_amount')||
    read(charges.points,'daily_model_charge_credits')!==read(modelCharges,'daily_wallet_movement_credits')||
    read(charges.points,'daily_model_charges')!==read(modelCharges,'daily_wallet_movements')){
   charges.error=new ProviderError('invalid_response')
   if(movements.at>charges.at)charges.at=movements.at
   charges.points=[]
  }
 }
 const errors=results.flatMap(r=>r.error?[r.error]:[])
 const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
 const error=priority.map(code=>errors.find(e=>e.code===code)).find(Boolean)??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 const statuses=new Map<string,CollectionSource>()
 for(const r of results){
  const status:CollectionSource=r.error?{id:r.source,status:'unavailable',error:r.error.code}:{id:r.source,status:r.points.length?'available':'no_data'}
  if(!statuses.has(r.source)||status.status==='unavailable'||statuses.get(r.source)?.status==='no_data')statuses.set(r.source,status)
 }
 const reported=[...statuses.values()]
 const ok=results.filter(r=>!r.error)
 const points=ok.flatMap(r=>r.points.length?observations({manifest,resourceId:'account',asOf:r.at},r.points):[])
 const evidence=walletEvidence(billingAccountId,day,points)
 let dayReceipt:CollectionPage['aimlapiModelCostDay']
 if(!manifest.synthetic&&billingAccountId&&charges&&charges.at.slice(0,10)>day){
  const debit=points.find(p=>p.metricId==='aimlapi.daily_reported_model_cost'&&p.costEvidence?.billingAccountId===billingAccountId&&
   p.reportedDate===day&&p.observedAt===charges.at)
  if(debit||charges.error?.code==='invalid_response')dayReceipt={
   billingAccountId,postingDate:day,observedAt:charges.at,status:debit?'complete':'invalid'
  }
 }
 if(error&&!dayReceipt&&results.every(r=>r.error))throw new ProviderError(error.code,retryAt,error.httpStatus,reported)
 return {sources:reported,observations:points,...(evidence?{aimlapiWalletEvidence:evidence}:{}),
  ...(dayReceipt?{aimlapiModelCostDay:dayReceipt}:{}),
  ...(!history?{refreshMetricIds:ok.flatMap(r=>full(r.keys??[])),refreshResourceMetrics:ok.flatMap(r=>r.refresh??[])}:{}),
  ...(resources.length?{resources}:{}),...(completedInventory?{completedResourcePrefixes:['key/']}:{}),
  ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),...(nextCursor?{nextCursor}:{})}
}
