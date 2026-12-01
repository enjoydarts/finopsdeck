import type {Endpoint} from './http.ts'
import {hasOnlyReportInputs} from './operations-report-reads.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

const origins={
  bannerbear:'https://api.bannerbear.com',
  bitly:'https://api-ssl.bitly.com',
  pdfshift:'https://api.pdfshift.io'
} as const
type ProviderId=keyof typeof origins
export type WorkspaceReportAuth=`${ProviderId}-report-read`
const auths=new Set<string>(Object.keys(origins).map(id=>id+'-report-read'))
const inputs=['bannerbearPage','pdfshiftDate','pdfshiftCursor','bitlyDate','bitlyOrganization','bitlyGroup'] as const
const bannerbearLists=['/v2/projects','/v5/image_templates','/v5/animation_templates','/v5/workflows','/v5/instant_urls','/v5/assets']
const pdfshiftPaths=['/v3/credits/usage','/v3/account','/v3/credits/pricing','/v3/invoices','/v3/templates','/v3/logs']
const bitlyAccount=['/v4/user','/v4/user/platform_limits','/v4/organizations']
const bitlyOrganization=['/v4/organizations/{organization_guid}/plan_limits','/v4/organizations/{organization_guid}/shorten_counts','/v4/groups']
const bitlyGroup=['feature_usage','historical_usage','shorten_counts','engagements/over_time','links/clicks/over_time','codes/scans/over_time']
  .map(route=>'/v4/groups/{group_guid}/'+route)
const invalid=()=>new ProviderError('invalid_manifest')

export function isWorkspaceReportAuth(auth:Endpoint['auth']){
  return auths.has(auth)
}
export function isWorkspaceReport(id:string,endpoint:Endpoint){
  return Object.hasOwn(origins,id)||isWorkspaceReportAuth(endpoint.auth)||inputs.some(name=>endpoint[name]!==undefined)
}

function reportDate(value:string|undefined){
  if(!value||!/^\d{4}-\d\d-\d\d$/.test(value))throw invalid()
  let start:number
  try{start=Date.parse(instant(value+'T00:00:00Z',true))}
  catch{throw invalid()}
  const end=new Date(start+86_400_000).toISOString()
  if(end.length!==24)throw invalid()
  return {day:value,end}
}

function bannerbearUrl(origin:string,endpoint:Endpoint){
  const {path,bannerbearPage}=endpoint
  const paged=bannerbearLists.includes(path)
  if(!hasOnlyReportInputs(endpoint,paged?['bannerbearPage']:[])||
    (!paged&&path!=='/v5/account'&&path!=='/v2/account'))throw invalid()
  const url=new URL(path,origin)
  if(paged){
    const max=path==='/v2/projects'?4:3
    if(bannerbearPage===undefined||!Number.isInteger(bannerbearPage)||bannerbearPage<1||bannerbearPage>max)throw invalid()
    url.searchParams.set('page',String(bannerbearPage))
  }
  return url
}

function pdfshiftUrl(origin:string,endpoint:Endpoint){
  const {path,pdfshiftDate,pdfshiftCursor}=endpoint
  const logs=path==='/v3/logs'
  if(!pdfshiftPaths.includes(path)||!hasOnlyReportInputs(endpoint,logs?['pdfshiftDate','pdfshiftCursor']:[]))throw invalid()
  const url=new URL(path,origin)
  if(logs){
    const {end}=reportDate(pdfshiftDate)
    url.searchParams.set('limit','100')
    url.searchParams.set('before',end)
    if(pdfshiftCursor!==undefined){
      if(!/^[1-9]\d{0,18}$/.test(pdfshiftCursor)||BigInt(pdfshiftCursor)>9223372036854775807n)throw invalid()
      url.searchParams.set('cursor',pdfshiftCursor)
    }
  }
  return url
}

function guid(value:string|undefined){
  if(!value||!/^[-_a-zA-Z0-9]{1,80}$/.test(value))throw invalid()
  return value
}

function bitlyUrl(origin:string,endpoint:Endpoint){
  const {path,bitlyDate,bitlyOrganization:organization,bitlyGroup:group}=endpoint
  const orgRoute=bitlyOrganization.includes(path),groupRoute=bitlyGroup.includes(path)
  if(!orgRoute&&!groupRoute&&!bitlyAccount.includes(path))throw invalid()
  const dated=path.endsWith('/shorten_counts')||path.endsWith('/over_time')||path.endsWith('/historical_usage')
  if(!hasOnlyReportInputs(endpoint,[...(orgRoute?['bitlyOrganization']:groupRoute?['bitlyGroup']:[]),...(dated?['bitlyDate']:[])]))throw invalid()
  const route=orgRoute?path.replace('{organization_guid}',guid(organization)):groupRoute?path.replace('{group_guid}',guid(group)):path
  const url=new URL(route,origin)
  if(path==='/v4/groups')url.searchParams.set('organization_guid',guid(organization))
  if(dated){
    const {day,end}=reportDate(bitlyDate)
    if(path.endsWith('/historical_usage')){
      url.search=new URLSearchParams({start_date:day,end_date:end.slice(0,10),unit:'day'}).toString()
    }else{
      url.search=new URLSearchParams({unit:'day',units:'1',unit_reference:day+'T23:59:59Z'}).toString()
    }
  }
  return url
}

export function workspaceReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const id=manifest.id
  if(!Object.hasOwn(origins,id)||endpoint.auth!==id+'-report-read')throw invalid()
  const origin=origins[id as ProviderId]
  if(!manifest.allowedOrigins.includes(origin))throw invalid()
  const key=credentials.apiKey
  if(!key||!/^[-A-Za-z0-9._~+/]+={0,2}$/.test(key))throw new ProviderError('invalid_credentials')
  const url=id==='bannerbear'?bannerbearUrl(origin,endpoint):id==='pdfshift'?pdfshiftUrl(origin,endpoint):bitlyUrl(origin,endpoint)
  const headers={accept:'application/json',...(id==='pdfshift'?{'x-api-key':key}:{authorization:'Bearer '+key})}
  return {url,init:{method:'GET',headers}}
}
