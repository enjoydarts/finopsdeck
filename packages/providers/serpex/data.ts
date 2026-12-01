import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError,type CollectionSource} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {serpexCounts,serpexSampleKeys,serpexSources as sources,type SerpexWindow} from './definition.ts'

export interface SerpexSection {source:CollectionSource;points:RawMetric[]}
function invalid():never{throw new ProviderError('invalid_response')}
function record(raw:unknown,allowed:readonly string[]){
 const row=object(raw)
 if(Object.keys(row).some(k=>!allowed.includes(k)))invalid()
 return row
}
function number(raw:unknown,count=true){
 if(!(raw instanceof JsonNumber))return invalid()
 const n=decimal(raw,count)
 if(n.startsWith('-'))invalid()
 return n
}
export function serpexEnvelope(raw:unknown,days:SerpexWindow){
 const row=record(raw,['organization_id','api_key','period_days','effective_days','credits','statistics','recent_requests'])
 const org=row.organization_id
 if(org!==undefined&&(typeof org!=='string'||org.length>256||!org.trim()))invalid()
 if(row.period_days!==undefined&&number(row.period_days)!==String(days)||number(row.effective_days)!==String(days))invalid()
 return {org,credits:row.credits,statistics:row.statistics,recent:row.recent_requests}
}
function section(id:string,fn:(partial:()=>void)=>RawMetric[]):SerpexSection{
 try{
  let incomplete=false
  const points=fn(()=>{incomplete=true})
  return {points,source:incomplete?{id,status:'unavailable',error:'invalid_response'}:{id,status:points.length?'available':'no_data'}}
 }catch(cause){
  if(!(cause instanceof ProviderError))throw cause
  return {points:[],source:{id,status:'unavailable',error:cause.code}}
 }
}
export function serpexCredits(raw:unknown){
 return section(sources.credits,partial=>{
  const row=record(raw,['balance','totalUsed']),points:RawMetric[]=[]
  for(const [field,key] of [['balance','remaining_credits'],['totalUsed','credits_used']] as const){
   try{points.push([key,number(row[field],false)])}catch(cause){if(!(cause instanceof ProviderError))throw cause;partial()}
  }
  return points
 })
}
export function serpexCountsSection(raw:unknown,days:SerpexWindow){
 return section(sources.usage(days),partial=>{
  const row=record(raw,[...serpexCounts.map(([k])=>k),'engineStats'])
  const values=serpexCounts.map(([field])=>{
   try{return number(row[field])}catch(cause){if(!(cause instanceof ProviderError))throw cause;partial();return undefined}
  })
  const [total,success,failed,noResults]=values.map(v=>v===undefined?undefined:BigInt(v))
  if(total!==undefined&&[success,failed,noResults].some(n=>n!==undefined&&n>total)||
   total!==undefined&&success!==undefined&&failed!==undefined&&success+failed!==total||
   success!==undefined&&noResults!==undefined&&noResults>success)invalid()
  const points:RawMetric[]=[]
  for(const [i,[,key]] of serpexCounts.entries())if(values[i]!==undefined)points.push([key+'_'+days+'d',values[i]])
  return points
 })
}
async function safeProduct(slug:string){
 if(slug==='search'||slug==='crawl')return 'product/'+slug
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('serpex/product/v1/'+slug))
 return 'product/hash-'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('')
}
export async function serpexProducts(raw:unknown,days:SerpexWindow):Promise<SerpexSection>{
 const id=sources.products(days)
 try{
  const stats=record(raw,[...serpexCounts.map(([k])=>k),'engineStats'])
  const total=BigInt(number(stats.totalRequests)),entries=Object.entries(object(stats.engineStats))
  if(entries.length>128)throw new ProviderError('response_too_large')
  let sum=0n
  const points:RawMetric[]=[]
  for(const [key,rawCount] of entries){
   if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(key))invalid()
   const value=number(rawCount)
   sum+=BigInt(value)
   points.push(['product_requests_'+days+'d',value,{resourceId:await safeProduct(key),coverage:'resource'}])
  }
  if(sum!==total)invalid()
  return {source:{id,status:points.length?'available':'no_data'},points}
 }catch(cause){
  if(!(cause instanceof ProviderError))throw cause
  return {source:{id,status:'unavailable',error:cause.code},points:[]}
 }
}
const sampleSignals=new Set(['error','errors','partial','ispartial','incomplete','isincomplete','istruncated','truncated',
 'pagination','hasmore','hasnextpage','next','nextpage','nextcursor','cursor','continuationtoken','links'])
function nanos(raw:unknown){
 const ms=Date.parse(instant(raw))
 const fraction=/\.(\d{1,9})/.exec(String(raw))?.[1]??''
 return BigInt(ms)*1_000_000n+BigInt(fraction.padEnd(9,'0').slice(3))
}
export function serpexSample(raw:unknown,org:string|undefined,total:string|undefined,days:SerpexWindow,asOf:string,receipt:string){
 let sampleOrg=org
 const result=section(sources.sample,partial=>{
  if(!Array.isArray(raw)||raw.length>10)invalid()
  if(total!==undefined&&BigInt(total)<BigInt(raw.length))invalid()
  const rows=raw.map(item=>object(item)),ids=new Set<string>()
  const earliest=nanos(asOf)-BigInt(days)*86_400_000_000_000n,latest=nanos(receipt)
  let previous=latest
  for(const r of rows){
   if(Object.keys(r).some(k=>sampleSignals.has(k.replace(/[_-]/g,'').toLowerCase())))invalid()
   if(r.organizationId!==undefined){
    if(typeof r.organizationId!=='string'||!r.organizationId.trim()||r.organizationId.length>256||
     sampleOrg!==undefined&&sampleOrg!==r.organizationId)invalid()
    sampleOrg=r.organizationId
   }
   if(r.createdAt!==undefined){
    const when=nanos(r.createdAt)
    if(when>previous||when<earliest)invalid()
    previous=when
   }
   if(r.id!==undefined){const id=number(r.id);if(ids.has(id))invalid();ids.add(id)}
  }
  const details={resourceId:'sample/recent-requests',coverage:'resource' as const}
  const points:RawMetric[]=[[serpexSampleKeys[0],String(rows.length),details]]
  for(const [field,key] of [['fromCache',serpexSampleKeys[1]],['contentRequested',serpexSampleKeys[2]]] as const){
   if(rows.every(r=>typeof r[field]==='boolean'))points.push([key,String(rows.filter(r=>r[field]===true).length),details])
   else partial()
  }
  if(rows.some(r=>r.responseTime!==undefined)){
   try{
    let max='0'
    for(const r of rows){
     const ms=number(r.responseTime,false)
     if(combineDecimals(max,ms,'subtract').startsWith('-'))max=ms
    }
    points.push([serpexSampleKeys[3],max,details])
   }catch(cause){if(!(cause instanceof ProviderError))throw cause;partial()}
  }
  return points
 })
 return {...result,sampleOrg}
}
