import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {families} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function record(raw:unknown,keys:readonly string[]){
 const r=object(raw)
 if(Object.keys(r).some(k=>!keys.includes(k)))invalid()
 return r
}
function value(raw:unknown,name:string){
 const r=record(raw,['success',name]);if(r.success!==true)invalid()
 return r[name]
}
function natural(raw:unknown,max=2147483647n){
 if(!(raw instanceof JsonNumber)||!/^\d{1,19}$/.test(raw.source)||BigInt(raw.source)>max)return invalid()
 return raw.source
}
function epoch(raw:unknown){
 const ms=Number(natural(raw,8640000000000000n))
 if(!Number.isSafeInteger(ms)||ms<1e12)return invalid()
 return new Date(ms).toISOString()
}
function boundedText(raw:unknown){if(typeof raw!=='string'||!raw.length||raw.length>512)return invalid();return raw}
async function digest(value:string){
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
 return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
}
export function credits(raw:unknown):RawMetric[]{
 const r=record(value(raw,'credits'),['used','base','total','remaining']),points:RawMetric[]=[]
 for(const [i,k] of ['used','base','total','remaining'].entries())if(r[k]!=null)points.push([families.credits[i]!,natural(r[k])])
 if(!points.length)invalid()
 return points
}
export function account(raw:unknown):RawMetric[]{
 const r=record(value(raw,'account'),['name','firstname','email','created','company_name','company_details','company_vat','country','renew_date',
  'avatar','billing_email','plan','hard_limit','subscription_ends_at']),points:RawMetric[]=[]
 if(!['plan','hard_limit','renew_date','subscription_ends_at'].some(k=>Object.hasOwn(r,k)))invalid()
 if(r.plan!=null){
  const plan=record(r.plan,['display','name','credits','price','yearly','overage'])
  if(plan.credits!=null)points.push(['plan_credits',natural(plan.credits)])
  if(plan.yearly!=null){if(typeof plan.yearly!=='boolean')invalid();points.push(['plan_yearly',plan.yearly?'1':'0'])}
 }
 if(r.hard_limit!=null)points.push(['hard_credit_limit',natural(r.hard_limit)])
 return points
}
// The account response distinguishes explicit removals from fields the caller could not read.
export function absentAccountMetrics(raw:unknown){
 const r=object(object(raw).account),removed:string[]=[]
 if(r.plan===null)removed.push('plan_credits','plan_yearly')
 else if(r.plan!=null){
  const p=object(r.plan)
  if(p.credits===null)removed.push('plan_credits')
  if(p.yearly===null)removed.push('plan_yearly')
 }
 if(r.hard_limit===null)removed.push('hard_credit_limit')
 return removed
}
// Public plan identifiers from PDFShift's anonymous catalog. Custom identifiers may contain customer names.
const standard=new Set('shift05 intermediate_monthly intermediate_yearly shift5k shift25k shift50k shift100k shift250k shift500k shift1m'.split(' '))
export async function pricing(raw:unknown):Promise<RawMetric[]>{
 const rows=value(raw,'prices'),points:RawMetric[]=[],seen=new Set<string>()
 if(!Array.isArray(rows)||rows.length>256)invalid()
 for(const item of rows){
  const r=record(item,['display','name','credits','price','yearly','overage','position']),name=boundedText(r.name)
  if(typeof r.yearly!=='boolean')invalid()
  const key=standard.has(name)||name.endsWith('_yearly')&&standard.has(name.slice(0,-7))?name:'custom-'+await digest(name)
  const resourceId='plan/'+(r.yearly?'yearly':'monthly')+'/'+key
  if(seen.has(resourceId)||r.price==null&&r.credits==null)invalid()
  seen.add(resourceId)
  if(r.credits!=null)points.push(['catalog_plan_credits',natural(r.credits),{resourceId}])
  if(r.price!=null)points.push(['catalog_period_price',natural(r.price),{resourceId,currency:'USD'}])
 }
 return points
}
function page(raw:unknown,field:string){
 const r=record(value(raw,field),['has_more','data','limit','page','total'])
 if(typeof r.has_more!=='boolean'||!Array.isArray(r.data))invalid()
 const limit=Number(natural(r.limit)),index=Number(natural(r.page)),total=Number(natural(r.total))
 if(limit<1||r.data.length>limit||r.data.length>total)invalid()
 return {rows:r.data,more:r.has_more,limit,index,total}
}
function firstPage(raw:unknown,field:string){
 const p=page(raw,field)
 if(p.index!==0||p.rows.length>1000||p.more!==(p.total>p.rows.length)||p.more&&p.rows.length===0)invalid()
 return p
}
export function templates(raw:unknown):RawMetric[]{
 const p=firstPage(raw,'templates'),slugs=new Set<string>()
 for(const item of p.rows){
  const r=record(item,['name','slug','created']),slug=boundedText(r.slug)
  if(slugs.has(slug))invalid();slugs.add(slug)
 }
 return [['template_count',String(p.total)]]
}
export async function invoices(raw:unknown,asOf:string):Promise<RawMetric[]>{
 const p=firstPage(raw,'invoices'),seen=new Set<string>(),points:RawMetric[]=[['invoice_count',String(p.total)]]
 for(const item of p.rows){
  const r=record(item,['created','amount','reference','download_url']),ref=boundedText(r.reference),created=epoch(r.created)
  if(Date.parse(created)>Date.parse(asOf)||seen.has(ref))invalid()
  if(r.amount!=null){if(!(r.amount instanceof JsonNumber))invalid();decimal(r.amount)}
  seen.add(ref)
  const id=/^PS\d{6}-\d{1,18}$/.test(ref)?ref:await digest(ref)
  points.push(['invoice_document','1',{resourceId:'invoice/'+id,providerUpdatedAt:created,reportedDate:created.slice(0,10)}])
 }
 return points
}
type LogRead=(date:string,cursor?:string)=>Promise<unknown>
export async function logDay(day:string,read:LogRead):Promise<RawMetric[]>{
 const periodStart=instant(day+'T00:00:00Z',true),start=Date.parse(periodStart),end=start+86400000,periodEnd=new Date(end).toISOString()
 const seen=new Set<string>(),requestIds=new Set<string>(),counts=[0n,0n,0n,0n],complete=[true,true,true,true]
 const output=Array.from({length:4},()=>({sum:0n,measured:false,complete:true}))
 let cursor:string|undefined,nativeTotal:number|undefined,previousTime=end,older=false,done=false
 for(let requests=0;requests<5;requests++){
  const p=page(await read(day,cursor),'logs')
  if(p.limit!==100||!p.rows.length&&p.more||requests===0&&p.index!==0)invalid()
  if(nativeTotal===undefined)nativeTotal=p.total
  // Cursor-based APIs may expose the total relative to the cursor or the original filter.
  if(p.total!==nativeTotal&&p.total!==nativeTotal-seen.size)invalid()
  for(const item of p.rows){
   const r=record(item,['id','duration','executed','credits','sandbox','filesize','error','code','user_agent','request_id','query'])
   const id=natural(r.id,9223372036854775807n),executed=Date.parse(epoch(r.executed))
   if(id==='0'||seen.has(id)||executed>=end||executed>previousTime)invalid()
   if(r.request_id!=null){
    const requestId=boundedText(r.request_id)
    if(requestIds.has(requestId))invalid()
    requestIds.add(requestId)
   }
   seen.add(id);cursor=id;previousTime=executed
   if(executed<start){older=true;continue}
   counts[0]!++
   if(typeof r.sandbox==='boolean'){
    if(r.sandbox)counts[1]!++
    else if(r.credits!=null)counts[3]!+=BigInt(natural(r.credits))
    else complete[3]=false
   }else if(r.sandbox==null){complete[1]=false;complete[3]=false}else invalid()
   const status=r.code==null?undefined:Number(natural(r.code))
   if(status!==undefined&&(status<100||status>599))invalid()
   if(status===undefined||status>=200&&status<300){
    for(const [i,field] of ['duration','filesize'].entries()){
     for(const sandbox of [false,true]){
      if(r.sandbox!=null&&r.sandbox!==sandbox)continue
      const measure=output[i*2+Number(sandbox)]!
      if(r.sandbox==null||status===undefined||r[field]==null)measure.complete=false
      else{measure.sum+=BigInt(natural(r[field]));measure.measured=true}
     }
    }
   }
   if(!Object.hasOwn(r,'error'))complete[2]=false
   else if(r.error!==null){if(typeof r.error!=='string'||!r.error.length)invalid();counts[2]!++}
  }
  if(seen.size>nativeTotal||p.more!==(seen.size<nativeTotal))invalid()
  if(!p.more){done=true;break}
  if(older&&requests<4){
   // Establish the exact target-day count using the same filter on the previous midnight.
   const priorDay=new Date(start-86400000).toISOString().slice(0,10),prior=firstPage(await read(priorDay),'logs')
   if(prior.limit!==100||nativeTotal-prior.total!==Number(counts[0]))invalid()
   for(const item of prior.rows)if(Date.parse(epoch(object(item).executed))>=start)invalid()
   done=true;break
  }
 }
 if(!done)throw new ProviderError('response_too_large')
 if(!counts[0])return []
 const details={reportedDate:day,periodStart,periodEnd,completeness:'unknown' as const}
 return families.logs.flatMap((key,i):RawMetric[]=>{
  if(i<counts.length)return complete[i]?[[key,String(counts[i]),details]]:[]
  const measure=output[i-counts.length]!
  return measure.complete&&measure.measured?[[key,String(measure.sum),details]]:[]
 })
}
