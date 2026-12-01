import {ProviderError} from './types.ts'

export const gandiOrganizationsPath='/v5/organization/organizations?sort_by=id'
export const gandiInfoPath='/v5/billing/info/{organizationId}'
export const gandiDomainsPath='/v5/domain/domains'
export const gandiDomainPageSize=50
export const gandiMaxDomainPages=8
const origin='https://api.gandi.net'
const invalid=()=>new ProviderError('invalid_response')
type Read=(url:URL)=>Promise<{payload:unknown;headers:Headers}>

function domainUrl(organization:string,page:number){
  const url=new URL(gandiDomainsPath,origin)
  url.search=new URLSearchParams({sharing_id:organization,sort_by:'fqdn',page:String(page),per_page:String(gandiDomainPageSize)}).toString()
  return url
}

function countHeader(headers:Headers,key:string) {
  const raw=headers.get(key)
  if(raw===null||!/^(?:0|[1-9]\d{0,14})$/.test(raw)) throw invalid()
  return Number(raw)
}

function validateLinks(header:string|null,url:URL,page:number,last:number) {
  if(header===null) return
  const seen=new Set<string>()
  for(const value of header.split(',')){
    const match=/^\s*<([^<>]+)>\s*;\s*rel\s*=\s*(?:"(next|last|prev|first)"|(next|last|prev|first))\s*$/i.exec(value)
    if(!match) throw invalid()
    const rel=(match[2]??match[3])!.toLowerCase()
    const expected=rel==='next'?page+1:rel==='prev'?page-1:rel==='first'?1:last
    if(seen.has(rel)||expected<1||expected>last) throw invalid()
    seen.add(rel)
    let link:URL
    try{link=new URL(match[1]!,url)}catch{throw invalid()}
    const params=link.searchParams
    if(link.origin!==origin||link.pathname!==url.pathname||link.username||link.password||link.hash||params.size!==url.searchParams.size) throw invalid()
    for(const [key,value] of url.searchParams){
      if(params.getAll(key).length!==1||params.get(key)!==(key==='page'?String(expected):value)) throw invalid()
    }
  }
}

export async function readGandi(path:string,organization:string|undefined,read:Read){
  if(path===gandiOrganizationsPath||path===gandiInfoPath){
    const {payload,headers}=await read(new URL(path.replace('{organizationId}',organization??''),origin))
    if(headers.has('link')||headers.has('filtered-count')||headers.has('total-count')) throw invalid()
    return payload
  }
  if(path!==gandiDomainsPath||!organization) throw new ProviderError('invalid_manifest')
  const rows:unknown[]=[]
  let expected:number|undefined,all:number|undefined
  for(let page=1;page<=gandiMaxDomainPages;page++){
    const url=domainUrl(organization,page)
    const {payload,headers}=await read(url)
    const filtered=countHeader(headers,'filtered-count'),total=countHeader(headers,'total-count')
    if(!Array.isArray(payload)||total<filtered||filtered>gandiMaxDomainPages*gandiDomainPageSize||
      (expected!==undefined&&(filtered!==expected||total!==all))||payload.length!==Math.min(gandiDomainPageSize,filtered-rows.length)) throw invalid()
    expected=filtered
    all=total
    validateLinks(headers.get('link'),url,page,Math.max(1,Math.ceil(filtered/gandiDomainPageSize)))
    rows.push(...payload)
    if(rows.length===expected) return rows
  }
  throw invalid()
}
