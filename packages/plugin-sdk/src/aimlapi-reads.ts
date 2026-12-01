import type {Endpoint} from './http.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant,object} from './validation.ts'

export const aimlapiOrigin='https://api.aimlapi.com'
export const aimlapiLedgerPageSize=100
export const aimlapiLedgerMaxPages=10
const primaryPaths=['/v2/billing/detail','/v2/billing','/v1/billing/balance','/v2/billing/transactions','/v2/usage/detail']
const invalid=()=>new ProviderError('invalid_manifest')
const dayMilliseconds=86_400_000

export function isAimlapiRead(manifest:Manifest,endpoint:Endpoint){
  return manifest.id==='aimlapi'||endpoint.auth==='aimlapi-report-read'||
    [endpoint.aimlapiDate,endpoint.aimlapiLedger,endpoint.aimlapiScope,endpoint.aimlapiKeyPrefix].some(value=>value!==undefined)
}

function bounds(date:string|undefined){
  if(!date||!/^\d{4}-\d\d-\d\d$/.test(date))throw invalid()
  try {
    const start=instant(date+'T00:00:00Z',true)
    return [start,new Date(Date.parse(start)+dayMilliseconds).toISOString()] as const
  } catch { throw invalid() }
}

export function aimlapiRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const {path,aimlapiDate,aimlapiScope,aimlapiLedger,aimlapiKeyPrefix}=endpoint
  if(manifest.id!=='aimlapi'||endpoint.auth!=='aimlapi-report-read'||!manifest.allowedOrigins.includes(aimlapiOrigin)||
    [endpoint.origin,endpoint.window,endpoint.pageParameter,endpoint.json,endpoint.emptyPost,endpoint.graphql,endpoint.responseFormat,
      endpoint.awsOperation,endpoint.awsNextToken,endpoint.resendRead,endpoint.dataForSeoRead,endpoint.telnyxRead,endpoint.mailersendRead,
      endpoint.gitlabRead,endpoint.hostingerRead,endpoint.plivoRead,endpoint.mistralUsage,endpoint.ociGrouping,endpoint.moonshotRead,
      endpoint.algoliaIndex,endpoint.segmentRead,endpoint.sendGridDate,endpoint.sendGridOffset,endpoint.sendGridSubusers,
      endpoint.sendGridSubuser,endpoint.mailtrapDate,endpoint.bulkSmsDate,endpoint.bulkSmsBeforeId,endpoint.cloudConvertPage,endpoint.convertapiDate].some(value=>value!==undefined))throw invalid()
  const management=aimlapiScope==='management'
  if(aimlapiScope!==undefined&&aimlapiScope!=='primary'&&!management)throw invalid()
  const usage=path==='/v2/usage/detail',ledger=path==='/v2/billing/transactions'
  if((management?path!=='/v1/keys'&&!usage:!primaryPaths.includes(path))||
    (aimlapiDate!==undefined)!==(usage||ledger)||(aimlapiKeyPrefix!==undefined)!==(management&&usage)||
    (ledger?aimlapiLedger!=='model-charges'&&aimlapiLedger!=='movements':aimlapiLedger!==undefined))throw invalid()
  if(aimlapiKeyPrefix!==undefined&&!/^[A-Za-z0-9_-]{8}$/.test(aimlapiKeyPrefix))throw invalid()
  const key=management?credentials.managementKey:credentials.apiKey
  if(!key||management&&key===credentials.apiKey)throw new ProviderError('invalid_credentials')
  const url=new URL(path,aimlapiOrigin)
  if(usage||ledger){
    const [start,end]=bounds(aimlapiDate)
    url.searchParams.set(usage?'start':'from',start)
    url.searchParams.set(usage?'end':'to',end)
  }
  if(usage){
    url.searchParams.set('group_by','day,model')
    url.searchParams.set('tz','UTC')
    if(aimlapiKeyPrefix!==undefined)url.searchParams.set('key_prefix',aimlapiKeyPrefix)
  }
  if(ledger){
    url.searchParams.set('limit',String(aimlapiLedgerPageSize))
    if(aimlapiLedger==='model-charges'){
      url.searchParams.set('direction','CHARGE')
      url.searchParams.set('type','MODEL_USAGE')
    }
  }
  return {url,ledger,init:{method:'GET',headers:{accept:'application/json',authorization:'Bearer '+key}}}
}

export function aimlapiNextLedgerCursor(raw:unknown){
  const page=object(object(raw).pagination)
  if(page.has_more===false&&page.next_cursor===null)return undefined
  if(page.has_more===true&&typeof page.next_cursor==='string'&&/^[\x21-\x7e]{1,2048}$/.test(page.next_cursor))return page.next_cursor
  throw new ProviderError('invalid_response')
}
