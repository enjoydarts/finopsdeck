import {JsonNumber} from './validation.ts'
import {previousUtcDay} from './time.ts'
import {ProviderError} from './types.ts'

export const hetznerPageSize=8
export const hetznerFamilies=[
  ['server','servers'],['load-balancer','load_balancers'],['volume','volumes'],['primary-ip','primary_ips'],['floating-ip','floating_ips'],
  ['snapshot','images'],['backup','images'],['network','networks'],['firewall','firewalls'],['placement-group','placement_groups'],
  ['certificate','certificates'],['dns-zone','zones'],['ssh-key','ssh_keys']
] as const
export type HetznerKind=typeof hetznerFamilies[number][0]
export const hetznerInventoryPrefixes=hetznerFamilies.map(([kind])=>kind+'/')
export const hetznerMaxId=9007199254740991n
export const hetznerId=(s:string)=>/^[1-9]\d{0,15}$/.test(s)&&BigInt(s)<=hetznerMaxId
export const serverMetricsPath='/v1/servers/{serverId}/metrics?type=cpu,disk,network&step=300'
export const lbMetricsPath='/v1/load_balancers/{serverId}/metrics?type=open_connections,connections_per_second,requests_per_second,bandwidth&step=300'
export const serverDetailPath='/v1/servers/{serverId}'
export const pricingPath='/v1/pricing'
export function hetznerListPath(kind:HetznerKind,page:number){
  const item=hetznerFamilies.find(([id])=>id===kind)
  if(!item||!Number.isSafeInteger(page)||page<1||page>999999)throw new ProviderError('unsupported_cursor')
  return '/v1/'+item[1]+'?per_page='+hetznerPageSize+'&sort=id:asc&page='+page+(item[1]==='images'?'&type='+kind:'')
}
export function hetznerUrl(path:string,id:string|undefined,asOf:string|undefined,window:string|undefined){
  const metrics=path===serverMetricsPath||path===lbMetricsPath
  if(window!==(metrics?'previous_utc_day_start_end':undefined))throw new ProviderError('invalid_manifest')
  if(metrics||path===serverDetailPath){
    if(!id||!hetznerId(id))throw new ProviderError('invalid_credentials')
    path=path.replace('{serverId}',id)
  }else if(path!==pricingPath){
    const pg=Number(path.match(/[&?]page=(\d{1,6})(?:&|$)/)?.[1])
    if(!Number.isInteger(pg)||!hetznerFamilies.some(([kind])=>path===hetznerListPath(kind,pg)))throw new ProviderError('invalid_manifest')
  }
  const url=new URL(path,'https://api.hetzner.cloud')
  if(metrics){
    if(!asOf)throw new ProviderError('invalid_timestamp')
    const period=previousUtcDay(asOf);url.searchParams.set('start',period.periodStart);url.searchParams.set('end',period.periodEnd)
  }
  return url
}
/** Compare the deprecated Link header with the authoritative body, without following its URLs. */
export function hetznerLinks(header:string|null,url:URL,payload:unknown){
  if(header===null)return
  const bad=()=>{throw new ProviderError('invalid_response')}
  if(!url.searchParams.has('page'))return bad()
  const pg=(payload as {meta?:{pagination?:Record<string,unknown>}}|null)?.meta?.pagination
  if(!pg)return bad()
  const rels=new Set<string>()
  for(const part of header.split(',')){
    const parsed=/^\s*<([^<>]+)>\s*;\s*rel="(prev|next|last|first)"\s*$/.exec(part)
    if(!parsed||!URL.canParse(parsed[1]!)||rels.has(parsed[2]!))return bad()
    const dest=new URL(parsed[1]!),rel=parsed[2]!,num=dest.searchParams.get('page'),expected=rel==='first'?'1':pg[rel==='prev'?'previous_page':rel+'_page']
    if(!num||!/^\d{1,6}$/.test(num)||(expected instanceof JsonNumber?expected.source:expected)!==num||dest.origin!==url.origin||dest.pathname!==url.pathname||
      dest.username||dest.password||dest.hash||[...dest.searchParams].some(([k,v])=>dest.searchParams.getAll(k).length!==1||k!=='page'&&url.searchParams.get(k)!==v))return bad()
    rels.add(rel)
  }
  if(rels.has('next')!==(pg.next_page!==null))bad()
}
