import type {Endpoint} from './http.ts'
import {type Manifest,ProviderError} from './types.ts'
import {instant,object} from './validation.ts'

export const aiAccountOrigins={
  deepseek:['https://api.deepseek.com'],
  moonshot:['https://api.moonshot.ai','https://api.moonshot.cn'],
  siliconflow:['https://api.siliconflow.com']
} as const
type AiAccountProvider=keyof typeof aiAccountOrigins

export const deepseekFilesPageSize=1000
export const deepseekFilesMaxPages=10
export const moonshotUsagePageSize=1000
export const moonshotUsageMaxPages=3
export const moonshotOrgId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/
const day=86_400_000
const hour=3_600_000
const moonshotRoutes={
  balance:'/v1/users/me/balance',
  organization:'/v1/admin/organizations',
  account:'/v1/admin/organizations/account',
  'daily-bills':'/v1/admin/organizations/billings/daily_bills',
  'product-bills':'/v1/admin/organizations/billings/product_bills',
  usage:'/v1/admin/organizations/usage/completions',
  rates:'/v1/admin/organizations/rate_limits',
  projects:'/v1/admin/organizations/projects'
} as const
export type MoonshotRead=keyof typeof moonshotRoutes
const invalid=()=>new ProviderError('invalid_manifest')

export function isAiAccountProvider(id:string):id is AiAccountProvider {
  return Object.hasOwn(aiAccountOrigins,id)
}

export function moonshotAdminKey(key:string|undefined):boolean {
  return /^sk-admin-[A-Za-z0-9._~-]+$/.test(key??'')
}

export function validateMoonshotCredentials(credentials:Readonly<Record<string,string>>){
  const key=credentials.apiKey
  if (!key||!/^[-A-Za-z0-9._~+/]+=*$/.test(key)||key.startsWith('sk-admin-')&&!moonshotAdminKey(key)||
    (credentials.region!==undefined&&credentials.region!=='global'&&credentials.region!=='china')) {
    throw new ProviderError('invalid_credentials')
  }
}

export function moonshotReportingDay(reportedDate:string) {
  const midnight=Date.parse(instant(reportedDate+'T00:00:00Z',true))
  return {reportedDate,periodStart:new Date(midnight-8*hour).toISOString(),periodEnd:new Date(midnight+16*hour).toISOString(),
    readyAt:new Date(midnight+23*hour).toISOString()}
}

export function moonshotDailyPeriod(asOf:string) {
  const date=new Date(Date.parse(instant(asOf,true))-23*hour).toISOString().slice(0,10)
  const {reportedDate,periodStart,periodEnd}=moonshotReportingDay(date)
  return {reportedDate,periodStart,periodEnd}
}

export function moonshotHistoryFloor(now:number) {
  return new Date(now+8*hour-365*day).toISOString().slice(0,10)
}

export function aiAccountRead(manifest:Manifest,endpoint:Endpoint,credentials:Readonly<Record<string,string>>,asOf?:string) {
  const {id}=manifest
  if (!isAiAccountProvider(id)) throw invalid()
  const origins:readonly string[]=aiAccountOrigins[id]
  if (origins.length!==manifest.allowedOrigins.length||!origins.every(origin=>manifest.allowedOrigins.includes(origin))||
    endpoint.auth!=='bearer'||endpoint.origin!==undefined||endpoint.window!==undefined||endpoint.json!==undefined||
    endpoint.emptyPost!==undefined||endpoint.graphql!==undefined||endpoint.responseFormat!==undefined||endpoint.awsOperation!==undefined||
    endpoint.awsNextToken!==undefined||endpoint.resendRead!==undefined||endpoint.dataForSeoRead!==undefined||endpoint.telnyxRead!==undefined||
    endpoint.mailersendRead!==undefined||endpoint.gitlabRead!==undefined||endpoint.hostingerRead!==undefined||endpoint.plivoRead!==undefined||
    endpoint.mistralUsage!==undefined||endpoint.ociGrouping!==undefined) throw invalid()
  const {path,moonshotRead}=endpoint
  const files=id==='deepseek'&&path==='/files'
  const usage=id==='moonshot'&&moonshotRead==='usage'
  const productBills=id==='moonshot'&&moonshotRead==='product-bills'
  const moonshotPaged=usage||productBills
  if (endpoint.pageParameter!==(files||moonshotPaged?'cursor':undefined)||id!=='moonshot'&&moonshotRead!==undefined) throw invalid()

  const url=new URL(origins[id==='moonshot'&&credentials.region==='china'?1:0]!)
  if (id==='deepseek'&&!['/models','/user/balance','/files'].includes(path)||
    id==='siliconflow'&&!['/v1/user/info','/v1/models'].includes(path)) throw invalid()
  if (id==='moonshot') {
    if (!moonshotRead||!Object.hasOwn(moonshotRoutes,moonshotRead)||path!==moonshotRoutes[moonshotRead]) throw invalid()
    if (moonshotAdminKey(credentials.apiKey)===(moonshotRead==='balance')) throw new ProviderError('invalid_credentials')
  }
  url.pathname=path
  if (files) {
    url.searchParams.set('limit',String(deepseekFilesPageSize))
    url.searchParams.set('order','asc')
  }
  if (id==='moonshot'&&(moonshotPaged||moonshotRead==='daily-bills')) {
    if (!asOf) throw invalid()
    const {periodStart,periodEnd}=moonshotDailyPeriod(asOf)
    url.searchParams.set('start',String(Date.parse(periodStart)))
    url.searchParams.set('end',String(Date.parse(periodEnd)))
    url.searchParams.set('limit',moonshotPaged?String(moonshotUsagePageSize):'2')
    if (usage) url.searchParams.set('granularity','1d')
  }

  return {url,headers:{accept:'application/json',authorization:'Bearer '+credentials.apiKey},
    maxPages:files?deepseekFilesMaxPages:moonshotPaged?moonshotUsageMaxPages:1,
    cursorParam:files?'after':'cursor',
    next(payload:unknown) {
      if (!files&&!moonshotPaged) return undefined
      const row=object(payload)
      if (row.has_more!==true) return undefined
      if (moonshotPaged) return typeof row.next==='string'&&/^[!-~]{1,2048}$/.test(row.next)?row.next:undefined
      const last=row.last_id??(Array.isArray(row.data)&&row.data.length?object(row.data.at(-1)).id:undefined)
      return typeof last==='string'&&/^file-api-[A-Za-z0-9_-]{1,120}$/.test(last)?last:undefined
    }}
}
