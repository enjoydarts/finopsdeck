import {createProviderHttp,instant,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type Manifest,type ProviderErrorCode} from '../../plugin-sdk/src/index.ts'
import {hanzoRoutes} from '../../plugin-sdk/src/hanzo.ts'
import {observations,type Adapter,type RawMetric} from '../src/collectors.ts'
import {bad,capKeys,caps,subKeys,subscriptions,chargeKeys,charged,credit,grantKeys,grants,invoiceFields,invoicePage,invoices,invoiceStates,llm,llmFields,routed,routingFields,wallet,walletFields} from './data.ts'

const keys=(fields:readonly(readonly[string,string])[])=>fields.map(([,key])=>key)
export const hanzoBalance:Adapter={path:hanzoRoutes.wallet,auth:'bearer',source:'hanzo-wallet',decode:wallet,refreshMetrics:keys(walletFields)}
export async function collectHanzoPage(manifest:Manifest,credentials:Record<string,string>,now:string,fetcher:typeof fetch=fetch,
  date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
  validateCredentials(manifest,credentials)
  const reference=instant(now,true),clock=()=>receivedAt?instant(receivedAt(),true):reference
  let windowAsOf=reference
  if(date!==undefined){
    if(!/^\d{4}-\d\d-\d\d$/.test(date))throw new ProviderError('invalid_timestamp')
    windowAsOf=new Date(Date.parse(instant(date+'T00:00:00Z',true))+86_400_000).toISOString()
    if(windowAsOf>reference)throw new ProviderError('invalid_timestamp')
  }
  const period=previousUtcDay(windowAsOf)
  const client=(path:string)=>createProviderHttp(manifest,{path,auth:'bearer'},credentials,fetcher,undefined,windowAsOf)
  const tasks:Promise<CollectionPage>[]=[]
  function capture(source:string,metrics:readonly string[],read:()=>Promise<RawMetric[]>){
    tasks.push((async():Promise<CollectionPage>=>{
      try{
        const raw=await read()
        return {observations:raw.length?observations({manifest,resourceId:'account',asOf:clock()},raw):[],
          sources:[{id:source,status:raw.length?'available':'no_data'}],...(date===undefined?{refreshMetricIds:metrics.map(k=>'hanzo.'+k)}:{})}
      }catch(cause){
        const error=cause instanceof ProviderError?cause:bad()
        return {observations:[],sources:[{id:source,status:'unavailable',error:error.code}],error:error.code,retryAt:error.retryAt}
      }
    })())
  }
  if(date===undefined)capture('hanzo-wallet',keys(walletFields),async()=>wallet(await client(hanzoRoutes.wallet).get()))
  capture('hanzo-charged-usage',chargeKeys,async()=>charged(await client(hanzoRoutes.usage).get(),period,clock()))
  capture('hanzo-llm-day',keys(llmFields),async()=>llm(await client(hanzoRoutes.llm).get(),period))
  if(date===undefined){
    capture('hanzo-spend-caps',capKeys,async()=>caps(await client(hanzoRoutes.caps).get(),clock()))
    capture('hanzo-subscriptions',subKeys,async()=>subscriptions(await client(hanzoRoutes.subscriptions).get()))
    capture('hanzo-routed-accounts',keys(routingFields),async()=>routed(await client(hanzoRoutes.routed).get()))
    capture('hanzo-credit-balance',['spendable_credit_balance'],async()=>credit(await client(hanzoRoutes.credit).get()))
    capture('hanzo-credit-grants',grantKeys,async()=>grants(await client(hanzoRoutes.grants).get()))
    capture('hanzo-invoices',[...keys(invoiceFields),...invoiceStates.map(s=>'invoice_status_'+s)],async()=>{
      const http=client(hanzoRoutes.invoices),rows:unknown[]=[]
      let cursor:string|undefined,page=0
      do{
        const next=invoicePage(await http.get(cursor),++page)
        rows.push(...next.rows)
        cursor=next.cursor
      }while(cursor)
      return invoices(rows,clock())
    })
  }
  const results=await Promise.all(tasks),sources=results.flatMap(r=>r.sources??[])
  const priority:ProviderErrorCode[]=['rate_limited','timeout','upstream_error','response_too_large','unauthorized','invalid_response']
  const error=priority.find(code=>results.some(r=>r.error===code))??results.find(r=>r.error)?.error
  const retryAt=Math.max(0,...results.map(r=>r.retryAt??0))||undefined
  if(sources.every(s=>s.status==='unavailable'))throw new ProviderError(error??'invalid_response',retryAt,undefined,sources)
  return {observations:results.flatMap(r=>r.observations),sources,...(date===undefined?{refreshMetricIds:results.flatMap(r=>r.refreshMetricIds??[])}:{}),
    ...(error?{error}:{}),...(retryAt?{retryAt}:{})}
}
