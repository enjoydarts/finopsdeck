import type {Endpoint} from './http.ts'
import {ProviderError,type Manifest} from './types.ts'
import {instant} from './validation.ts'

const browserStackRoutes=new Map([
  ['/automate/plan.json','https://api.browserstack.com'],
  ['/5/status','https://api.browserstack.com'],
  ['/user/v2/team-detail','https://api.browserstack.com'],
  ['/app-automate/plan.json','https://api-cloud.browserstack.com'],
  ['/app-automate/current_parallel_queue_usage','https://api-cloud.browserstack.com']
])
export const sauceLabsOrigins=['us-west-1','us-east-4','eu-central-1','asia-south-2'].map(region=>'https://api.'+region+'.saucelabs.com')
export const pagerdutyOrigins=['https://api.pagerduty.com','https://api.eu.pagerduty.com'] as const
const sauceRoutes=['/auth/v1/identity','/rest/v1.2/users/{keyId}/concurrency',
  '/usage-analytics/v1/concurrency/org','/rest/v1/activity/organization']
const pagerdutyAnalytics=['/analytics/metrics/pd_advance_usage/features','/analytics/metrics/incidents/all']
type Auth='browserstack-report-read'|'saucelabs-report-read'|'pagerduty-report-read'|'pagerduty-oauth-read'
const auths=new Set<string>(['browserstack-report-read','saucelabs-report-read','pagerduty-report-read','pagerduty-oauth-read'])
const providers=new Set(['browserstack','saucelabs','pagerduty'])
const inputs=['browserStackPage','sauceDate','sauceOrganization','sauceSource','pagerdutyDate'] as const
const adapterProperties=new Set(['path','auth','history','decode','decodeResponse','decodeSnapshotArchive',
  'decodeWithdrawnCosts','decodeBillingAccountId','resourceId','source','optionalPermission','optionalNotFound',
  'notFoundResourceRefresh','refreshMetrics','decodeResourceRefresh','embeddedReport','snapshot','allowEmpty'])
const invalid=()=>new ProviderError('invalid_manifest')

export function hasOnlyReportInputs(endpoint:Endpoint,inputsForPath:readonly string[]){
  return Object.entries(endpoint).every(([name,value])=>value===undefined||adapterProperties.has(name)||inputsForPath.includes(name))
}

export function isOperationsReportAuth(auth:Endpoint['auth']){
  return auths.has(auth)
}
export function isOperationsReport(id:string,endpoint:Endpoint){
  return providers.has(id)||isOperationsReportAuth(endpoint.auth)||inputs.some(name=>endpoint[name]!==undefined)
}

function dayBounds(date:string|undefined){
  if(!date||!/^\d{4}-\d{2}-\d{2}$/.test(date))throw invalid()
  const start=date+'T00:00:00Z'
  let startMs:number
  try {startMs=Date.parse(instant(start,true))}
  catch {throw invalid()}
  const end=new Date(startMs+86_400_000).toISOString().replace('.000','')
  if(end.length!==20)throw invalid()
  return {start,end,since:String(startMs/1000),until:String((startMs+86_400_000)/1000)}
}

export function operationsReportRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>){
  const {auth,path,browserStackPage,sauceDate,sauceOrganization,sauceSource,pagerdutyDate}=endpoint
  const id=manifest.id
  const inputsForPath:string[]=path==='/user/v2/team-detail'?['browserStackPage']:
    path==='/usage-analytics/v1/concurrency/org'?['sauceDate','sauceOrganization','sauceSource']:
    path==='/rest/v1/activity/organization'?['sauceDate']:
    pagerdutyAnalytics.includes(path)?['pagerdutyDate']:[]
  if(!hasOnlyReportInputs(endpoint,inputsForPath))throw invalid()
  let origin:string
  let url:URL
  let method='GET'
  let body:string|undefined
  const headers:Record<string,string>={accept:'application/json'}
  const key=credentials.apiKey
  if(!key)throw new ProviderError('invalid_credentials')
  if(id==='browserstack'||id==='saucelabs'){
    const username=credentials.keyId
    if(!username)throw new ProviderError('invalid_credentials')
    headers.authorization='Basic '+btoa(username+':'+key)
    if(id==='browserstack'){
      const approvedOrigin=browserStackRoutes.get(path)
      if(auth!=='browserstack-report-read'||!approvedOrigin)throw invalid()
      origin=approvedOrigin
      url=new URL(path,origin)
      if(path==='/user/v2/team-detail'){
        if(browserStackPage===undefined||!Number.isInteger(browserStackPage)||browserStackPage<1||browserStackPage>4)throw invalid()
        url.searchParams.set('page',String(browserStackPage))
      }
    }else{
      origin='https://'+credentials.site
      if(auth!=='saucelabs-report-read'||!sauceLabsOrigins.includes(origin)||!sauceRoutes.includes(path))throw invalid()
      url=new URL(path.replace('{keyId}',encodeURIComponent(username)),origin)
      if(path==='/usage-analytics/v1/concurrency/org'){
        if((sauceSource!=='vdc'&&sauceSource!=='rdc')||!sauceOrganization||
          !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sauceOrganization))throw invalid()
        const {start,end}=dayBounds(sauceDate)
        url.search=new URLSearchParams({org_id:sauceOrganization,source:sauceSource,granularity:'daily',start_date:start,end_date:end}).toString()
      }else if(path==='/rest/v1/activity/organization'){
        const {since,until}=dayBounds(sauceDate)
        url.search=new URLSearchParams({since,until}).toString()
      }
    }
  }else{
    const oauth=auth==='pagerduty-oauth-read'
    origin='https://'+credentials.site
    if(id!=='pagerduty'||(!oauth&&auth!=='pagerduty-report-read')||!(pagerdutyOrigins as readonly string[]).includes(origin)||
      (path!=='/licenses'&&(oauth||!pagerdutyAnalytics.includes(path))))throw invalid()
    if(!/^[A-Za-z0-9._~+\/-]+={0,2}$/.test(key))throw new ProviderError('invalid_credentials')
    headers.accept='application/vnd.pagerduty+json;version=2'
    headers['content-type']='application/json'
    headers.authorization=(oauth?'Bearer ':'Token token=')+key
    url=new URL(path,origin)
    if(path!=='/licenses'){
      const {start,end}=dayBounds(pagerdutyDate)
      method='POST'
      body=JSON.stringify({filters:{created_at_start:start,created_at_end:end},time_zone:'Etc/UTC',
        ...(path==='/analytics/metrics/incidents/all'?{aggregate_unit:'day'}:{})})
    }
  }
  if(!manifest.allowedOrigins.includes(origin))throw invalid()
  return {url,init:{method,headers,body}}
}

export type OperationsReportAuth=Auth
