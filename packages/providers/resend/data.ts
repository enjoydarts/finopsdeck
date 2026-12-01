import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError,utcCalendarMonth} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {emailMetrics,resendQuotas} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function report(value:unknown){
  const row=object(value)
  for(const [name,v] of Object.entries(row)){
    const key=name.toLowerCase().replaceAll('_','')
    if(['error','errors','partial','ispartial','incomplete','isincomplete','truncated','istruncated','nextpage','nextcursor','hasmore',
      'hasnextpage','next','cursor','pagination','paging','total','totalpages','totalcount','partialresult','partialresults'].includes(key)&&v!=null&&v!==false&&!(Array.isArray(v)&&!v.length)||
      ['ok','success','issuccess','iscomplete','complete'].includes(key)&&v===false)invalid()
  }
  return row
}
function number(value:unknown,integer=true):string{
  if(!(value instanceof JsonNumber))invalid()
  const n=decimal(value,integer)
  if(n.startsWith('-'))invalid()
  return n
}
function timestamp(raw:unknown){
  if(typeof raw!=='string'||/\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(raw))invalid()
  return instant(raw)
}
type Details=NonNullable<RawMetric[2]>
function cap(used:string,limit:unknown,unlimited:boolean,id:string,details:Details):RawMetric[]{
  if(limit===null&&unlimited)return [[id+'_limit','0',{...details,quotaLimitKind:'unlimited'}]]
  const maximum=number(limit),left=combineDecimals(maximum,used,'subtract')
  return [[id+'_limit',maximum,details],[id+'_remaining',left.startsWith('-')?'0':left,details]]
}
function reset(raw:unknown,at:string,maxDays?:number){
  if(raw==null)return undefined
  const value=timestamp(raw)
  if(value<=at||maxDays&&Date.parse(value)-Date.parse(at)>maxDays*86400000)invalid()
  return value
}
export function decodeUsage(input:unknown,at:string):RawMetric[]{
  const row=report(input)
  if(row.object!=='usage')invalid()
  const emails=report(row.emails),out:RawMetric[]=[]
  for(const window of ['daily','monthly'] as const){
    const r=report(emails[window]),used=number(r.used),sent=number(r.sent),received=number(r.received)
    if(combineDecimals(sent,received,'add')!==used)invalid()
    const resetAt=reset(r.resets_at,at,window==='daily'?1:32)
    const bounds=utcCalendarMonth(at)
    const details:Details={...(resetAt?{resetAt}:{}),...(window==='monthly'&&resetAt===bounds.periodEnd?bounds:{})}
    out.push([window+'_emails',used,details],[window+'_sent',sent,details],[window+'_received',received,details],
      ...cap(used,r.limit,window==='daily',window,details))
  }
  for(const [id,,unlimited] of resendQuotas){
    if(!Object.hasOwn(row,id))continue
    const q=report(row[id]),used=number(q.used)
    if(id==='broadcasts'&&q.limit!==null)invalid()
    const resetAt=id==='automation_runs'?reset(q.resets_at,at):undefined
    const details=resetAt?{resetAt}:{}
    out.push([id+'_used',used,details],...cap(used,q.limit,unlimited,id,details))
    if(id==='ai_credits'&&q.next_increase_at!=null){
      const next=reset(q.next_increase_at,at)!
      out.push(['ai_credit_next_increase_seconds',decimal(String(Date.parse(next)-Date.parse(at))+'e-3')])
    }
  }
  if(row.rate_limit!==undefined){
    const rate=report(row.rate_limit),limit=number(rate.limit)
    if(typeof rate.duration!=='string'||!/^([1-9]\d{0,15})ms$/.test(rate.duration))invalid()
    out.push(['rate_limit_requests',limit],['rate_limit_duration_ms',rate.duration.slice(0,-2)])
  }
  return out
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function metricValues(row:Record<string,unknown>){
  return emailMetrics.map(key=>number(row[key],!key.endsWith('_rate')))
}
function exactStrings(raw:unknown,expected:readonly string[]){
  if(!Array.isArray(raw)||raw.length!==expected.length||new Set(raw).size!==expected.length||raw.some(v=>typeof v!=='string'||!expected.includes(v)))invalid()
}
export function decodeMetrics(input:unknown,day:string,domain:boolean):RawMetric[]{
  const r=report(input),start=day+'T00:00:00.000Z',periodEnd=new Date(Date.parse(start)+86400000).toISOString()
  const dateEcho=(raw:unknown)=>raw===day?start:timestamp(raw)
  if(r.object!=='metrics'||dateEcho(r.start_date)!==start||!/^(?:UTC|Etc\/UTC)$/.test(String(r.timezone??'UTC'))||
    r.granularity!=='daily'||!Array.isArray(r.data)||r.data.length>(domain?200:1))invalid()
  const end=dateEcho(r.end_date)
  if(end!==start&&end!==day+'T23:59:59.999Z')invalid()
  exactStrings(r.metrics,emailMetrics)
  exactStrings(r.dimensions,domain?['period','domain']:['period'])
  const totals=report(r.totals)
  if(Object.keys(totals).some(k=>!emailMetrics.includes(k as typeof emailMetrics[number])))invalid()
  const totalValues=metricValues(totals),seen=new Set<string>(),sums=emailMetrics.map(()=>'0'),out:RawMetric[]=[]
  for(const entry of r.data){
    const row=report(entry)
    if(dateEcho(row.period)!==start||Object.keys(row).some(k=>k!=='period'&&
      !(domain&&(k==='domain_id'||k==='domain_name'))&&!emailMetrics.includes(k as typeof emailMetrics[number])))invalid()
    let resourceId='account'
    if(domain){
      if(typeof row.domain_id!=='string'||!uuid.test(row.domain_id))invalid()
      resourceId='domain/'+row.domain_id.toLowerCase()
    }
    if(seen.has(resourceId))invalid()
    seen.add(resourceId)
    const values=metricValues(row),prefix=domain?'domain_metrics_daily_':'metrics_daily_'
    for(const [i,key] of emailMetrics.entries()){
      const value=values[i]!
      if(!domain&&value!==totalValues[i])invalid()
      if(!key.endsWith('_rate'))sums[i]=combineDecimals(sums[i]!,value,'add')
      out.push([prefix+key,value,{resourceId,reportedDate:day,periodStart:start,periodEnd}])
    }
  }
  if(emailMetrics.some((k,i)=>!k.endsWith('_rate')&&sums[i]!==totalValues[i]))invalid()
  // A verified zero grand total can establish an empty day for the team. It identifies no sending domain.
  if(!domain&&!r.data.length){
    if(totalValues.some(n=>n!=='0'))invalid()
    return emailMetrics.map((key,i)=>['metrics_daily_'+key,totalValues[i],{resourceId:'account',reportedDate:day,periodStart:start,periodEnd}])
  }
  return out
}
