import {decimal,instant,JsonNumber,object,ProviderError,type CollectionResource,type CollectionSource,type ResourceMetricRefresh} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'

const monthly='serpapi-monthly-searches',hourly='serpapi-hourly-throughput',credit='serpapi-extra-credits'
const plan='serpapi-plan',renewal='serpapi-renewal',status='serpapi-account-status'
export const serpapiSources=[monthly,hourly,credit,plan,renewal,status] as const
const fields=[
 ['searches_per_month','monthly_search_limit',monthly],['plan_searches_left','plan_searches_left',monthly],
 ['extra_credits','extra_credits',credit],['total_searches_left','searches_left',monthly],['this_month_usage','monthly_searches',monthly],
 ['this_hour_searches','hourly_searches',hourly],['last_hour_searches','last_hour_searches',hourly],['account_rate_limit_per_hour','hourly_limit',hourly],
 ['plan_monthly_price','plan_price',plan]
] as const
const invalid=()=>new ProviderError('invalid_response')
const publicPlan=/^(?:free|starter|developer|production|bigdata|searcher|volume|infrastructure|enterprise|cloud[_-]?[1-9]\d?m)(?:_v[1-9]\d?)?$/

export function serpapiAccount(raw:unknown){
 const row=object(raw),points:RawMetric[]=[],resources:CollectionResource[]=[],completedResourcePrefixes:string[]=[]
 const refreshResourceMetrics:ResourceMetricRefresh[]=[],available=new Set<string>(),bad=new Set<string>()
 if(['error','errors','success','next','next_page','next_cursor','nextCursor','has_more','hasMore','pagination','serpapi_pagination','search_metadata','links'].some(k=>Object.hasOwn(row,k)))throw invalid()
 for(const [field,key,source] of fields){
  const rawValue=row[field]
  if(rawValue==null)continue
  try{
   if(!(rawValue instanceof JsonNumber))throw invalid()
   const money=key==='plan_price',value=decimal(rawValue,!money)
   if(money&&(value.startsWith('-')||['currency','plan_currency','plan_monthly_price_currency'].some(k=>Object.hasOwn(row,k)&&row[k]!=='USD')))throw invalid()
   points.push([key,value,money?{currency:'USD'}:undefined])
   available.add(source)
  }catch{bad.add(source)}
 }
 function completeResource(prefix:string,metric:string,id?:string){
  completedResourcePrefixes.push(prefix+'/')
  refreshResourceMetrics.push({resourceId:prefix,descendants:true,metricIds:['serpapi.'+metric]})
  if(id){
   const scope=prefix+'/'+id
   points.push([metric,'1',{resourceId:scope}])
   resources.push({id:scope,name:id})
  }
 }
 if(row.plan_id!=null){
  if(typeof row.plan_id==='string'&&row.plan_id.trim()&&row.plan_id.length<=256&&!/[\u0000-\u001f\u007f]/.test(row.plan_id)){
   // Only native public plan identifiers can become readable inventory. Contract-specific identifiers stay private.
   completeResource('plan','plan_tier',publicPlan.test(row.plan_id)?row.plan_id:'unlisted')
   available.add(plan)
  }else bad.add(plan)
 }
 if(Object.hasOwn(row,'plan_renewal_date')){
  if(row.plan_renewal_date===null)completeResource('renewal','renewal_scheduled')
  else try{
   const date=row.plan_renewal_date
   if(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date))throw invalid()
   instant(date+'T00:00:00Z') // Validate the calendar date without emitting a timezone or timestamp.
   completeResource('renewal','renewal_scheduled',date)
   available.add(renewal)
  }catch{bad.add(renewal)}
 }
 if(row.account_status!=null){
  if(row.account_status==='Active'){points.push(['account_active','1']);available.add(status)}
  else if(typeof row.account_status==='string'&&row.account_status.trim()&&row.account_status.length<=128){
   // The provider publishes Active, but no exhaustive status enum.
   refreshResourceMetrics.push({resourceId:'account',metricIds:['serpapi.account_active']})
  }else bad.add(status)
 }
 const sources:CollectionSource[]=serpapiSources.map(id=>bad.has(id)?{id,status:'unavailable',error:'invalid_response'}:
  {id,status:available.has(id)?'available':'no_data'})
 if(!points.length)throw new ProviderError('invalid_response',undefined,undefined,sources)
 return {points,sources,resources,completedResourcePrefixes,refreshResourceMetrics}
}
