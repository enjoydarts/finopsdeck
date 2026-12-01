import type {Endpoint} from './http.ts'
import {previousEstDay,previousUtcDay} from './time.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

export const emailReadOrigins={
  brevo:'https://api.brevo.com',
  postmark:'https://api.postmarkapp.com',
  resend:'https://api.resend.com'
} as const
type EmailProvider=keyof typeof emailReadOrigins
export const postmarkStreamId=/^[A-Za-z][A-Za-z0-9_-]{0,29}$/
const brevoEmailDay=/^\/v3\/smtp\/statistics\/reports\?limit=2&startDate=(\d{4}-\d\d-\d\d)&endDate=\1$/
const brevoSmsDay=/^\/v3\/transactionalSMS\/statistics\/reports\?startDate=(\d{4}-\d\d-\d\d)&endDate=\1$/
const invalid=()=>new ProviderError('invalid_manifest')

function postmarkRead(endpoint:Endpoint,at?:string){
  const {path,window,auth}=endpoint
  if(auth==='postmark-account'){
    const inventory=/^\/servers\?count=1&offset=(?:0|[1-9]\d{0,8})$/
    if(window||!inventory.test(path)&&!/^\/servers\/[1-9]\d{0,18}$/.test(path))throw invalid()
    return new URL(path,emailReadOrigins.postmark)
  }
  if(auth!=='postmark')throw invalid()
  if(path==='/message-streams?MessageStreamType=all&IncludeArchivedStreams=true'||path==='/deliverystats'){
    if(window)throw invalid()
    return new URL(path,emailReadOrigins.postmark)
  }
  const stream=path.startsWith('/stats/outbound?messagestream=')?path.slice('/stats/outbound?messagestream='.length):undefined
  if(!at||window!=='previous_est_day_dates'||
    (stream===undefined?path!=='/stats/outbound'&&path!=='/stats/outbound/sends':!postmarkStreamId.test(stream)))throw invalid()
  const day=previousEstDay(instant(at,true)).periodStart.slice(0,10)
  const url=new URL(path,emailReadOrigins.postmark)
  url.searchParams.set('fromdate',day)
  url.searchParams.set('todate',day)
  return url
}

function brevoRead(endpoint:Endpoint,at?:string){
  const {path,auth}=endpoint
  if((auth!=='brevo'&&auth!=='bearer')||endpoint.window)throw invalid()
  if(path==='/v3/corporate/masterAccount'&&auth==='brevo'||path==='/v3/account'||
    path==='/v3/smtp/statistics/aggregatedReport?days=1')return new URL(path,emailReadOrigins.brevo)
  if(auth==='brevo'){
    const offset=/^\/v3\/corporate\/subAccount\?limit=4&offset=(0|[1-9]\d{0,8})$/.exec(path)?.[1]
    const id=/^\/v3\/corporate\/subAccount\/([1-9]\d{0,18})$/.exec(path)?.[1]
    if(offset&&Number(offset)%4===0||id&&BigInt(id)<=9223372036854775807n)return new URL(path,emailReadOrigins.brevo)
  }
  const date=(brevoEmailDay.exec(path)??brevoSmsDay.exec(path))?.[1]
  if(!at||!date||instant(date+'T00:00:00Z',true)>=instant(at,true).slice(0,10)+'T00:00:00.000Z')throw invalid()
  return new URL(path,emailReadOrigins.brevo)
}

function resendRead(endpoint:Endpoint,at?:string){
  const {path,resendRead,auth}=endpoint
  if(auth!=='bearer'||endpoint.window)throw invalid()
  if(path==='/usage'&&resendRead===undefined)return new URL(path,emailReadOrigins.resend)
  if(path!=='/emails/metrics'||!at||(resendRead!=='account'&&resendRead!=='domain'))throw invalid()
  const day=previousUtcDay(instant(at,true)).periodStart.slice(0,10)
  const url=new URL(path,emailReadOrigins.resend)
  url.search=new URLSearchParams({start_date:day,end_date:day,timezone:'UTC',granularity:'daily',
    dimensions:resendRead==='domain'?'period,domain':'period'}).toString()
  return url
}

export function isEmailProvider(id:string):id is EmailProvider {
  return Object.hasOwn(emailReadOrigins,id)
}

export function emailRead(manifest:Manifest,endpoint:Endpoint,credentials:Record<string,string>,at?:string){
  if(!isEmailProvider(manifest.id)||manifest.allowedOrigins.length!==1||manifest.allowedOrigins[0]!==emailReadOrigins[manifest.id]||
    endpoint.origin!==undefined||endpoint.json!==undefined||endpoint.emptyPost!==undefined||endpoint.graphql!==undefined||
    endpoint.pageParameter!==undefined||endpoint.responseFormat!==undefined||endpoint.awsOperation!==undefined||
    (manifest.id!=='resend'&&endpoint.resendRead!==undefined))throw invalid()
  const url=manifest.id==='postmark'?postmarkRead(endpoint,at):manifest.id==='brevo'?brevoRead(endpoint,at):resendRead(endpoint,at)
  const key=endpoint.auth==='postmark-account'?credentials.accountToken:credentials.apiKey
  if(!key)throw new ProviderError('invalid_credentials')
  const header=endpoint.auth==='postmark-account'?'x-postmark-account-token':endpoint.auth==='postmark'?'x-postmark-server-token':
    endpoint.auth==='brevo'?'api-key':'authorization'
  return {url,headers:{accept:'application/json',[header]:header==='authorization'?'Bearer '+key:key}}
}
