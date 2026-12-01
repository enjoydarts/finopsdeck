import {createProviderHttp,currency,instant,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,
 type Endpoint,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {nameSiloBalance,nameSiloCredits,nameSiloDomains,nameSiloExpirations,nameSiloOrders,nameSiloOrderTotals,
 nameSiloPortfolios,type NameSiloOrder} from './data.ts'

const base='/apibatch/',batchSize=5
export const nameSiloAdapter:Adapter={path:base+'getAccountBalance',auth:'namesilo-report-read',source:'namesilo-balance',
 decode:nameSiloBalance}
export function nameSiloReportingDate(asOf:string){
 return new Date(Date.parse(instant(asOf,true))-36*3600000).toISOString().slice(0,10)
}
async function digest(orders:NameSiloOrder[],day:string,history:boolean,code?:string){
 const encoded=new TextEncoder().encode(JSON.stringify([day,history,code??'',orders]))
 const hash=await crypto.subtle.digest('SHA-256',encoded)
 return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
}
export async function collectNameSiloPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string,cursor?:string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 const code=credentials.orderCurrency?currency(credentials.orderCurrency):undefined
 at=instant(at,true)
 const latest=nameSiloReportingDate(at),clock=()=>instant(receivedAt?.()??at,true)
 const token=cursor===undefined?undefined:/^namesilo:(\d{4}-\d{2}-\d{2}):([a-f0-9]{64}):([1-9]\d{0,5})$/.exec(cursor)
 if(cursor!==undefined&&!token)throw new ProviderError('unsupported_cursor')
 const day=date??token?.[1]??latest,from=Number(token?.[3]??0)
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day)||instant(day+'T00:00:00Z',true).slice(0,10)!==day||day>latest)
  throw new ProviderError('invalid_timestamp')
 if(token&&(day!==token[1]||from%batchSize))throw new ProviderError('unsupported_cursor')
 const sources:CollectionSource[]=[],failures:ProviderError[]=[],points:RawMetric[]=[]
 const refresh:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
 const refreshedAccount:string[]=[]
 const currentKeys:Record<string,string[]>={'namesilo-balance':['account_balance'],'namesilo-domains':['active_domains'],
  'namesilo-portfolios':['active_portfolios'],'namesilo-expirations':['expiring_domains_100_days'],
  'namesilo-orders':['daily_order_count','daily_gross_order_amount']}
 const get=(op:string,opts:Partial<Pick<Endpoint,'nameSiloDate'|'nameSiloOrderId'|'nameSiloPage'>>={})=>
  createProviderHttp(manifest,{path:base+op,auth:'namesilo-report-read',...opts},credentials,fetcher).get()
 async function read(id:string,fn:()=>Promise<RawMetric[]>,validatedContinuation=false){
  try{
   const limited=failures.find(f=>f.code==='rate_limited')
   if(limited)throw limited
   const p=await fn()
   sources.push({id,status:p.length||validatedContinuation?'available':'no_data'})
   points.push(...p)
   if(!date&&!validatedContinuation){
    const resource=id.endsWith('/namesilo-order-details')?id.slice(0,-'/namesilo-order-details'.length):undefined
    const ids=currentKeys[id]?.map(key=>'namesilo.'+key)
    if(ids){
     refreshedAccount.push(...ids)
     refresh.push({resourceId:'account',metricIds:ids})
    }
    if(resource)refresh.push({resourceId:resource,metricIds:['namesilo.order_reported_credit_amount','namesilo.order_reported_credit_line_count']})
   }
  }catch(e){
   if(e instanceof ProviderError&&e.code==='unsupported_cursor')throw e
   const error=e instanceof ProviderError?e:new ProviderError('invalid_response')
   failures.push(error)
   sources.push({id,status:'unavailable',error:error.code})
  }
 }
 if(!date&&!token){
  await read('namesilo-balance',async()=>nameSiloBalance(await get('getAccountBalance')))
  await read('namesilo-domains',async()=>nameSiloDomains(await get('listDomains',{nameSiloPage:1})))
  await read('namesilo-portfolios',async()=>nameSiloPortfolios(await get('portfolioList')))
  await read('namesilo-expirations',async()=>nameSiloExpirations(await get('countExpiringDomains')))
 }
 let orders:NameSiloOrder[]|undefined,signature:string|undefined
 await read('namesilo-orders',async()=>{
  const list=nameSiloOrders(await get('listOrders',{nameSiloDate:day}),day)
  if(list.length>batchSize)signature=await digest(list,day,date!==undefined,code)
  if(token&&(token[2]!==signature||from>=list.length))throw new ProviderError('unsupported_cursor')
  const totals=nameSiloOrderTotals(list,day,code)
  orders=list
  return token?[]:totals
 },Boolean(token))
 if(orders){
  if(!orders.length)sources.push({id:'namesilo-order-details',status:'no_data'})
  for(const order of orders.slice(from,from+batchSize)){
   await read('order/'+order.id+'/namesilo-order-details',async()=>
    nameSiloCredits(await get('orderDetails',{nameSiloOrderId:order.id}),order,code,clock()))
  }
 }
 const retryAt=Math.max(0,...failures.map(f=>f.retryAt??0))||undefined
 const error=['rate_limited','timeout','upstream_error','response_too_large','invalid_response'].map(c=>failures.find(e=>e.code===c)).find(Boolean)??failures[0]
 if(error&&sources.every(s=>s.status==='unavailable'))throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 const more=orders&&orders.length>from+batchSize
 return {observations:points.length?observations({manifest,resourceId:'account',asOf:clock()},points):[],sources,
  ...(refreshedAccount.length?{refreshMetricIds:refreshedAccount}:{}),...(refresh.length?{refreshResourceMetrics:refresh}:{}),
  ...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{}),...(more?{nextCursor:'namesilo:'+day+':'+signature+':'+(from+batchSize)}:{})}
}
