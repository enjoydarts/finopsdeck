import {decimal,instant,JsonNumber,object,previousEstDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric,ReadContext} from '../src/collectors.ts'
import {statsFields} from './definition.ts'

export const bad=()=>new ProviderError('invalid_response')
export function clean(value:unknown,fields?:readonly string[]):Record<string,unknown>{
 const row=object(value)
 for(const [key,v] of Object.entries(row)){
  const k=key.replace(/[-_]/g,'').toLowerCase()
  if(fields?!fields.includes(key):(/^(?:error|errorcode|errors|message|partial|incomplete|truncated|istruncated|ispartial|hasmore|next|nextpage|nextcursor|cursor|pagination|continuation)/.test(k)||
    /^(?:is)?(?:ok|success|complete)$/.test(k)&&v!==true))throw bad()
 }
 return row
}
export function count(v:unknown):string{
 if(!(v instanceof JsonNumber)||!/^\d+$/.test(v.source))throw bad()
 return decimal(v,true)
}
export function serverId(v:unknown):string{
 const id=count(v)
 if(!/^[1-9]\d{0,18}$/.test(id))throw bad()
 return id
}
export function idFromResource(id:string):string{
 if(!/^server\/[1-9]\d{0,18}$/.test(id))throw bad()
 return id.slice(7)
}
export function sent(payload:unknown,ctx:Pick<ReadContext,'asOf'>):RawMetric[]{
 const row=clean(payload,['Sent','Days']),n=count(row.Sent),{date,periodStart,periodEnd}=previousEstDay(ctx.asOf)
 if(!Array.isArray(row.Days)||row.Days.length>1)throw bad()
 if(!row.Days.length){if(n!=='0')throw bad()}
 else{
  const day=clean(row.Days[0],['Date','Sent'])
  if(day.Date!==date||count(day.Sent)!==n)throw bad()
 }
 return [['daily_emails_sent',n,{periodStart,periodEnd}]]
}
export function overview(payload:unknown,asOf:string,stream=false):RawMetric[]{
 const row=clean(payload,[...statsFields.map(([field])=>field),'SMTPAPIErrors'])
 const {periodStart,periodEnd}=previousEstDay(asOf),out:RawMetric[]=[]
 for(const [f,key,unit] of statsFields){
  let raw=row[f]
  if(f==='SMTPApiErrors'&&row.SMTPAPIErrors!==undefined){
   if(raw!==undefined&&count(raw)!==count(row.SMTPAPIErrors))throw bad()
   raw=row.SMTPAPIErrors
  }
  if(raw===undefined)continue
  if(!(raw instanceof JsonNumber))throw bad()
  const value=unit==='percent'?decimal(raw):count(raw)
  if(value.startsWith('-'))throw bad()
  if(f!=='Sent'||stream)out.push([stream?'stream_'+key:key,value,{periodStart,periodEnd}])
 }
 if(!Object.keys(row).length)throw bad()
 return out
}
export interface MessageStream {id:string;type:'Inbound'|'Broadcasts'|'Transactional';archived:boolean}
export const streamIdPattern=/^[A-Za-z][A-Za-z0-9_-]{0,29}$/
export function streams(payload:unknown,expectedId?:string):MessageStream[]{
 const row=clean(payload,['TotalCount','MessageStreams']),seen=new Set<string>(),items=row.MessageStreams
 if(!Array.isArray(items)||String(items.length)!==count(row.TotalCount))throw bad()
 let server=expectedId
 return items.map(v=>{
  const r=object(v)
  // MessageStreamType is native, unlike Message/ErrorCode error envelopes.
  for(const [key,value] of Object.entries(r))if(key!=='MessageStreamType')clean({[key]:value})
  const id=r.ID,type=r.MessageStreamType,current=serverId(r.ServerID)
  if(typeof id!=='string'||!streamIdPattern.test(id)||seen.has(id)||server!==undefined&&current!==server||
    (type!=='Inbound'&&type!=='Broadcasts'&&type!=='Transactional'))throw bad()
  if(r.ArchivedAt!==null)instant(r.ArchivedAt)
  seen.add(id);server=current
  return {id,type,archived:r.ArchivedAt!==null}
 })
}
const bounceTypes=new Set(['HardBounce','Transient','Unsubscribe','Subscribe','AutoResponder','AddressChange','DnsError','SpamNotification',
 'OpenRelayTest','Unknown','SoftBounce','VirusNotification','MailFrontierMatador','BadEmailAddress','SpamComplaint','ManuallyDeactivated',
 'Unconfirmed','Blocked','SMTPApiError','InboundError','DMARCPolicy','TemplateRenderingFailed','All'])
export function delivery(payload:unknown,resourceId:string):RawMetric[]{
 const row=clean(payload,['InactiveMails','Bounces']),out:RawMetric[]=[['inactive_addresses',count(row.InactiveMails)]]
 if(!Array.isArray(row.Bounces))throw bad()
 const seen=new Set<string>()
 for(const value of row.Bounces){
  const r=clean(value,['Name','Type','Count']),n=count(r.Count)
  const type=r.Type??(r.Name==='All'?'All':undefined)
  if(typeof type!=='string'||seen.has(type))throw bad()
  seen.add(type)
  if(type==='All')out.push(['bounce_total',n])
  else if(bounceTypes.has(type))out.push(['bounce_type_total',n,{resourceId:resourceId+'/bounce/'+type}])
 }
 return out
}
