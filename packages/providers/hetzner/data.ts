import {currency,decimal,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import {hetznerId,serverDetailPath,type HetznerKind} from '../../plugin-sdk/src/hetzner.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'

export const bad=():never=>{throw new ProviderError('invalid_response')}
export function checked(value:unknown){
  const o=object(value)
  for(const [k,v] of Object.entries(o)){
    const key=k.replaceAll('_','').toLowerCase()
    if(/^(error|errors|message|(?:is)?(?:partial|incomplete|truncated)|hasmore|hasnextpage|nextpagetoken|continuationtoken|cursor)$/.test(key)||
      /^(?:is)?(?:success|complete|ok)$/.test(key)&&v!==true)bad()
  }
  return o
}
export function report(value:unknown){
  const r=checked(value)
  if(Object.keys(r).some(k=>/^(?:next|nextpage|nextcursor|links|pagination|meta|pageinfo)$/i.test(k.replaceAll('_',''))))bad()
  return r
}
export function amount(raw:unknown,integer=false){
  if(!(raw instanceof JsonNumber))return bad()
  const v=decimal(raw,integer)
  if(v.startsWith('-')||integer&&BigInt(v)>9223372036854775807n)return bad()
  return v
}
export function id(raw:unknown){const v=amount(raw,true);return hetznerId(v)?v:bad()}
type Row=Record<string,unknown>
function fields(row:Row,map:readonly (readonly [string,string,boolean?])[],out:RawMetric[]){
  for(const [field,key,integer] of map)if(row[field]!=null)out.push([key,amount(row[field],integer)])
}
const traffic=[['outgoing_traffic','outbound_traffic_bytes',true],['included_traffic','included_traffic_bytes',true],['ingoing_traffic','inbound_traffic_bytes',true]] as const
export function confirmedCurrentKeys(kind:HetznerKind,row:Row,points:RawMetric[]){
  const keys=new Set(points.map(([key])=>key))
  if(kind==='server'||kind==='load-balancer')for(const [field,key] of traffic)if(row[field]===null)keys.add(key)
  if((kind==='snapshot'||kind==='backup')&&row.image_size===null)keys.add('image_stored_gb')
  return [...keys].map(k=>'hetzner.'+k)
}
export function current(kind:HetznerKind,row:Row):RawMetric[]{
  const out:RawMetric[]=[]
  if(kind==='server'||kind==='load-balancer')fields(row,traffic,out)
  if(kind==='server'){
    if(row.server_type!=null)fields(report(row.server_type),[['cores','provisioned_cores',true],['memory','provisioned_memory_gb'],['disk','provisioned_disk_gb']],out)
    if('backup_window' in row){
      if(row.backup_window!==null&&(typeof row.backup_window!=='string'||!/^([01]\d|2[0-3])-([01]\d|2[0-3])$/.test(row.backup_window)))bad()
      out.push(['backup_enabled',row.backup_window===null?'0':'1'])
    }
  }
  if(kind==='load-balancer'&&row.load_balancer_type!=null)fields(report(row.load_balancer_type),
    [['max_connections','max_connections',true],['max_services','max_services',true],['max_targets','max_targets',true],['max_assigned_certificates','max_certificates',true]],out)
  if(kind==='volume')fields(row,[['size','volume_size_gb']],out)
  if(kind==='snapshot'||kind==='backup')fields(row,[['image_size','image_stored_gb'],['disk_size','image_disk_gb']],out)
  if(kind==='primary-ip'||kind==='floating-ip'){
    const field=kind==='primary-ip'?'assignee_id':'server'
    if(field in row){
      if(row[field]!==null)id(row[field])
      out.push(['ip_assigned',row[field]===null?'0':'1'])
    }
  }
  return out
}
export const hetznerServer:Adapter={path:serverDetailPath,auth:'bearer',resourceId:creds=>'server/'+creds.serverId,allowEmpty:true,
  decode:(data,ctx)=>{const row=report(report(data).server);if('server/'+id(row.id)!==ctx.resourceId)bad();return current('server',row)}}

function nativeDecimal(raw:unknown){
  if(typeof raw!=='string'||!/^\d+(?:\.\d+)?$/.test(raw))return bad()
  return decimal(raw)
}
function select(list:unknown,key:string,expected:string,numeric=false){
  if(!Array.isArray(list))return bad()
  const matches=list.map(report).filter(o=>(numeric?id(o[key]):o[key])===expected)
  if(matches.length!==1)return bad()
  return matches[0]!
}
export function pricing(payload:unknown,kind:HetznerKind,row:Row):RawMetric[]{
  const data=report(report(payload).pricing),ccy=currency(data.currency)
  const out:RawMetric[]=[['vat_rate',nativeDecimal(data.vat_rate)]]
  const pair=(raw:unknown,key:string)=>{
    const p=report(raw)
    for(const tax of ['net','gross'])out.push([key+'_'+tax,nativeDecimal(p[tax]),{currency:ccy}])
  }
  if(kind==='volume'||kind==='snapshot'){
    pair(report(data[kind==='volume'?'volume':'image']).price_per_gb_month,'list_gb_month')
    return out
  }
  if(kind==='backup')return []
  const product=kind==='server'?'server_type':kind==='load-balancer'?'load_balancer_type':kind==='primary-ip'?'primary_ip':'floating_ip'
  const ip=kind==='primary-ip'||kind==='floating-ip'
  if(ip && row.type!=='ipv4'&&row.type!=='ipv6')return bad()
  const sku=select(data[product+'s'],ip?'type':'id',ip?row.type as string:id(report(row[product]).id),!ip)
  const name=report(row[kind==='floating-ip'?'home_location':'location']).name
  if(typeof name!=='string'||!name)return bad()
  const price=select(sku.prices,'location',name)
  if(kind!=='floating-ip')pair(price.price_hourly,'list_hourly')
  pair(price.price_monthly,'list_monthly')
  if(!ip)pair(price.price_per_tb_traffic,'list_tb_traffic')
  if(kind==='server')out.push(['backup_price_percent',nativeDecimal(report(data.server_backup).percentage)])
  return out
}
