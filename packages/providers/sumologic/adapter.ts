import {instant,ProviderError,validateCredentials,type Manifest} from '../../plugin-sdk/src/index.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'
import {sumoOAuthCredential,sumoPageLimit} from '../../plugin-sdk/src/saas-report-reads.ts'
import {decodeBudgetPages,sumoDecoders} from './data.ts'
import {quotaSources,sourceMetrics,sumoSources} from './definition.ts'

type Family=keyof typeof sourceMetrics
const keys=(family:Family):string[]=>sourceMetrics[family].map(([key])=>key)
export const sumologicStatusAdapter:Adapter={auth:'basic',path:'/api/v1/account/status',source:sumoSources.status,
  decode:sumoDecoders.status,refreshMetrics:keys('status')}
const forecast:Adapter={auth:'basic',path:'/api/v1/account/usageForecast',source:sumoSources.forecast,
  decode:sumoDecoders.forecast,refreshMetrics:keys('forecast'),allowEmpty:true}
const children:Adapter={auth:'basic',path:'/api/v1/organizations/usages',source:sumoSources.children,
  decode:sumoDecoders.children,refreshMetrics:keys('children'),allowEmpty:true}
function quotaAdapter([segment,scope,source]:typeof quotaSources[number]):Adapter{
  return {auth:'basic',path:'/api/v1/'+segment+'/quota',source,decode:sumoDecoders.quota(scope),
    decodeResourceRefresh:()=>[{resourceId:'quota/'+scope,metricIds:keys('quota').map(key=>'sumologic.'+key)}]}
}
function activeAdapter(type:'monitors'|'slos'):Adapter{
  const decode=sumoDecoders[type]
  return {auth:'basic',path:'/api/v1/'+type+'/usageInfo',source:sumoSources[type],decode,decodeResponse:decode,
    refreshMetrics:keys(type),allowEmpty:true}
}
function budgetAdapter(type:'scan'|'ingest'):Adapter{
  return {auth:'basic',path:type==='scan'?'/api/v1/budgets/usage':'/api/v2/ingestBudgets',source:sumoSources[type],
    pageParameter:'cursor',pagination:{maxRequests:sumoPageLimit,read:async http=>({points:await decodeBudgetPages(http,type)})},
    decode:aggregate=>aggregate.points as RawMetric[],refreshMetrics:keys(type),allowEmpty:true}
}
const adapters=[sumologicStatusAdapter,forecast,children,...quotaSources.map(quotaAdapter),
  activeAdapter('monitors'),activeAdapter('slos'),budgetAdapter('scan'),budgetAdapter('ingest')]

// Sumo permits four request starts per second per user, including continuation reads.
function paced(fetcher:typeof fetch):typeof fetch{
  const starts:number[]=[]
  return async(input,init)=>{
    const now=Date.now()
    const slot=Math.max(now,starts.length===4?starts.shift()!+1001:now)
    starts.push(slot)
    if(slot>now)await new Promise(resolve=>setTimeout(resolve,slot-now))
    return fetcher(input,init)
  }
}
export async function collectSumologicPage(manifest:Manifest,credentials:Record<string,string>,at:string,fetcher:typeof fetch=fetch,
  cursor?:string,receivedAt?:()=>string,accessToken?:string){
  if(cursor!==undefined)throw new ProviderError('unsupported_cursor')
  const asOf=instant(at,true)
  const values=accessToken===undefined?credentials:{site:credentials.site!,oauthAccessToken:accessToken}
  if(accessToken===undefined)validateCredentials(manifest,values)
  else sumoOAuthCredential(manifest,values)
  const reports=adapters.map(source=>({adapter:accessToken===undefined?source:{...source,auth:'sumo-oauth' as const},
    asOf,resourceId:'account',receivedAt}))
  return collectReports(manifest,values,reports,paced(fetcher))
}
