import type {Endpoint} from './http.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

const sendGridOrigins={global:'https://api.sendgrid.com',eu:'https://api.eu.sendgrid.com'} as const
const mailtrapOrigin='https://mailtrap.io'
const bulkSmsOrigin='https://api.bulksms.com'
const reportAuth={sendgrid:'sendgrid-report-read',mailtrap:'mailtrap-report-read',bulksms:'bulksms-report-read'} as const
const authValues=new Set<string>(Object.values(reportAuth))
const invalid=()=>new ProviderError('invalid_manifest')
const dayMs=86_400_000

export function isCommunicationReport(providerId:string,endpoint:Endpoint) {
  return Object.hasOwn(reportAuth,providerId)||authValues.has(endpoint.auth)||
    [endpoint.sendGridDate,endpoint.sendGridOffset,endpoint.sendGridSubusers,endpoint.sendGridSubuser,
      endpoint.mailtrapDate,endpoint.bulkSmsDate,endpoint.bulkSmsBeforeId].some(value=>value!==undefined)
}

export function isCommunicationReportAuth(auth:Endpoint['auth']) {
  return authValues.has(auth)
}

function dateBound(value:string|undefined) {
  if(!value||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw invalid()
  try {
    instant(value+'T00:00:00Z',true)
    return value
  } catch {
    throw invalid()
  }
}

function dateParams(url:URL,value:string|undefined) {
  const date=dateBound(value)
  url.searchParams.set('start_date',date)
  url.searchParams.set('end_date',date)
}

function subuser(value:unknown):value is string {
  return typeof value==='string'&&/^(?!\.{1,2}$)[A-Za-z0-9_.@+~-]{1,255}$/.test(value)
}

function sendGridUrl(endpoint:Endpoint,credentials:Readonly<Record<string,string>>) {
  const region=credentials.region??'global'
  if(region!=='global'&&region!=='eu')throw new ProviderError('invalid_credentials')
  const origin=sendGridOrigins[region]
  const {path,sendGridDate,sendGridOffset,sendGridSubusers,sendGridSubuser}=endpoint
  const childStats=path==='/v3/subusers/stats'
  const dates=path==='/v3/stats'||childStats
  if ((sendGridDate!==undefined)!==dates||(sendGridSubusers!==undefined)!==childStats||
      (sendGridOffset!==undefined)!==(path==='/v3/subusers')||
      (sendGridSubuser!==undefined)!==(path==='/v3/subusers/credits')) throw invalid()
  if (path==='/v3/subusers/credits') {
    if(!subuser(sendGridSubuser))throw invalid()
    return new URL('/v3/subusers/'+encodeURIComponent(sendGridSubuser)+'/credits',origin)
  }
  const approved=['/v3/user/credits','/v3/user/account','/v3/stats','/v3/subusers','/v3/subusers/stats']
  if(!approved.includes(path)&&!(region==='global'&&path==='/v3/marketing/contacts/count'))throw invalid()
  const url=new URL(path,origin)
  if(dates) {
    url.searchParams.set('aggregated_by','day')
    dateParams(url,sendGridDate)
  }
  if(childStats) {
    url.searchParams.set('limit','10')
    url.searchParams.set('offset','0')
    if(!Array.isArray(sendGridSubusers)||sendGridSubusers.length<1||sendGridSubusers.length>10||
      new Set(sendGridSubusers).size!==sendGridSubusers.length||![...sendGridSubusers].every(subuser))throw invalid()
    for(const value of sendGridSubusers)url.searchParams.append('subusers',value)
  }
  if(path==='/v3/subusers') {
    if(sendGridOffset!==0&&sendGridOffset!==100&&sendGridOffset!==200)throw invalid()
    url.searchParams.set('limit','100')
    url.searchParams.set('offset',String(sendGridOffset))
    url.searchParams.set('include_region','true')
  }
  return url
}

function mailtrapUrl(endpoint:Endpoint,credentials:Readonly<Record<string,string>>) {
  const {path,mailtrapDate}=endpoint
  const scoped='/api/accounts/{accountId}/stats/date'
  const dated=path==='/api/stats/date'||path==='/api/marketing/stats'||path===scoped
  if ((mailtrapDate!==undefined)!==dated||!dated&&path!=='/api/accounts'&&path!=='/api/billing/usage')throw invalid()
  const account=credentials.accountId
  if(path===scoped&&(!account||!(/^[1-9]\d{0,18}$/).test(account)))throw new ProviderError('invalid_credentials')
  const url=new URL(path===scoped?'/api/accounts/'+account+'/stats/date':path,mailtrapOrigin)
  if(dated)dateParams(url,mailtrapDate)
  return url
}

function bulkSmsUrl(endpoint:Endpoint) {
  const {path,bulkSmsDate,bulkSmsBeforeId}=endpoint
  if(path==='/v1/profile'&&bulkSmsDate===undefined&&bulkSmsBeforeId===undefined)return new URL(path,bulkSmsOrigin)
  if(path!=='/v1/messages'||
    bulkSmsBeforeId!==undefined&&(typeof bulkSmsBeforeId!=='string'||!/^[1-9]\d{0,18}$/.test(bulkSmsBeforeId)||
      BigInt(bulkSmsBeforeId)>9_223_372_036_854_775_807n))throw invalid()
  const start=dateBound(bulkSmsDate)
  const end=new Date(Date.parse(start+'T00:00:00Z')+dayMs).toISOString().slice(0,10)
  const url=new URL(path,bulkSmsOrigin)
  url.searchParams.set('filter','submission.date>='+start+'T00:00:00Z&submission.date<'+end+'T00:00:00Z'+
    (bulkSmsBeforeId===undefined?'':'&id<'+bulkSmsBeforeId))
  url.searchParams.set('sortOrder','DESCENDING')
  url.searchParams.set('limit','100')
  return url
}

export function communicationReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>) {
  const {id}=manifest
  if(!Object.hasOwn(reportAuth,id)||endpoint.auth!==reportAuth[id as keyof typeof reportAuth]||
    [endpoint.origin,endpoint.window,endpoint.pageParameter,endpoint.json,endpoint.emptyPost,endpoint.graphql,
      endpoint.responseFormat,endpoint.awsOperation,endpoint.awsNextToken,endpoint.resendRead,endpoint.dataForSeoRead,
      endpoint.telnyxRead,endpoint.mailersendRead,endpoint.gitlabRead,endpoint.hostingerRead,endpoint.plivoRead,
      endpoint.mistralUsage,endpoint.ociGrouping,endpoint.moonshotRead,endpoint.algoliaIndex,endpoint.segmentRead]
      .some(value=>value!==undefined)||
    id!=='sendgrid'&&[endpoint.sendGridDate,endpoint.sendGridOffset,endpoint.sendGridSubusers,endpoint.sendGridSubuser]
      .some(value=>value!==undefined)||
    id!=='mailtrap'&&endpoint.mailtrapDate!==undefined||
    id!=='bulksms'&&(endpoint.bulkSmsDate!==undefined||endpoint.bulkSmsBeforeId!==undefined)) throw invalid()
  const url=id==='sendgrid'?sendGridUrl(endpoint,credentials):id==='mailtrap'?mailtrapUrl(endpoint,credentials):bulkSmsUrl(endpoint)
  if(!manifest.allowedOrigins.includes(url.origin))throw invalid()
  const authorization=id==='bulksms'?'Basic '+btoa(credentials.keyId+':'+credentials.apiKey):'Bearer '+credentials.apiKey
  return {url,init:{method:'GET',headers:{accept:'application/json',authorization}}}
}
