import {createProviderHttp,instant,object,previousUtcDay,ProviderError,validateCredentials,type CollectionPage,type CollectionSource,type Manifest} from '../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {observations} from '../src/observations.ts'
import {absentAccountMetrics,account,credits,invoices,logDay,pricing,templates} from './data.ts'
import {families} from './definition.ts'

const auth='pdfshift-report-read',creditPath='/v3/credits/usage'
type Family=keyof typeof families
type Report={family:Family;source:CollectionSource;at:string;points:RawMetric[];error?:ProviderError}
export const pdfshiftAdapter:Adapter={auth,path:creditPath,source:'pdfshift-credits',decode:credits}
export async function collectPdfshiftPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,fetcher:typeof fetch=fetch,
 date?:string,receivedAt?:()=>string):Promise<CollectionPage>{
 validateCredentials(manifest,credentials)
 asOf=instant(asOf,true)
 const latest=previousUtcDay(asOf).periodStart.slice(0,10),target=date??latest
 if(!/^\d{4}-\d{2}-\d{2}$/.test(target)||target>latest)throw new ProviderError('invalid_timestamp')
 instant(target+'T00:00:00Z',true)
 const clock=()=>instant(receivedAt?.()??asOf,true)
 const get=(path:string,opts:{pdfshiftDate?:string;pdfshiftCursor?:string}={})=>createProviderHttp(manifest,{auth,path,...opts},credentials,fetcher).get()
 async function read(family:Family,fn:()=>Promise<RawMetric[]>):Promise<Report>{
  const id='pdfshift-'+family
  try{
   const points=await fn()
   // The response clock can increase across concurrent sources. Each family keeps its own receipt.
   return {family,source:{id,status:points.length?'available':'no_data'},at:clock(),points}
  }catch(cause){
   const error=cause instanceof ProviderError?cause:new ProviderError('invalid_response')
   return {family,source:{id,status:'unavailable',error:error.code},at:asOf,points:[],error}
  }
 }
 let removedAccountKeys:string[]=[],completeInvoices=false,completeCatalog=false
 const reports=await Promise.all([
  ...(date===undefined?[read('credits',async()=>credits(await get(creditPath))),read('account',async()=>{
    const raw=await get('/v3/account'),points=account(raw)
    removedAccountKeys=absentAccountMetrics(raw)
    return points
   }),read('pricing',async()=>{
    const raw=await get('/v3/credits/pricing'),points=await pricing(raw),prices=object(raw).prices
    completeCatalog=Array.isArray(prices)&&points.length===prices.length*2
    return points
   }),read('invoices',async()=>{
    const raw=await get('/v3/invoices'),points=await invoices(raw,clock())
    completeInvoices=object(object(raw).invoices).has_more===false
    return points
   }),
   read('templates',async()=>templates(await get('/v3/templates')))]:[]),
  read('logs',async()=>logDay(target,(pdfshiftDate,pdfshiftCursor)=>get('/v3/logs',{pdfshiftDate,pdfshiftCursor})))
 ])
 const onlyPublic=reports.filter(r=>r.family!=='pricing').every(r=>r.error)
 const errors=reports.flatMap(r=>r.error?[r.error]:[]),error=errors.find(e=>e.code==='rate_limited')??errors.find(e=>e.code==='timeout'||e.code==='upstream_error')??errors[0]
 const retryAt=Math.max(0,...errors.map(e=>e.retryAt??0))||undefined
 if(onlyPublic&&error){
  const sources=reports.map(r=>r.family==='pricing'?{id:r.source.id,status:'unavailable' as const,error:error.code}:r.source)
  throw new ProviderError(error.code,retryAt,error.httpStatus,sources)
 }
 const ids=(keys:readonly string[])=>keys.map(k=>'pdfshift.'+k)
 const refreshResourceMetrics:NonNullable<CollectionPage['refreshResourceMetrics']>[number][]=[]
 if(date===undefined){
  if(completeCatalog)refreshResourceMetrics.push({resourceId:'plan',descendants:true,metricIds:ids(families.pricing)})
  if(completeInvoices)refreshResourceMetrics.push({resourceId:'invoice',descendants:true,metricIds:ids(['invoice_document'])})
  if(removedAccountKeys.length)refreshResourceMetrics.push({resourceId:'account',metricIds:ids(removedAccountKeys)})
 }
 return {sources:reports.map(r=>r.source),
  observations:reports.flatMap(r=>r.points.length?observations({manifest,asOf:r.at,resourceId:'account'},r.points):[]),
  ...(date===undefined?{refreshMetricIds:[],refreshResourceMetrics}:{}),...(error?{error:error.code}:{}),...(retryAt?{retryAt}:{})}
}
