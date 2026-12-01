import type {Endpoint} from './http.ts'
import {hasOnlyReportInputs} from './operations-report-reads.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

const specs={
  compute_network:{origin:'https://api.compute.tech',auth:'compute-network-report-read'},
  getblock:{origin:'https://public-api.getblock.io',auth:'getblock-report-read'},
  tavily:{origin:'https://api.tavily.com',auth:'tavily-report-read'}
} as const
export type AccountReportAuth=(typeof specs)[keyof typeof specs]['auth']
const auths=new Set<string>(Object.values(specs).map(({auth})=>auth))
const inputs=['getblockOffset','getblockCursor','getblockWebhook','tavilyDate'] as const
const getblockRoot='/api/v1/'
const offsetLists=['tokens','dedicated','limitless','subscriptions','pricing'].map(path=>getblockRoot+path)
const cursorLists=['webhooks','address-lists'].map(path=>getblockRoot+path)
const getblockSnapshots=['balance','subscription','webhooks/limits'].map(path=>getblockRoot+path)
const webhookStats=getblockRoot+'webhooks/{id}/stats'
const invalid=()=>new ProviderError('invalid_manifest')

export function isAccountReportAuth(auth:Endpoint['auth']){
  return auths.has(auth)
}
export function isAccountReport(id:string,endpoint:Endpoint){
  return Object.hasOwn(specs,id)||isAccountReportAuth(endpoint.auth)||inputs.some(name=>endpoint[name]!==undefined)
}

export function tavilyOrganizationName(value:string){
  return value.length>0&&value.length<=160&&value.trim()===value&&!/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
}

function getblockUrl(origin:string,endpoint:Endpoint){
  const {path,getblockOffset,getblockCursor,getblockWebhook}=endpoint
  if(offsetLists.includes(path)){
    if(!hasOnlyReportInputs(endpoint,['getblockOffset'])||
      (getblockOffset!==0&&getblockOffset!==100&&getblockOffset!==200))throw invalid()
    const url=new URL(path,origin)
    url.search=new URLSearchParams({limit:'100',offset:String(getblockOffset)}).toString()
    return url
  }
  if(cursorLists.includes(path)){
    if(!hasOnlyReportInputs(endpoint,['getblockCursor'])||
      getblockCursor!==undefined&&!/^[\x21-\x7e]{1,512}$/.test(getblockCursor))throw invalid()
    const url=new URL(path,origin)
    url.searchParams.set('limit','200')
    if(getblockCursor!==undefined)url.searchParams.set('cursor',getblockCursor)
    return url
  }
  if(path===webhookStats){
    if(!hasOnlyReportInputs(endpoint,['getblockWebhook'])||!getblockWebhook||!/^wh_[1-9A-HJ-NP-Za-km-z]{12}$/.test(getblockWebhook))throw invalid()
    return new URL(path.replace('{id}',getblockWebhook),origin)
  }
  if(!hasOnlyReportInputs(endpoint,[])||!getblockSnapshots.includes(path))throw invalid()
  return new URL(path,origin)
}

function reportDate(date:string|undefined){
  if(!date||!/^\d{4}-\d\d-\d\d$/.test(date))throw invalid()
  try{instant(date+'T00:00:00Z',true)}
  catch{throw invalid()}
  return date
}

function tavilyBody(endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const {path,tavilyDate}=endpoint
  const daily=path==='/logs'||path==='/org-usage'
  if(!hasOnlyReportInputs(endpoint,daily?['tavilyDate']:[])||!daily&&path!=='/usage')throw invalid()
  if(!daily)return undefined
  const date=reportDate(tavilyDate)
  const window={start_date:date,end_date:date}
  if(path==='/logs')return JSON.stringify({...window,limit:1000,filter_by_api_key:false})
  const name=credentials.organizationName
  if(!name||!tavilyOrganizationName(name))throw new ProviderError('invalid_credentials')
  return JSON.stringify({organization_name:name,...window})
}

export function accountReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const id=manifest.id
  const spec=Object.hasOwn(specs,id)?specs[id as keyof typeof specs]:undefined
  if(!spec||endpoint.auth!==spec.auth||!manifest.allowedOrigins.includes(spec.origin))throw invalid()
  const {origin}=spec
  const key=credentials.apiKey
  if(!key||!/^[-A-Za-z0-9._~+/]+={0,2}$/.test(key))throw new ProviderError('invalid_credentials')
  const headers:Record<string,string>={accept:'application/json',authorization:'Bearer '+key}
  if(id==='getblock')return {url:getblockUrl(origin,endpoint),init:{method:'GET',headers}}
  if(id==='tavily'){
    const body=tavilyBody(endpoint,credentials)
    if(body)headers['content-type']='application/json'
    return {url:new URL(endpoint.path,origin),init:{method:body?'POST':'GET',headers,body}}
  }
  if(!hasOnlyReportInputs(endpoint,[])||!['/v1/balance','/v1/models'].includes(endpoint.path))throw invalid()
  return {url:new URL(endpoint.path,origin),init:{method:'GET',headers}}
}
