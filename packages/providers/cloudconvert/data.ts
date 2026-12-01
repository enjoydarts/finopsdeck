import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {cloudConvertOrigin,countKeys,states} from './definition.ts'

export function invalid():never{throw new ProviderError('invalid_response')}
function record(v:unknown,fields:readonly string[]){
 const row=object(v);if(Object.keys(row).some(k=>!fields.includes(k)))invalid();return row
}
function nativeCount(v:unknown){if(!(v instanceof JsonNumber))invalid();return decimal(v,true)}
function profile(v:unknown){const root=record(v,['data']);return record(root.data,['id','username','email','credits','created_at','links'])}
export function cloudConvertUserId(v:unknown){
 const id=profile(v).id
 const value=id instanceof JsonNumber?decimal(id,true):typeof id==='number'&&Number.isSafeInteger(id)?String(id):id
 if(typeof value!=='string'||!/^[1-9]\d{0,31}$/.test(value))invalid()
 return value
}
export function userCredits(v:unknown):RawMetric[]{
 const user=profile(v)
 return [['remaining_credits',nativeCount(user.credits)]]
}
type Type='jobs'|'tasks'
function link(value:unknown,type:Type){
 if(typeof value!=='string')invalid()
 const path=cloudConvertOrigin+'/v2/'+type
 if(!value.startsWith(path+'?'))invalid()
 let url:URL;try{url=new URL(value)}catch{invalid()}
 if(url.hash||url.pathname!=='/v2/'+type||url.searchParams.getAll('page').length!==1||[...url.searchParams.keys()].some(k=>k!=='page'&&k!=='per_page')||
  url.searchParams.getAll('per_page').length>1||url.searchParams.has('per_page')&&url.searchParams.get('per_page')!=='100')invalid()
 const n=url.searchParams.get('page');if(!n||!/^[1-9]\d{0,7}$/.test(n))invalid();return Number(n)
}
export function listPage(input:unknown,type:Type,n:number){
 const root=record(input,['data','meta','links']),meta=record(root.meta,['current_page','from','to','per_page','path','last_page','total']),links=record(root.links,['first','last','prev','next'])
 if(!Array.isArray(root.data)||root.data.length>100||meta.path!==cloudConvertOrigin+'/v2/'+type||nativeCount(meta.current_page)!==String(n)||nativeCount(meta.per_page)!=='100')invalid()
 const start=(n-1)*100+1,end=start+root.data.length-1
 if(root.data.length?nativeCount(meta.from)!==String(start)||nativeCount(meta.to)!==String(end):meta.from!==null||meta.to!==null||n!==1)invalid()
 if(link(links.first,type)!==1||(n===1?links.prev!==null:link(links.prev,type)!==n-1))invalid()
 const next=links.next===null?null:link(links.next,type),last=links.last===null?null:link(links.last,type)
 if(next!==null&&(next!==n+1||root.data.length!==100)||last!==null&&(last<n||Boolean(next)!==(n<last)))invalid()
 if(meta.last_page!==undefined&&(last===null||nativeCount(meta.last_page)!==String(last)))invalid()
 if(meta.total!==undefined){const total=BigInt(nativeCount(meta.total));if(total<BigInt(end)||Boolean(next)!==(total>BigInt(end))||last!==null&&BigInt(last)!==(total===0n?1n:(total+99n)/100n))invalid()}
 return {rows:root.data,more:next!==null,last,total:meta.total===undefined?null:nativeCount(meta.total)}
}
export const groups=['import','export','convert','other'] as const
type Operation=(typeof groups)[number]
function operation(v:unknown):Operation{
 if(typeof v!=='string'||!v.length||v.length>200||/[\x00-\x1f\x7f]/.test(v))invalid()
 return v==='convert'?'convert':v.startsWith('import/')?'import':v.startsWith('export/')?'export':'other'
}
interface Quantity{sum:bigint;missing:boolean;invalid:boolean}
interface Group{tasks:number;finished:number;credits:Quantity;duration:Quantity}
function group():Group{return {tasks:0,finished:0,credits:{sum:0n,missing:false,invalid:false},duration:{sum:0n,missing:false,invalid:false}}}
function nanos(v:unknown){
 if(typeof v!=='string')invalid();const parsed=Date.parse(instant(v)),fraction=/\.(\d+)\s*(?:Z|[+-]\d\d:\d\d)$/.exec(v)?.[1]??''
 return BigInt(parsed)*1_000_000n+BigInt(fraction.padEnd(9,'0').slice(3)||'0')
}
function add(q:Quantity,value:unknown,read:()=>bigint){
 if(value===null||value===undefined){q.missing=true;return}
 try{q.sum+=read()}catch{q.invalid=true}
}
const jobFields=['id','status','tag','created_at','started_at','ended_at','links','tasks']
const taskFields=['id','job_id','name','operation','status','credits','message','code','percent','waiting_reason','created_at','started_at','ended_at','depends_on_tasks','retry_of_task_id','copy_of_task_id','engine','engine_version','payload','result','links','region','user_id']
export class VisibleList{
 readonly ids=new Set<string>()
 readonly byState=new Map<string,number>()
 readonly byGroup=new Map<Operation,Group>()
 readonly total=group()
 append(raw:unknown,type:Type,receipt:string){
  const r=record(raw,type==='jobs'?jobFields:taskFields)
  if(typeof r.id!=='string'||!r.id||r.id.length>128||/[\x00-\x20\x7f]/.test(r.id)||this.ids.has(r.id)||!states.some(s=>s===r.status))invalid()
  const lifecycle=[r.created_at,r.started_at,r.ended_at].filter(value=>value!=null).map(nanos),received=nanos(receipt)
  if(lifecycle.some((t,i)=>t>received||i>0&&t<lifecycle[i-1]!))invalid()
  this.ids.add(r.id);const status=r.status as string;this.byState.set(status,(this.byState.get(status)??0)+1)
  if(type==='jobs')return
  const op=operation(r.operation),g=this.byGroup.get(op)??group();this.byGroup.set(op,g)
  for(const scope of [this.total,g]){
   scope.tasks++;if(status!=='finished')continue
   scope.finished++
   add(scope.credits,r.credits,()=>BigInt(nativeCount(r.credits)))
   add(scope.duration,r.started_at==null?null:r.ended_at,()=>{
    return nanos(r.ended_at)-nanos(r.started_at)
   })
  }
 }
 counts(type:Type):RawMetric[]{
  const keys=countKeys(type),out:RawMetric[]=[[keys[0]!,String(this.ids.size)],...states.map((s,i):RawMetric=>[keys[i+1]!,String(this.byState.get(s)??0)])]
  if(type==='tasks')for(const [op,g] of this.byGroup)out.push(['operation_tasks',String(g.tasks),{resourceId:'operation/'+op}])
  return out
 }
 quantity(kind:'credits'|'duration'){
  const key=kind==='credits'?'finished_task_credits':'finished_task_duration_seconds',points:RawMetric[]=[],refresh:{resourceId:string;metricIds:string[]}[]=[]
  function append(scope:Group|undefined,resourceId:string){
   const name=resourceId==='account'?key:'operation_'+key,q=scope?.[kind]
   if(q?.invalid||q?.missing)return
   refresh.push({resourceId,metricIds:['cloudconvert.'+name]})
   if(scope?.finished&&q){const value=kind==='credits'?q.sum.toString():decimal(q.sum+'e-9');points.push([name,value,{resourceId}])}
  }
  append(this.total,'account');for(const op of groups)append(this.byGroup.get(op),'operation/'+op)
  const q=this.total[kind];return {points,refresh,invalid:q.invalid,missing:q.missing}
 }
}
