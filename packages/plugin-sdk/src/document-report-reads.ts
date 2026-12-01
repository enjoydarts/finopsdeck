import type {Endpoint} from './http.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

const specs = {
  cloudconvert:{origin:'https://api.cloudconvert.com',auth:'cloudconvert-report-read',paths:['/v2/users/me','/v2/jobs','/v2/tasks']},
  convertapi:{origin:'https://v2.convertapi.com',auth:'convertapi-report-read',paths:['/user','/user/statistic']},
  pdfco:{origin:'https://api.pdf.co',auth:'pdfco-report-read',paths:['/v1/account/credit/balance']}
} as const
const auths=new Set<string>(Object.values(specs).map(spec=>spec.auth))
const invalid=()=>new ProviderError('invalid_manifest')
const dayMs=86_400_000

export function isDocumentReport(manifest:Manifest,endpoint:Endpoint){
  return Object.hasOwn(specs,manifest.id)||isDocumentReportAuth(endpoint.auth)||endpoint.convertapiDate!==undefined||endpoint.cloudConvertPage!==undefined
}

export function isDocumentReportAuth(auth:Endpoint['auth']){
  return auths.has(auth)
}

function statBound(value:string){
  if(!/^\d{4}-\d\d-\d\d$/.test(value))throw invalid()
  try { return Date.parse(instant(value+'T00:00:00Z',true)) }
  catch { throw invalid() }
}

export function documentReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const id=manifest.id, {path,cloudConvertPage,convertapiDate}=endpoint
  const spec=Object.hasOwn(specs,id)?specs[id as keyof typeof specs]:undefined
  if(!spec||endpoint.auth!==spec.auth||!manifest.allowedOrigins.includes(spec.origin)||
    !(spec.paths as readonly string[]).includes(path)||
    [endpoint.origin,endpoint.window,endpoint.pageParameter,endpoint.json,endpoint.emptyPost,endpoint.graphql,endpoint.responseFormat,
      endpoint.awsOperation,endpoint.awsNextToken,endpoint.resendRead,endpoint.dataForSeoRead,endpoint.telnyxRead,endpoint.mailersendRead,
      endpoint.gitlabRead,endpoint.hostingerRead,endpoint.plivoRead,endpoint.mistralUsage,endpoint.ociGrouping,endpoint.moonshotRead,
      endpoint.algoliaIndex,endpoint.segmentRead,endpoint.sendGridDate,endpoint.sendGridOffset,endpoint.sendGridSubusers,
      endpoint.sendGridSubuser,endpoint.mailtrapDate,endpoint.bulkSmsDate,endpoint.bulkSmsBeforeId,endpoint.aimlapiDate,
      endpoint.aimlapiLedger,endpoint.aimlapiScope,endpoint.aimlapiKeyPrefix,endpoint.nameSiloDate,endpoint.nameSiloOrderId,
      endpoint.nameSiloPage,endpoint.dynadotDate,endpoint.dynadotPage].some(value=>value!==undefined))throw invalid()

  const paged=id==='cloudconvert'&&(path==='/v2/jobs'||path==='/v2/tasks')
  if((cloudConvertPage!==undefined)!==paged||(convertapiDate!==undefined)!==(id==='convertapi'&&path==='/user/statistic'))throw invalid()
  const url=new URL(path,spec.origin)
  if(cloudConvertPage!==undefined){
    if(!Number.isInteger(cloudConvertPage)||cloudConvertPage<1||cloudConvertPage>6)throw invalid()
    url.searchParams.set('per_page','100')
    url.searchParams.set('page',String(cloudConvertPage))
  }
  if(convertapiDate!==undefined){
    const center=statBound(convertapiDate)
    url.searchParams.set('startDate',new Date(center-dayMs).toISOString().slice(0,10))
    url.searchParams.set('endDate',new Date(center+dayMs).toISOString().slice(0,10))
  }
  const key=credentials.apiKey
  if(!key)throw new ProviderError('invalid_credentials')
  const headers={accept:'application/json',...(id==='pdfco'?{'x-api-key':key}:{authorization:'Bearer '+key})}
  return {url,init:{method:'GET',headers}}
}
