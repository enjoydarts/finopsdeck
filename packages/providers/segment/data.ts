import {combineDecimals,decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
export type Day={reportedDate:string;periodStart:string;periodEnd:string}
export type SegmentKind='api-calls'|'mtu'|'event-volume'
export function clean(value:unknown,allowed?:readonly string[]){
 const row=object(value)
 if(allowed&&Object.keys(row).some(key=>!allowed.includes(key)))invalid()
 return row
}
function exactTime(value:unknown){
 if(typeof value!=='string'||/\.\d{3}\d*[1-9]\d*(?:Z|[+-])/.test(value))invalid()
 return instant(value)
}
function integer(value:unknown){
 if(!(value instanceof JsonNumber))invalid()
 return decimal(value,true)
}
function bigCount(value:unknown){
 if(typeof value!=='string'||!/^\d{1,128}$/.test(value))invalid()
 return BigInt(value).toString()
}
function id(value:unknown){
 if(typeof value!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(value))invalid()
 return value as string
}
function epoch(value:unknown){
 if(!(value instanceof JsonNumber))invalid()
 const number=decimal(value)
 const [seconds,fract='']=number.split('.')
 if(number.startsWith('-')||fract.length>3)invalid()
 const millis=Number(BigInt(seconds!)*1000n+BigInt(fract.padEnd(3,'0')))
 if(!Number.isSafeInteger(millis)||millis>253402300799999)invalid()
 return new Date(millis).toISOString()
}
function isCursor(value:unknown):value is string{
 return typeof value==='string'&&/^[!-~]{1,2048}$/.test(value)
}
export function pagination(raw:unknown){
 const p=clean(raw,['current','next','previous','totalEntries'])
 if(!isCursor(p.current)||p.next!=null&&!isCursor(p.next)||p.previous!=null&&!isCursor(p.previous))invalid()
 const total=p.totalEntries===undefined?undefined:integer(p.totalEntries)
 if(total!==undefined&&!Number.isSafeInteger(Number(total)))invalid()
 return {current:p.current as string,previous:p.previous??undefined,next:p.next??undefined,
  total:total===undefined?undefined:Number(total)}
}
export function usageList(kind:SegmentKind,source:boolean){
 return kind==='api-calls'?(source?'dailyPerSourceAPICallsUsage':'dailyWorkspaceAPICallsUsage'):
  (source?'dailyPerSourceMTUUsage':'dailyWorkspaceMTUUsage')
}
const nativeFields=['identified','neverIdentified','anonymous','anonymousIdentified'] as const
const labels=['identified_users','never_identified_users','anonymous_users','anonymous_identified_users'] as const
export function usageRow(raw:unknown,day:Day,kind:SegmentKind,source:boolean,at:string){
 const mtu=kind==='mtu'
 const r=clean(raw,['timestamp',...(source?['sourceId']:[]),...(mtu?[...nativeFields,'periodStart','periodEnd']:['apiCalls'])])
 const timestamp=exactTime(r.timestamp),rowDay=timestamp.slice(0,10)
 if(timestamp>at||rowDay.slice(0,7)!==day.reportedDate.slice(0,7))invalid()
 const resourceId=source?'source/'+id(r.sourceId):'account',match=rowDay===day.reportedDate,prefix=source?'source_':''
 const details={reportedDate:rowDay,providerUpdatedAt:timestamp,resourceId}
 const items:RawMetric[]=[]
 let bounds:string|undefined
 if(mtu){
  const periodStart=epoch(r.periodStart),periodEnd=epoch(r.periodEnd)
  if(periodStart>=periodEnd||timestamp<periodStart||timestamp>=periodEnd)invalid()
  bounds=periodStart+'/'+periodEnd
  const values=nativeFields.map(key=>bigCount(r[key]))
  if(match){
   for(const [i,label] of labels.entries())items.push([prefix+label,values[i],{...details,periodStart,periodEnd}])
   items.push([prefix+'monthly_tracked_users',decimal(combineDecimals(values[0]!,values[1]!,'add'),true),{...details,periodStart,periodEnd}])
  }
 }else{
  const value=bigCount(r.apiCalls)
  if(match)items.push([prefix+'month_api_calls',value,details])
 }
 return {identity:resourceId+'/'+rowDay,items,bounds}
}

export function eventRows(d:Record<string,unknown>,day:Day,source:boolean){
 if(!Array.isArray(d.result)||typeof d.path!=='string'||!d.path.startsWith('/'))invalid()
 const q=clean(d.query,['workspaceId','granularity','startTime','endTime','groupBy','limit','sourceId','eventName','eventType','appVersion'])
 for(const key of ['sourceId','eventName','eventType','appVersion'])if(q[key]!==undefined&&(!Array.isArray(q[key])||q[key].length!==0))invalid()
 const workspace=id(q.workspaceId)
 if(q.granularity!=='DAY'||exactTime(q.startTime)!==day.periodStart||exactTime(q.endTime)!==day.periodEnd)invalid()
 if(source){
  if(!Array.isArray(q.groupBy)||q.groupBy.length!==1||q.groupBy[0]!=='source')invalid()
 }else if(q.groupBy!==undefined&&(!Array.isArray(q.groupBy)||q.groupBy.length))invalid()
 const limit=q.limit===undefined?undefined:Number(integer(q.limit))
 if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1))invalid()
 return {workspace,rows:d.result as unknown[],limit}
}
export function eventRow(value:unknown,day:Day,source:boolean){
 const row=clean(value,source?['source','total','series']:['total','series'])
 const resourceId=source?'source/'+id(clean(row.source,['id','name','slug']).id):'account',total=integer(row.total)
 if(!Array.isArray(row.series)||row.series.length!==1)invalid()
 const entry=clean((row.series as unknown[])[0],['time','count'])
 if(exactTime(entry.time)!==day.periodStart||integer(entry.count)!==total)invalid()
 const key=source?'source_daily_valid_events':'daily_valid_events'
 return {identity:resourceId,items:[[key,total,{...day,resourceId}]] as RawMetric[]}
}
