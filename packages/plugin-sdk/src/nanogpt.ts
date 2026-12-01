import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'
import type {Endpoint} from './http.ts'

export const nanoOrigins=['https://api.nano-gpt.com','https://nano-gpt.com'] as const
export const nanoPaths={
  balance:'/api/check-balance',quota:'/api/subscription/v1/usage',
  managementQuota:'/api/management/v1/subscription/usage',keys:'/api/management/v1/api-keys'
} as const
const uuid=/^(?:sk-nano-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
export function nanoCredential(key:string){
  if(typeof key==='string'&&/^sk-nano-mgmt-[A-Za-z0-9_-]{1,512}$/.test(key))return 'management'
  if(typeof key==='string'&&uuid.test(key))return 'inference'
  throw new ProviderError('invalid_credentials')
}
export function nanoDayPath(day:string){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw new ProviderError('invalid_timestamp')
  instant(day+'T00:00:00Z',true)
  return '/api/v1/usage?from='+day+'&to='+day+'&group_by=day,model'
}
export function nanoRequest(manifest:Manifest,endpoint:Endpoint,key:string){
  if(manifest.id!=='nanogpt'||manifest.allowedOrigins.length!==2||!nanoOrigins.every(o=>manifest.allowedOrigins.includes(o))||
    Object.keys(endpoint).some(k=>!['path','auth','emptyPost','decode','source','refreshMetrics','embeddedReport','optionalPermission','allowEmpty'].includes(k)))
    throw new ProviderError('invalid_manifest')
  const mode=nanoCredential(key),path=endpoint.path,balance=path===nanoPaths.balance
  const management=path===nanoPaths.keys||path===nanoPaths.managementQuota
  const date=/^\/api\/v1\/usage\?from=(\d{4}-\d\d-\d\d)&/.exec(path)?.[1]
  if(management!==(mode==='management')||(!balance&&!management&&path!==nanoPaths.quota&&(!date||nanoDayPath(date)!==path))||
    endpoint.auth!==(balance?'x-api-key':'bearer')||endpoint.emptyPost!==(balance?true:undefined))throw new ProviderError('invalid_manifest')
  const headers:Record<string,string>={accept:'application/json'}
  headers[balance?'x-api-key':'authorization']=balance?key:'Bearer '+key
  return {url:new URL(path,nanoOrigins[management?1:0]),init:{method:balance?'POST':'GET',headers}}
}
