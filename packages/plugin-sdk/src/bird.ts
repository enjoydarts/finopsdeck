import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

export type BirdRegion='us1'|'eu1'
export const birdOrigins=['https://rest.messagebird.com','https://us1.platform.bird.com','https://eu1.platform.bird.com'] as const
export const birdLegacyPaths={sms:'sms',call:'call',leg:'leg',conversation:'conversations/message',email:'conversations/email',flow:'flow',invocation:'invocation',step:'step'} as const
export const birdDailyPaths={'sms-out':'sms/stats/daily','sms-in':'sms/stats/inbound/daily','whatsapp-out':'whatsapp/stats/daily','whatsapp-in':'whatsapp/stats/inbound/daily','amb-out':'amb/stats/daily','amb-in':'amb/stats/inbound/daily','amb-conversations':'amb/stats/conversations/daily','email-out':'email/stats/daily'} as const
export type BirdAuth={type:'legacy'|'workspace';key:string}|{type:'delegated';key:string;region:BirdRegion}
export function birdManual(key:string):BirdAuth{
  if(typeof key!=='string'||!/^[-A-Za-z0-9_]{1,256}$/.test(key)||/^b[a-z]_/.test(key)&&!/^bk_(?:us1|eu1)_[-A-Za-z0-9]+[-A-Za-z0-9_]*$/.test(key))throw new ProviderError('invalid_credentials')
  return {type:key.startsWith('bk_')?'workspace':'legacy',key}
}
export const birdWalletPath='/v1/organization/billing/wallets'
export function birdRequest(manifest:Manifest,auth:BirdAuth,path:string,date?:string){
  if(manifest.id!=='bird'||manifest.allowedOrigins.length!==3||!birdOrigins.every(origin=>manifest.allowedOrigins.includes(origin)))throw new ProviderError('invalid_manifest')
  const region=/^b[kt]_(us1|eu1)_/.exec(auth.key)?.[1]
  if(auth.type==='delegated'){
    if(region!==auth.region||!/^bt_(?:us1|eu1)_[A-Za-z0-9_-]{1,4050}$/.test(auth.key))throw new ProviderError('invalid_credentials')
    if(path!==birdWalletPath||date!==undefined)throw new ProviderError('invalid_manifest')
  }else if(birdManual(auth.key).type!==auth.type)throw new ProviderError('invalid_credentials')
  const legacy=auth.type==='legacy',origin=legacy?birdOrigins[0]:region==='us1'?birdOrigins[1]:birdOrigins[2]
  const daily=legacy?Object.values(birdLegacyPaths).some(p=>path==='/reporting/'+p):Object.values(birdDailyPaths).some(p=>path==='/v1/'+p)
  const permitted=legacy?path==='/balance':auth.type==='workspace'?['/v1/workspace','/v1/workspace/quotas','/v1/workspace/rate-limits'].includes(path):path===birdWalletPath
  if(!daily&&!permitted||daily!==(date!==undefined))throw new ProviderError('invalid_manifest')
  const url=new URL(path,origin)
  if(date!==undefined){
    if(!/^\d{4}-\d\d-\d\d$/.test(date))throw new ProviderError('invalid_timestamp')
    const start=instant(date+'T00:00:00Z',true)
    if(legacy){
      url.searchParams.set('periodStart',start);url.searchParams.set('periodEnd',new Date(Date.parse(start)+86400000).toISOString())
      url.searchParams.set('periodGroup','day');url.searchParams.set('timezone','UTC');url.searchParams.set('offset','0');url.searchParams.set('limit','2')
    }else{url.searchParams.set('from',date);url.searchParams.set('to',date);url.searchParams.set('timezone','UTC')}
  }
  return {url,authorization:(legacy?'AccessKey ':'Bearer ')+auth.key}
}
